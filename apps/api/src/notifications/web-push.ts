import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';

/**
 * Web Push with node:crypto only (ADR-0058): message encryption per RFC 8291 (aes128gcm, RFC
 * 8188) and VAPID application-server identification per RFC 8292 (ES256 JWT). No third-party
 * library: the two RFCs are small, and the request itself goes through the platform's guarded
 * HTTP client (address policy, timeouts, response cap) like every other outbound call.
 */

const b64u = (b: Buffer) => b.toString('base64url');
const unb64u = (s: string) => Buffer.from(s.replace(/=+$/, ''), 'base64url');
const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest();
/** HKDF-Expand for one block (every output here is ≤ 32 bytes). */
const expand = (prk: Buffer, info: Buffer, len: number) =>
  hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, len);

export interface Vapid {
  /** Uncompressed P-256 public key, base64url (65 bytes) — the browser's applicationServerKey. */
  publicKey: string;
  /** `mailto:` or `https:` contact for the push service operator. */
  subject: string;
  key: KeyObject;
}

/**
 * Parses VAPID keys in the usual base64url form (65-byte public point, 32-byte private scalar)
 * and checks that they belong together. Returns null when push is not configured; throws on a
 * malformed or mismatched configuration so a deployment never runs with broken keys.
 */
export function loadVapid(env: {
  VAPID_PUBLIC_KEY?: string | undefined;
  VAPID_PRIVATE_KEY?: string | undefined;
  VAPID_SUBJECT?: string | undefined;
}): Vapid | null {
  const { VAPID_PUBLIC_KEY: pub, VAPID_PRIVATE_KEY: priv, VAPID_SUBJECT: subject } = env;
  if (!pub && !priv && !subject) return null;
  if (!pub || !priv || !subject)
    throw new Error('VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are set together');
  if (!/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(subject))
    throw new Error('VAPID_SUBJECT must be a mailto: or https: URL');
  const point = unb64u(pub);
  // A scalar with leading zero bytes may be printed shorter; it is still the same key.
  const raw = unb64u(priv);
  const d = raw.length < 32 ? Buffer.concat([Buffer.alloc(32 - raw.length), raw]) : raw;
  if (point.length !== 65 || point[0] !== 4 || d.length !== 32)
    throw new Error(
      'VAPID keys must be a base64url P-256 key pair (65-byte public, 32-byte private)',
    );
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  if (!ecdh.getPublicKey().equals(point))
    throw new Error('VAPID_PUBLIC_KEY does not belong to VAPID_PRIVATE_KEY');
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: b64u(d),
      x: b64u(point.subarray(1, 33)),
      y: b64u(point.subarray(33, 65)),
    },
    format: 'jwk',
  });
  return { publicKey: b64u(point), subject, key };
}

/** `Authorization: vapid t=…, k=…` for one push service origin (RFC 8292 §3). */
export function vapidAuthorization(vapid: Vapid, endpoint: string, now = Date.now()): string {
  const aud = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(
    Buffer.from(
      JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: vapid.subject }),
    ),
  );
  const input = `${header}.${claims}`;
  const sig = sign('sha256', Buffer.from(input), { key: vapid.key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${input}.${b64u(sig)}, k=${vapid.publicKey}`;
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
  const uaPublic = unb64u(keys.p256dh);
  const authSecret = unb64u(keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16)
    throw new Error('invalid subscription keys');
  const ecdh = createECDH('prime256v1');
  if (opts.senderPrivateKey) ecdh.setPrivateKey(opts.senderPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = expand(prkKey, keyInfo, 32);
  const salt = opts.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // A single record: the payload, then the last-record delimiter 0x02, no padding.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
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
