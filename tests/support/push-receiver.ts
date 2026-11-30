import { createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in push service for integration tests (ADR-0058, ADR-0109): a local HTTP server that
 * records every request and answers each path from a script (`respond`), 201 by default, and a
 * browser key pair that decrypts what it receives (RFC 8291 aes128gcm, one record).
 */

export function pushTestEnv() {
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  return {
    VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
    VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
    VAPID_SUBJECT: 'mailto:ops@example.test',
    ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
  };
}

export function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    decrypt(body: Buffer): unknown {
      const salt = body.subarray(0, 16);
      const idlen = body[20]!;
      const asPublic = body.subarray(21, 21 + idlen);
      const ct = body.subarray(21 + idlen);
      const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
      const expand = (prk: Buffer, info: string | Buffer, n: number) =>
        hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, n);
      const ikm = expand(
        hmac(auth, ecdh.computeSecret(asPublic)),
        Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]),
        32,
      );
      const prk = hmac(salt, ikm);
      const d = createDecipheriv(
        'aes-128-gcm',
        expand(prk, 'Content-Encoding: aes128gcm\0', 16),
        expand(prk, 'Content-Encoding: nonce\0', 12),
      );
      d.setAuthTag(ct.subarray(ct.length - 16));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
    },
  };
}
export type Browser = ReturnType<typeof browser>;

/** One scripted answer: a status (and headers), or `drop` to close the socket unanswered. */
export type Reply = { status: number; headers?: Record<string, string> } | 'drop';

export interface PushReceiver {
  base: string;
  seen: { path: string; status: number | 'drop'; body: Buffer }[];
  /** Answers the next requests to `/<path>` in order; afterwards 201. */
  respond(path: string, ...replies: Reply[]): void;
  close(): Promise<void>;
}

export async function startPushReceiver(): Promise<PushReceiver> {
  const scripts = new Map<string, Reply[]>();
  const seen: PushReceiver['seen'] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const reply = scripts.get(req.url!)?.shift() ?? { status: 201 };
      seen.push({
        path: req.url!,
        status: reply === 'drop' ? 'drop' : reply.status,
        body: Buffer.concat(chunks),
      });
      if (reply === 'drop') {
        req.socket.destroy();
        return;
      }
      res.writeHead(reply.status, reply.headers ?? {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    respond(path, ...replies) {
      scripts.set(`/${path}`, replies);
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
