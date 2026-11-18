import { createDb } from '@aicos/database';
import { masterKeyringFromEnv } from '@aicos/integrations';
import { rotateSecretStore, type RotationResult } from './rotate.js';

/**
 * `pnpm secrets:rotate` (ADR-0047): operator-only master-key rotation. Connects with
 * DATABASE_OWNER_URL (aicos_owner, the migration role), never through the API. Reads the keyring
 * from SECRET_STORE_MASTER_KEY_REF (e.g. `1=env:OLD,2=env:NEW`). Prints a summary; remove the old
 * key only once a run reports `remaining: 0`.
 */
export async function runRotation(
  env: Record<string, string | undefined>,
  print: (line: string) => void,
): Promise<RotationResult> {
  const url = env.DATABASE_OWNER_URL;
  if (!url) throw new Error('DATABASE_OWNER_URL is required (the migration role, aicos_owner).');
  const keyring = masterKeyringFromEnv(env);
  if (!keyring) throw new Error('SECRET_STORE_MASTER_KEY_REF is not set: nothing to rotate to.');
  if (keyring.current > 1 && !keyring.keys.has(keyring.current - 1))
    throw new Error(
      `SECRET_STORE_MASTER_KEY_REF must also list the previous key (version ${keyring.current - 1}).`,
    );
  const db = createDb(url, { max: 1 });
  try {
    const r = await rotateSecretStore(db, keyring, (id, reason) =>
      print(`failed: secret ${id}: ${reason}`),
    );
    print(
      `rotated to master key ${r.keyVersion}: rewrapped ${r.rewrapped}, skipped ${r.skipped}, failed ${r.failed}, remaining ${r.remaining}`,
    );
    return r;
  } finally {
    await db.destroy();
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  runRotation(process.env, (l) => console.log(l)).then(
    (r) => process.exit(r.failed > 0 ? 2 : 0),
    (e: unknown) => {
      console.error((e as Error).message);
      process.exit(1);
    },
  );
}
