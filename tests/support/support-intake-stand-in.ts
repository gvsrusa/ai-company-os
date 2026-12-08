import { createHash, createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

/**
 * A local stand-in for an operator-owned support intake speaking `support-intake-v1` (ADR-0239).
 * No real support destination is qualified, so tests never leave the machine: this loopback
 * server requires the bearer token, records the exact bytes of every POST it received, keeps one
 * acceptance per idempotency key (a resend under the same key gets the same acceptance ID), and
 * answers `GET /reports/<key>` with that acceptance or 404.
 *
 * `next` scripts how the following POSTs are answered:
 * - `ok`: accepted, with a signed acceptance;
 * - `bare`: accepted but answered `200 {"ok":true}` with no signature (confirms nothing);
 * - `forged`: accepted, signed with the wrong key;
 * - `400` / `500`: refused / server error (nothing accepted);
 * - `hang`: accepted and stored, then the reply is held back for `holdMs` (a timeout after
 *   remote acceptance);
 * - `drop`: accepted and stored, then the connection is destroyed.
 */
export type IntakeMode = 'ok' | 'bare' | 'forged' | '400' | '500' | 'hang' | 'drop';

export interface IntakeReceipt {
  key: string;
  authorization: string | undefined;
  digestHeader: string | undefined;
  /** The exact bytes received. */
  raw: Buffer;
  answered: IntakeMode;
}

export interface SupportIntakeStandIn {
  url: string;
  token: string;
  acceptanceKey: string;
  received: IntakeReceipt[];
  /** Acceptance IDs held per idempotency key (one per key, ever). */
  accepted: Map<string, { acceptanceId: string; payloadDigest: string }>;
  next: IntakeMode[];
  holdMs: number;
  lookups: number;
  close(): Promise<void>;
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

export function signAcceptance(key: string, acceptanceId: string, idem: string, digest: string) {
  return createHmac('sha256', key)
    .update(`support-intake-v1\n${acceptanceId}\n${idem}\n${digest}`)
    .digest('hex');
}

export async function startSupportIntake(
  token: string,
  acceptanceKey: string,
): Promise<SupportIntakeStandIn> {
  let counter = 0;
  const held: ServerResponse[] = [];
  const state: SupportIntakeStandIn = {
    url: '',
    token,
    acceptanceKey,
    received: [],
    accepted: new Map(),
    next: [],
    holdMs: 12_000,
    lookups: 0,
    close: async () => {
      for (const r of held) r.destroy();
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
  const reply = (res: ServerResponse, status: number, body: unknown) => {
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  };
  const acceptance = (key: string, digest: string, signingKey = state.acceptanceKey) => {
    let held = state.accepted.get(key);
    if (!held) {
      held = { acceptanceId: `sr_${++counter}`, payloadDigest: digest };
      state.accepted.set(key, held);
    }
    return {
      acceptanceId: held.acceptanceId,
      idempotencyKey: key,
      payloadDigest: held.payloadDigest,
      signature: signAcceptance(signingKey, held.acceptanceId, key, held.payloadDigest),
    };
  };
  const server = createServer((req, res) => {
    void (async () => {
      const raw = await read(req);
      if (req.headers.authorization !== `Bearer ${state.token}`)
        return reply(res, 401, { error: 'unauthorized' });
      const lookup = /^\/intake\/reports\/([0-9a-f-]{36})$/.exec(req.url ?? '');
      if (req.method === 'GET' && lookup) {
        state.lookups += 1;
        const key = lookup[1]!;
        const held = state.accepted.get(key);
        if (!held) return reply(res, 404, { error: 'not_found' });
        return reply(res, 200, acceptance(key, held.payloadDigest));
      }
      if (req.method !== 'POST' || req.url !== '/intake/reports')
        return reply(res, 404, { error: 'not_found' });
      const key = String(req.headers['idempotency-key'] ?? '');
      const mode = state.next.shift() ?? 'ok';
      state.received.push({
        key,
        authorization: req.headers.authorization,
        digestHeader: req.headers['x-payload-digest'] as string | undefined,
        raw,
        answered: mode,
      });
      const digest = `sha256:${sha256(raw)}`;
      switch (mode) {
        case 'ok':
          return reply(res, 201, acceptance(key, digest));
        case 'bare':
          acceptance(key, digest);
          return reply(res, 200, { ok: true });
        case 'forged':
          return reply(res, 201, acceptance(key, digest, 'not-the-acceptance-key'));
        case '400':
          return reply(res, 400, { error: 'bad_request' });
        case '500':
          return reply(res, 500, { error: 'internal' });
        case 'hang': {
          const body = acceptance(key, digest);
          held.push(res);
          setTimeout(() => reply(res, 201, body), state.holdMs).unref();
          return;
        }
        case 'drop':
          acceptance(key, digest);
          req.socket.destroy();
      }
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/intake`;
  return state;
}
