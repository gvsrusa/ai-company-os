import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  resolveSecret,
  resolveTenantEnvSecret,
  SecretUnavailable,
  vaultSecretName,
} from './secrets.js';

/**
 * Envelope encryption for the tenant secret store (INT-001, ADR-0047). node:crypto only.
 *
 * - Each secret value is encrypted with its own random 256-bit data key (AES-256-GCM, random
 *   96-bit IV, 128-bit tag).
 * - The data key is encrypted ("wrapped") with a platform master key, also AES-256-GCM.
 * - Both encryptions authenticate additional data that binds the ciphertext to its row:
 *   tenant, company, secret name and secret version (and, for the wrapped key, the master key
 *   version). A ciphertext copied to another row, company, tenant, name or version fails to
 *   decrypt instead of yielding a value.
 * - Stored layout of both blobs: iv (12 bytes) || tag (16 bytes) || ciphertext.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** Master keys by version; `current` is the newest one, used for every new wrap. */
export interface MasterKeyring {
  readonly current: number;
  readonly keys: ReadonlyMap<number, Buffer>;
}

/** Where a sealed secret lives; all of it is authenticated. */
export interface SecretBinding {
  tenantId: string;
  companyId: string;
  name: string;
  /** The secret's row version (advances on every new value). */
  version: number;
}

export interface SealedSecret {
  valueCt: Buffer;
  dataKeyCt: Buffer;
  keyVersion: number;
}

/** The secret store is switched off: no master key is configured. */
export class SecretStoreNotConfigured extends SecretUnavailable {
  constructor() {
    super('the secret store is not configured on this deployment (SECRET_STORE_MASTER_KEY_REF)');
  }
}

/** The DEV-ONLY master key published in .env.example; refused outside development and test. */
export const DEV_ONLY_MASTER_KEY = 'ZGV2LW9ubHktc2VjcmV0LXN0b3JlLWtleS0wMTIzNDU=';

const ENTRY = /^(?:([1-9][0-9]{0,5})=)?(env:[A-Z][A-Z0-9_]{2,63})$/;
const BASE64 = /^[A-Za-z0-9+/]{43}=$/;

/**
 * Reads the master keyring from `SECRET_STORE_MASTER_KEY_REF`. Unset or empty: null (the store
 * is off and `vault:` references are refused; there is no plaintext fallback). Accepted forms:
 *
 * - `env:NAME` — a single master key, version 1;
 * - `1=env:OLD,2=env:NEW` — versioned keys; the highest version is current, older ones stay
 *   readable until the operator CLI `pnpm secrets:rotate` (run as aicos_owner; ADR-0047
 *   decision 9) has re-wrapped every data key. There is no rotation API endpoint.
 *
 * Each referenced variable holds exactly 32 random bytes, base64-encoded. Errors name the
 * variable and version but never echo a value.
 */
export function masterKeyringFromEnv(
  src: Record<string, string | undefined> = process.env,
): MasterKeyring | null {
  const spec = (src.SECRET_STORE_MASTER_KEY_REF ?? '').trim();
  if (!spec) return null;
  const entries = spec.split(',').map((s) => s.trim());
  const keys = new Map<number, Buffer>();
  for (const entry of entries) {
    const m = ENTRY.exec(entry);
    if (!m?.[2])
      throw new Error(
        'SECRET_STORE_MASTER_KEY_REF: expected env:NAME or a list like 1=env:OLD,2=env:NEW',
      );
    if (!m[1] && entries.length > 1)
      throw new Error(
        'SECRET_STORE_MASTER_KEY_REF: every key of a list needs a version (n=env:NAME)',
      );
    const version = m[1] ? Number(m[1]) : 1;
    if (keys.has(version))
      throw new Error(`SECRET_STORE_MASTER_KEY_REF: version ${version} is listed twice`);
    let raw: string;
    try {
      raw = resolveSecret(m[2], src).trim();
    } catch {
      throw new Error(`SECRET_STORE_MASTER_KEY_REF: ${m[2]} (version ${version}) is not set`);
    }
    const key = BASE64.test(raw) ? Buffer.from(raw, 'base64') : null;
    if (key?.length !== KEY_BYTES)
      throw new Error(
        `SECRET_STORE_MASTER_KEY_REF: ${m[2]} (version ${version}) must be 32 random bytes in base64`,
      );
    // An unset NODE_ENV counts as production: the published dev key must never protect real data.
    const devOrTest = src.NODE_ENV === 'development' || src.NODE_ENV === 'test';
    if (raw === DEV_ONLY_MASTER_KEY && !devOrTest)
      throw new Error(
        `SECRET_STORE_MASTER_KEY_REF: ${m[2]} (version ${version}) is the published DEV-ONLY key; generate a real key (openssl rand -base64 32)`,
      );
    keys.set(version, key);
  }
  return { current: Math.max(...keys.keys()), keys };
}

const valueAad = (b: SecretBinding): Buffer =>
  Buffer.from(`aicos-vault-v1\nvalue\n${b.tenantId}\n${b.companyId}\n${b.name}\n${b.version}`);
const keyAad = (b: SecretBinding, keyVersion: number): Buffer =>
  Buffer.from(
    `aicos-vault-v1\ndata-key\n${b.tenantId}\n${b.companyId}\n${b.name}\n${b.version}\n${keyVersion}`,
  );

function seal(key: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const c = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

function open(key: Buffer, aad: Buffer, blob: Buffer): Buffer {
  if (blob.length < IV_BYTES + TAG_BYTES) throw new Error('truncated');
  const d = createDecipheriv('aes-256-gcm', key, blob.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  d.setAAD(aad);
  d.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([d.update(blob.subarray(IV_BYTES + TAG_BYTES)), d.final()]);
}

function masterKey(ring: MasterKeyring, version: number): Buffer {
  const k = ring.keys.get(version);
  if (!k)
    throw new SecretUnavailable(
      `the secret was encrypted with master key version ${version}, which this process does not have`,
    );
  return k;
}

const undecryptable = () =>
  new SecretUnavailable('the secret could not be decrypted (it was altered or moved)');

/** Encrypts a value under a fresh data key wrapped with the current master key. */
export function sealSecret(
  ring: MasterKeyring,
  binding: SecretBinding,
  plaintext: string,
): SealedSecret {
  const dataKey = randomBytes(KEY_BYTES);
  const value = Buffer.from(plaintext, 'utf8');
  try {
    return {
      valueCt: seal(dataKey, valueAad(binding), value),
      dataKeyCt: seal(masterKey(ring, ring.current), keyAad(binding, ring.current), dataKey),
      keyVersion: ring.current,
    };
  } finally {
    dataKey.fill(0);
    value.fill(0);
  }
}

function unwrap(ring: MasterKeyring, binding: SecretBinding, sealed: SealedSecret): Buffer {
  const mk = masterKey(ring, sealed.keyVersion);
  try {
    return open(mk, keyAad(binding, sealed.keyVersion), sealed.dataKeyCt);
  } catch {
    throw undecryptable();
  }
}

/** Decrypts a sealed value; any tampering, swap or wrong key fails closed (SecretUnavailable). */
export function openSecret(
  ring: MasterKeyring,
  binding: SecretBinding,
  sealed: SealedSecret,
): string {
  const dataKey = unwrap(ring, binding, sealed);
  try {
    const value = open(dataKey, valueAad(binding), sealed.valueCt);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(value);
    } finally {
      value.fill(0);
    }
  } catch (e) {
    if (e instanceof SecretUnavailable) throw e;
    throw undecryptable();
  } finally {
    dataKey.fill(0);
  }
}

/**
 * Re-wraps the data key with the current master key (master-key rotation). The value
 * ciphertext is unchanged; null when it is already wrapped with the current key.
 */
export function rewrapSecret(
  ring: MasterKeyring,
  binding: SecretBinding,
  sealed: SealedSecret,
): Pick<SealedSecret, 'dataKeyCt' | 'keyVersion'> | null {
  if (sealed.keyVersion === ring.current) return null;
  const dataKey = unwrap(ring, binding, sealed);
  try {
    return {
      dataKeyCt: seal(masterKey(ring, ring.current), keyAad(binding, ring.current), dataKey),
      keyVersion: ring.current,
    };
  } finally {
    dataKey.fill(0);
  }
}

/** A stored secret row as a resolver reads it (ciphertext only; never a value). */
export interface VaultRecord extends SecretBinding {
  status: 'active' | 'revoked';
  valueCt: Buffer | null;
  dataKeyCt: Buffer | null;
  keyVersion: number | null;
}

/** A revoked secret is referenced: the reference fails until a new value is set. */
export class SecretRevoked extends SecretUnavailable {}

/**
 * Access to the secret store from one process and one database context. `read` runs under the
 * caller's RLS context (a tenant member, the tenant's service principal, or the run-bound
 * worker, which sees only its run's company), so another tenant's or company's secret is simply
 * absent.
 */
export interface VaultAccess {
  keyring: MasterKeyring | null;
  read(companyId: string, name: string): Promise<VaultRecord | null>;
  /** Records a successful use (`last_used_at`); the store throttles the write. */
  touched?(record: VaultRecord): Promise<void>;
}

/**
 * Reports a failed last-used update (best effort, ADR-0047): the company and the database error
 * code only, never the secret's name, value or the driver's message.
 */
export const logTouchFailure =
  (log: { warn(obj: object, msg: string): void } | undefined, companyId: string) =>
  (e: unknown): void => {
    const code = (e as { code?: unknown } | null)?.code;
    log?.warn(
      { companyId, code: typeof code === 'string' ? code : null },
      'secret last-used time not recorded',
    );
  };

export interface TenantSecretOptions {
  /** The company of the record that holds the reference; required for `vault:` references. */
  companyId?: string | null;
  /** The secret store; absent: `vault:` references are not available to this caller. */
  vault?: VaultAccess | null;
  /** Where `env:` references are resolved (default: this process's environment). */
  env?: Record<string, string | undefined>;
}

/**
 * Resolves a tenant-chosen secret reference just in time (ADR-0028, ADR-0047).
 *
 * - `env:` references: the tenant's own namespace or an operator-shared reference.
 * - `vault:NAME`: the active secret NAME of `companyId`, read through `vault.read` and decrypted
 *   in this process. A missing secret, a revoked one, a switched-off store and any decryption
 *   failure each throw a distinct, value-free SecretUnavailable.
 */
export async function resolveTenantSecret(
  ref: string,
  tenantId: string,
  opts: TenantSecretOptions = {},
): Promise<string> {
  const name = vaultSecretName(ref);
  if (name === null) return resolveTenantEnvSecret(ref, tenantId, opts.env ?? process.env);
  const vault = opts.vault;
  if (!vault)
    throw new SecretUnavailable(
      `${ref} is a secret store reference, which is not available to this process`,
    );
  if (!vault.keyring) throw new SecretStoreNotConfigured();
  if (!opts.companyId)
    throw new SecretUnavailable(`${ref} belongs to a company, and this use has none`);
  const rec = await vault.read(opts.companyId, name);
  if (!rec || rec.tenantId !== tenantId || rec.companyId !== opts.companyId || rec.name !== name)
    throw new SecretUnavailable(`secret ${name} does not exist in this company`);
  if (rec.status !== 'active' || !rec.valueCt || !rec.dataKeyCt || rec.keyVersion === null)
    throw new SecretRevoked(`secret ${name} was revoked; set a new value to use it again`);
  const value = openSecret(vault.keyring, rec, {
    valueCt: rec.valueCt,
    dataKeyCt: rec.dataKeyCt,
    keyVersion: rec.keyVersion,
  });
  await vault.touched?.(rec);
  return value;
}
