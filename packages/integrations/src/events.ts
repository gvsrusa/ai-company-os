import { signIntegrationEvent, verifyIntegrationEvent } from '@aicos/backend-native';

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
  return signIntegrationEvent(
    typeof rawBody === 'string' ? Buffer.from(rawBody) : rawBody,
    timestamp,
    secret,
  );
}

/** Receiver-side check: signature over timestamp + raw body, timestamp within the tolerance. */
export function verifyEventSignature(
  rawBody: Uint8Array | string,
  headers: { signature: string | undefined; timestamp: string | undefined },
  secret: string,
  opts: { toleranceSeconds?: number; now?: number } = {},
): boolean {
  return verifyIntegrationEvent(
    typeof rawBody === 'string' ? Buffer.from(rawBody) : rawBody,
    headers.signature,
    headers.timestamp,
    secret,
    opts.now ?? Math.floor(Date.now() / 1000),
    opts.toleranceSeconds ?? 300,
  );
}
