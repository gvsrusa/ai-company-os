import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEV_ONLY_MASTER_KEY,
  logTouchFailure,
  masterKeyringFromEnv,
  openSecret,
  resolveTenantSecret,
  rewrapSecret,
  sealSecret,
  SecretRevoked,
  SecretStoreNotConfigured,
  SecretUnavailable,
  type MasterKeyring,
  type SecretBinding,
  type VaultRecord,
} from './index.js';

const key = () => randomBytes(32).toString('base64');
const T = '0b5e8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const C = '1c5e8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const at: SecretBinding = { tenantId: T, companyId: C, name: 'GITHUB_TOKEN', version: 1 };
const ring = (spec: string, env: Record<string, string>) =>
  masterKeyringFromEnv({ SECRET_STORE_MASTER_KEY_REF: spec, ...env }) as MasterKeyring;

describe('master keyring', () => {
  it('is off when unset and parses single or versioned keys', () => {
    expect(masterKeyringFromEnv({})).toBeNull();
    expect(masterKeyringFromEnv({ SECRET_STORE_MASTER_KEY_REF: ' ' })).toBeNull();
    expect(ring('env:MK_ONE', { MK_ONE: key() }).current).toBe(1);
    const r = ring('1=env:MK_ONE,3=env:MK_THREE', { MK_ONE: key(), MK_THREE: key() });
    expect(r.current).toBe(3);
    expect([...r.keys.keys()].sort()).toEqual([1, 3]);
  });
  it('refuses the published dev key unless NODE_ENV is development or test', () => {
    const env = { SECRET_STORE_MASTER_KEY_REF: 'env:MK_DEV', MK_DEV: DEV_ONLY_MASTER_KEY };
    for (const NODE_ENV of [undefined, '', 'production', 'staging'])
      expect(() =>
        masterKeyringFromEnv({ ...env, ...(NODE_ENV === undefined ? {} : { NODE_ENV }) }),
      ).toThrow(/published DEV-ONLY key/);
    for (const NODE_ENV of ['development', 'test'])
      expect(masterKeyringFromEnv({ ...env, NODE_ENV })?.current).toBe(1);
  });
  it('rejects malformed configuration without echoing key material', () => {
    const v = key();
    const bad: Record<string, string>[] = [
      { SECRET_STORE_MASTER_KEY_REF: 'MK_ONE' },
      { SECRET_STORE_MASTER_KEY_REF: 'env:MK_ONE' },
      { SECRET_STORE_MASTER_KEY_REF: 'env:MK_ONE', MK_ONE: 'c2hvcnQ=' },
      { SECRET_STORE_MASTER_KEY_REF: 'env:MK_ONE,env:MK_TWO', MK_ONE: v, MK_TWO: v },
      { SECRET_STORE_MASTER_KEY_REF: '1=env:MK_ONE,1=env:MK_TWO', MK_ONE: v, MK_TWO: v },
    ];
    for (const env of bad) {
      let msg = '';
      try {
        masterKeyringFromEnv(env);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toMatch(/SECRET_STORE_MASTER_KEY_REF/);
      expect(msg).not.toContain(v);
      expect(msg).not.toContain('c2hvcnQ=');
    }
  });
});

describe('envelope encryption', () => {
  const r = ring('env:MK_ONE', { MK_ONE: key() });
  it('round-trips and never stores the plaintext', () => {
    const s = sealSecret(r, at, 'ghp_super-secret-value');
    expect(s.keyVersion).toBe(1);
    expect(s.valueCt.toString('latin1')).not.toContain('ghp_super');
    expect(openSecret(r, at, s)).toBe('ghp_super-secret-value');
    // Fresh data key and IV each time.
    expect(sealSecret(r, at, 'ghp_super-secret-value').valueCt.equals(s.valueCt)).toBe(false);
  });
  it('fails closed on any change of row binding, ciphertext or key', () => {
    const s = sealSecret(r, at, 'value-1234');
    const moved: SecretBinding[] = [
      { ...at, tenantId: C },
      { ...at, companyId: T },
      { ...at, name: 'OTHER_NAME' },
      { ...at, version: 2 },
    ];
    for (const b of moved) expect(() => openSecret(r, b, s)).toThrow(SecretUnavailable);
    const flip = (b: Buffer, i: number) => {
      const c = Buffer.from(b);
      c[i] = c[i]! ^ 1;
      return c;
    };
    for (const i of [0, 13, s.valueCt.length - 1])
      expect(() => openSecret(r, at, { ...s, valueCt: flip(s.valueCt, i) })).toThrow(
        /could not be decrypted/,
      );
    expect(() => openSecret(r, at, { ...s, dataKeyCt: flip(s.dataKeyCt, 20) })).toThrow(
      /could not be decrypted/,
    );
    expect(() => openSecret(r, at, { ...s, valueCt: s.valueCt.subarray(0, 10) })).toThrow(
      SecretUnavailable,
    );
    const other = ring('env:MK_ONE', { MK_ONE: key() });
    expect(() => openSecret(other, at, s)).toThrow(/could not be decrypted/);
    // Another secret's sealed value swapped into this row does not open either.
    const b = sealSecret(r, { ...at, name: 'OTHER_NAME' }, 'other');
    expect(() => openSecret(r, at, b)).toThrow(SecretUnavailable);
    expect(() => openSecret(r, at, { ...s, dataKeyCt: b.dataKeyCt })).toThrow(SecretUnavailable);
  });
  it('re-wraps data keys to the newest master key on rotation', () => {
    const k1 = key();
    const old = ring('env:MK_ONE', { MK_ONE: k1 });
    const s = sealSecret(old, at, 'rotate-me-please');
    const both = ring('1=env:MK_ONE,2=env:MK_TWO', { MK_ONE: k1, MK_TWO: key() });
    const w = rewrapSecret(both, at, s);
    expect(w?.keyVersion).toBe(2);
    expect(rewrapSecret(both, at, { ...s, ...w! })).toBeNull();
    // Only the new key is needed afterwards; the value ciphertext did not change.
    const onlyNew = { current: 2, keys: new Map([[2, both.keys.get(2)!]]) };
    expect(openSecret(onlyNew, at, { ...s, ...w! })).toBe('rotate-me-please');
    expect(() => openSecret(onlyNew, at, s)).toThrow(/master key version 1/);
  });
});

describe('resolveTenantSecret', () => {
  const r = ring('env:MK_ONE', { MK_ONE: key() });
  const sealed = sealSecret(r, at, 'tok-from-vault');
  const row: VaultRecord = { ...at, status: 'active', ...sealed };
  const vault = (rec: VaultRecord | null, keyring: MasterKeyring | null = r) => {
    const used: string[] = [];
    return {
      used,
      access: {
        keyring,
        read: async (companyId: string, name: string) =>
          rec && rec.companyId === companyId && rec.name === name ? rec : null,
        touched: async (x: VaultRecord) => void used.push(x.name),
      },
    };
  };
  it('resolves an active secret of the record company and records the use', async () => {
    const v = vault(row);
    await expect(
      resolveTenantSecret('vault:GITHUB_TOKEN', T, { companyId: C, vault: v.access }),
    ).resolves.toBe('tok-from-vault');
    expect(v.used).toEqual(['GITHUB_TOKEN']);
  });
  it('refuses clearly: no store, store off, no company, other company, revoked', async () => {
    const ref = 'vault:GITHUB_TOKEN';
    await expect(resolveTenantSecret(ref, T, { companyId: C })).rejects.toThrow(
      /not available to this process/,
    );
    await expect(
      resolveTenantSecret(ref, T, { companyId: C, vault: vault(row, null).access }),
    ).rejects.toThrow(SecretStoreNotConfigured);
    await expect(resolveTenantSecret(ref, T, { vault: vault(row).access })).rejects.toThrow(
      /belongs to a company/,
    );
    await expect(
      resolveTenantSecret(ref, T, { companyId: T, vault: vault(row).access }),
    ).rejects.toThrow(/does not exist in this company/);
    await expect(
      resolveTenantSecret(ref, C, { companyId: C, vault: vault(row).access }),
    ).rejects.toThrow(/does not exist/);
    const revoked: VaultRecord = {
      ...row,
      status: 'revoked',
      valueCt: null,
      dataKeyCt: null,
      keyVersion: null,
    };
    await expect(
      resolveTenantSecret(ref, T, { companyId: C, vault: vault(revoked).access }),
    ).rejects.toThrow(SecretRevoked);
  });
  it('keeps env references working through the same entry point', async () => {
    const env = { SHARED_SECRET_REFS: 'env:SHARED_GH', SHARED_GH: 'tok-shared' };
    await expect(resolveTenantSecret('env:SHARED_GH', T, { env })).resolves.toBe('tok-shared');
    await expect(resolveTenantSecret('env:GITHUB_TOKEN', T, { env })).rejects.toThrow(
      /not permitted/,
    );
  });
});

describe('logTouchFailure (best-effort last-used update)', () => {
  it('logs the company and the error code only, never the secret name, value or message', () => {
    const lines: { obj: object; msg: string }[] = [];
    const log = { warn: (obj: object, msg: string) => void lines.push({ obj, msg }) };
    const e = Object.assign(new Error('update of MODEL_KEY=sk-live-123 failed'), {
      code: '40001',
    });
    logTouchFailure(log, 'c-1')(e);
    expect(lines).toEqual([
      { obj: { companyId: 'c-1', code: '40001' }, msg: 'secret last-used time not recorded' },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/MODEL_KEY|sk-live/);
    logTouchFailure(log, 'c-1')('weird');
    expect(lines[1]!.obj).toEqual({ companyId: 'c-1', code: null });
    // No logger: nothing thrown.
    expect(() => logTouchFailure(undefined, 'c-1')(e)).not.toThrow();
  });
});
