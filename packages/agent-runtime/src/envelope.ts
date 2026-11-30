import { signWorkEnvelope, verifyWorkEnvelope } from '@aicos/backend-native';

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

export function signEnvelope(env: WorkEnvelope, key: string): string {
  return signWorkEnvelope(JSON.stringify(env), key);
}

export class EnvelopeRejected extends Error {}

export function verifyEnvelope(token: string, key: string, now = Date.now()): WorkEnvelope {
  try {
    return verifyWorkEnvelope(token, key, now);
  } catch (error) {
    throw new EnvelopeRejected(error instanceof Error ? error.message : 'malformed envelope');
  }
}
