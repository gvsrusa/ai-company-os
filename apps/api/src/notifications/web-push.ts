import { encryptPushPayload, loadPushVapid } from '@aicos/backend-native';

export type Vapid = NonNullable<ReturnType<typeof loadPushVapid>>;

export function loadVapid(env: {
  VAPID_PUBLIC_KEY?: string | undefined;
  VAPID_PRIVATE_KEY?: string | undefined;
  VAPID_SUBJECT?: string | undefined;
}): Vapid | null {
  return loadPushVapid(
    env.VAPID_PUBLIC_KEY ?? '',
    env.VAPID_PRIVATE_KEY ?? '',
    env.VAPID_SUBJECT ?? '',
  );
}

export function vapidAuthorization(vapid: Vapid, endpoint: string, now = Date.now()): string {
  return vapid.authorization(endpoint, now);
}

export interface EncryptOptions {
  /** Fixed salt and sender key: tests only (RFC 8291 Appendix A). */
  salt?: Buffer;
  senderPrivateKey?: Buffer;
}

/** Encrypts one payload for one subscription as a single aes128gcm record (RFC 8291 §3.4). */
export function encryptPayload(
  plaintext: Buffer,
  keys: { p256dh: string; auth: string },
  opts: EncryptOptions = {},
): Buffer {
  return encryptPushPayload(plaintext, keys.p256dh, keys.auth, opts.salt, opts.senderPrivateKey);
}

/** Everything needed to POST one push message; the caller sends it. */
export function pushRequest(
  vapid: Vapid,
  sub: { endpoint: string; p256dh: string; auth: string },
  payload: string,
  ttlSeconds: number,
): { headers: Record<string, string>; body: Buffer } {
  return {
    headers: {
      authorization: vapidAuthorization(vapid, sub.endpoint),
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: String(ttlSeconds),
      urgency: 'normal',
    },
    body: encryptPayload(Buffer.from(payload, 'utf8'), sub),
  };
}
