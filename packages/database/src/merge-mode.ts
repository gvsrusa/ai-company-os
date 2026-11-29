import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.js';

/**
 * Destination-safe merge mode (ADR-0082), shared by the merge-target builder (API and worker),
 * approval decisions, the executor and the mode's own write. Everything reads in the caller's
 * transaction under its row policies.
 */
type Trx = Transaction<DB>;

export type MergeMode = 'direct' | 'external';

/** A repository's merge mode as stored; no row is `direct` at version 0. */
export interface MergeModeSetting {
  mode: MergeMode;
  version: number;
}

/** What a merge target binds (contracts: MergeModeBinding). Absent on a target: direct, v0. */
export interface MergeModeBinding {
  mode: MergeMode;
  version: number;
}

export async function mergeModeOf(trx: Trx, repositoryId: string): Promise<MergeModeSetting> {
  const row = await trx
    .selectFrom('repository_merge_modes')
    .select(['mode', 'version'])
    .where('repository_id', '=', repositoryId)
    .executeTakeFirst();
  return row ? { mode: row.mode, version: row.version } : { mode: 'direct', version: 0 };
}

/**
 * Serializes a merge-mode change with executions of the repository's merges: an execution holds
 * the shared lock while it reads the mode and talks to GitHub; a change takes it exclusively, so
 * it waits for running executions and the next one sees the new mode. Transaction-scoped
 * advisory locks need no table privilege, so a member who executes their own request takes it
 * too.
 */
export async function lockMergeMode(trx: Trx, repositoryId: string, exclusive: boolean) {
  const k = `merge_mode:${repositoryId}`;
  await (
    exclusive
      ? sql`SELECT pg_advisory_xact_lock(hashtextextended(${k}, 0))`
      : sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${k}, 0))`
  ).execute(trx);
}

/** The binding a new target carries: only a stored mode is bound (so v0 targets are unchanged). */
export const bindMergeMode = (s: MergeModeSetting): MergeModeBinding | undefined =>
  s.version > 0 ? { mode: s.mode, version: s.version } : undefined;

/** The mode a target was approved under (absent: direct, version 0). */
export const boundMergeMode = (t: { mergeMode?: MergeModeBinding | undefined }): MergeModeBinding =>
  t.mergeMode ?? { mode: 'direct', version: 0 };

export type MergeModeVerdict =
  | { ok: true; mode: MergeMode }
  | { ok: false; code: 'merge_mode_changed'; error: string; current: MergeModeSetting };

/**
 * The repository's mode must still be the one the target binds (mode and version). Any change
 * after the request was raised is final: the request can never complete, in either mode.
 */
export async function verifyMergeMode(
  trx: Trx,
  target: { repositoryId: string; mergeMode?: MergeModeBinding | undefined },
): Promise<MergeModeVerdict> {
  const current = await mergeModeOf(trx, target.repositoryId);
  const bound = boundMergeMode(target);
  if (current.version === bound.version && current.mode === bound.mode)
    return { ok: true, mode: bound.mode };
  return {
    ok: false,
    code: 'merge_mode_changed',
    current,
    error:
      current.mode === bound.mode
        ? `The merge mode of this repository was changed after this request was raised (version ${bound.version} → ${current.version}). Raise a new request.`
        : `This repository now completes merges ${current.mode === 'external' ? 'on GitHub' : 'through the platform'}, not ${bound.mode === 'external' ? 'on GitHub' : 'through the platform'} as when this request was raised. Raise a new request.`,
  };
}
