import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed event delivery (INT-012, ADR-0036). A subscriber verifies
 * `X-AICOS-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>` with the
 * timestamp from `X-AICOS-Timestamp` (unix seconds), rejects stale timestamps, and deduplicates
 * on `X-AICOS-Event-Id` (a delivery may be retried).
 */
export const EVENT_HEADERS = {
  signature: 'x-aicos-signature',
  timestamp: 'x-aicos-timestamp',
  eventId: 'x-aicos-event-id',
  eventType: 'x-aicos-event-type',
  attempt: 'x-aicos-delivery-attempt',
} as const;

export function signEvent(rawBody: Uint8Array | string, timestamp: number, secret: string): string {
  const mac = createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(typeof rawBody === 'string' ? Buffer.from(rawBody) : rawBody)
    .digest('hex');
  return `sha256=${mac}`;
}

/** Receiver-side check: signature over timestamp + raw body, timestamp within the tolerance. */
export function verifyEventSignature(
  rawBody: Uint8Array | string,
  headers: { signature: string | undefined; timestamp: string | undefined },
  secret: string,
  opts: { toleranceSeconds?: number; now?: number } = {},
): boolean {
  const { signature, timestamp } = headers;
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  if (!timestamp || !/^[0-9]{1,12}$/.test(timestamp)) return false;
  const ts = Number(timestamp);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > (opts.toleranceSeconds ?? 300)) return false;
  const expected = Buffer.from(signEvent(rawBody, ts, secret));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
