import { createHash } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';

/** Derives a 256-bit key from the configured secret (input is ≥32 chars, enforced by env). */
export function sealKey(secret: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(`aicos-session:${secret}`).digest());
}

/** Authenticated encryption (JWE dir/A256GCM) with expiry; tampering or expiry → null. */
export async function seal(
  payload: Record<string, unknown>,
  key: Uint8Array,
  ttlSeconds: number,
): Promise<string> {
  return new EncryptJWT(payload)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .encrypt(key);
}

export async function unseal(
  token: string,
  key: Uint8Array,
): Promise<Record<string, unknown> | null> {
  try {
    const { payload } = await jwtDecrypt(token, key, {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    });
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

export const CHUNK_SIZE = 3800;

/** Splits a value across cookies so each stays under browser limits (~4096 bytes incl. name/attrs). */
export function chunk(value: string, size = CHUNK_SIZE): string[] {
  const parts: string[] = [];
  for (let i = 0; i < value.length; i += size) parts.push(value.slice(i, i + size));
  return parts.length ? parts : [''];
}
