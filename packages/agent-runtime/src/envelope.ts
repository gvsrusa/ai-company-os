import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Work envelope (ADR-0023): the API signs which run a workflow may execute. The worker verifies
 * it before setting database context, so a workflow started by anything other than the API
 * (or with tampered history) cannot act on a run. HMAC-SHA256, base64url, with expiry.
 */
export interface WorkEnvelope {
  runId: string;
  tenantId: string;
  /** Epoch seconds. */
  exp: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function signEnvelope(env: WorkEnvelope, key: string): string {
  const body = Buffer.from(JSON.stringify(env)).toString('base64url');
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

export class EnvelopeRejected extends Error {}

export function verifyEnvelope(token: string, key: string, now = Date.now()): WorkEnvelope {
  const [body, tag] = token.split('.');
  if (!body || !tag) throw new EnvelopeRejected('malformed envelope');
  const expected = Buffer.from(createHmac('sha256', key).update(body).digest('base64url'));
  const given = Buffer.from(tag);
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    throw new EnvelopeRejected('bad signature');
  let env: unknown;
  try {
    env = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new EnvelopeRejected('malformed envelope');
  }
  const e = env as Partial<WorkEnvelope>;
  if (
    typeof e.runId !== 'string' ||
    !UUID.test(e.runId) ||
    typeof e.tenantId !== 'string' ||
    !UUID.test(e.tenantId) ||
    typeof e.exp !== 'number'
  ) {
    throw new EnvelopeRejected('invalid envelope fields');
  }
  if (e.exp * 1000 < now) throw new EnvelopeRejected('envelope expired');
  return { runId: e.runId, tenantId: e.tenantId, exp: e.exp };
}
