import { once } from 'node:events';
import { createServer, type ServerHttp2Session } from 'node:http2';
import { createRequire } from 'node:module';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { startNative, stopNative } from './native-api.js';
import type { ApiClient } from './api.js';
import type { TestDatabase } from './db.js';

type Message = Record<string, unknown>;
type Reply = { body?: Message; code?: number };
type Schema = {
  encode(value: Message): { finish(): Uint8Array };
  decode(bytes: Uint8Array): Message;
};
// Use the same protobuf descriptor that the installed SDK uses for this Temporal API version.
const service = createRequire(createRequire(import.meta.url).resolve('@temporalio/client'))(
  '@temporalio/proto',
).temporal.api.workflowservice.v1 as Record<string, Schema>;

/** A local HTTP/2 Temporal endpoint for deterministic error and transaction-boundary tests. */
export async function temporalRpc(
  handler: (method: string, request: Message) => Promise<Reply> | Reply,
) {
  const server = createServer();
  const connections = new Set<ServerHttp2Session>();
  server.on('session', (s) => {
    connections.add(s);
    s.on('close', () => connections.delete(s));
  });
  server.on('stream', (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('error', () => {});
    stream.on('end', async () => {
      const method = String(headers[':path']).split('/').at(-1)!;
      try {
        const frameIn = Buffer.concat(chunks);
        const payload = frameIn.subarray(5);
        const bytes = !frameIn[0]
          ? payload
          : headers['grpc-encoding'] === 'gzip'
            ? gunzipSync(payload)
            : zstdDecompressSync(payload);
        const r = await handler(method, service[method + 'Request']?.decode(bytes) ?? {});
        if (stream.destroyed || stream.closed) return;
        if (r.code) {
          stream.respond(
            { ':status': 200, 'content-type': 'application/grpc', 'grpc-status': String(r.code) },
            { endStream: true },
          );
          return;
        }
        const body = service[method + 'Response']?.encode(r.body ?? {}).finish() ?? Buffer.alloc(0);
        const frame = Buffer.alloc(body.length + 5);
        frame.writeUInt32BE(body.length, 1);
        frame.set(body, 5);
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true },
        );
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end(frame);
      } catch (error) {
        console.error(`Local Temporal RPC ${method} failed`, error);
        if (!stream.closed && !stream.destroyed) stream.close();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      for (const session of connections) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Crash a disposable native API after its transaction commits, before Temporal accepts the work. */
export async function interruptAdmission(
  db: TestDatabase,
  user: ApiClient,
  path: string,
  body: unknown,
  headers: Record<string, string>,
  env: Record<string, string> = {},
) {
  const start = Promise.withResolvers<string>();
  const release = Promise.withResolvers<undefined>();
  const transport = await temporalRpc(async (method, request) => {
    if (method === 'DescribeTaskQueue')
      return {
        body: { pollers: [{ lastAccessTime: { seconds: Math.floor(Date.now() / 1000) } }] },
      };
    if (
      method ===
      (path.endsWith('/cancel') ? 'RequestCancelWorkflowExecution' : 'StartWorkflowExecution')
    ) {
      const workflow = request.workflowExecution as { workflowId?: string } | undefined;
      start.resolve(String(request.workflowId ?? workflow?.workflowId));
      await release.promise;
    }
    return {};
  });
  let native: Awaited<ReturnType<typeof startNative>> | undefined;
  try {
    native = await startNative(db.runtimeUrl, { ...env, TEMPORAL_ADDRESS: transport.address });
    const response = Promise.resolve(user.at(native.publicUrl).post(path, body, headers));
    const unexpected = response.then((r) => {
      if (path.endsWith('/cancel') && r.status === 202 && r.body.cancelRequestedAt)
        return 'agent-run-' + r.body.id;
      throw Error(`Admission returned HTTP ${r.status} before dispatch: ${JSON.stringify(r.body)}`);
    });
    const workflow = await Promise.race([start.promise, unexpected]);
    const exited = once(native.child, 'exit');
    native.child.kill('SIGKILL');
    await exited;
    await response.catch(() => {});
    return workflow;
  } finally {
    release.resolve(undefined);
    await stopNative(native?.child);
    await transport.close();
  }
}
