import { sql, type Kysely } from 'kysely';
import { rewrapSecret, SecretUnavailable, type MasterKeyring } from '@aicos/integrations';
import type { DB } from '@aicos/database';

export interface RotationResult {
  keyVersion: number;
  /** Data keys re-wrapped from the previous master key to the current one. */
  rewrapped: number;
  /** Secrets that changed meanwhile (a new value is already wrapped with the current key). */
  skipped: number;
  /** Data keys that could not be opened with the configured previous key (left unchanged). */
  failed: number;
  /** Active secrets still wrapped with an older master key after this run. */
  remaining: number;
}

interface RewrapRow {
  id: string;
  tenant_id: string;
  company_id: string;
  name: string;
  version: number;
  data_key_ct: Buffer;
  key_version: number;
}

/**
 * Master-key rotation (ADR-0047), run only by the operator CLI as aicos_owner: the rotation
 * definers are not executable by app_runtime. Every active secret wrapped with the previous
 * master key (current - 1) is unwrapped and re-wrapped with the current one; value ciphertext is
 * never read or changed. A secret one step further behind is left alone and counted in
 * `remaining` (finish the earlier rotation first). Idempotent: a re-run re-wraps nothing new.
 */
export async function rotateSecretStore(
  owner: Kysely<DB>,
  keyring: MasterKeyring,
  onFailure: (secretId: string, reason: string) => void = () => undefined,
): Promise<RotationResult> {
  const from = keyring.current - 1;
  let rewrapped = 0;
  let skipped = 0;
  let failed = 0;
  let after: string | null = null;
  for (;;) {
    const batch: { rows: RewrapRow[] } = await sql<RewrapRow>`
      SELECT * FROM auth.secret_store_rewrap_batch(${keyring.current}::integer, ${after}::uuid, 200)`.execute(
      owner,
    );
    if (!batch.rows.length) break;
    for (const r of batch.rows) {
      after = r.id;
      if (r.key_version !== from) continue;
      let w: ReturnType<typeof rewrapSecret>;
      try {
        // Only the data key is opened; the value ciphertext is not needed to re-wrap it.
        w = rewrapSecret(
          keyring,
          { tenantId: r.tenant_id, companyId: r.company_id, name: r.name, version: r.version },
          { valueCt: Buffer.alloc(0), dataKeyCt: r.data_key_ct, keyVersion: r.key_version },
        );
      } catch (e) {
        if (!(e instanceof SecretUnavailable)) throw e;
        failed++;
        onFailure(r.id, e.message);
        continue;
      }
      if (!w) continue;
      const done = await sql<{ ok: boolean }>`
        SELECT auth.secret_store_rewrap(${r.id}::uuid, ${r.version}::integer,
          ${r.key_version}::integer, ${w.keyVersion}::integer, ${w.dataKeyCt}::bytea) AS ok`.execute(
        owner,
      );
      if (done.rows[0]?.ok) rewrapped++;
      else skipped++;
    }
  }
  const pending = await sql<{
    n: string;
  }>`SELECT auth.secret_store_pending(${keyring.current}::integer) AS n`.execute(owner);
  return {
    keyVersion: keyring.current,
    rewrapped,
    skipped,
    failed,
    remaining: Number(pending.rows[0]?.n ?? 0),
  };
}
