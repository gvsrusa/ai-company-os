import type { Transaction } from 'kysely';
import type { z } from 'zod';
import type { RunReadinessReason } from '@aicos/contracts';
import { WORKSPACE_TOOLS } from '@aicos/agent-runtime';
import type { DB as Schema } from '@aicos/database';

type Trx = Transaction<Schema>;
type Reason = z.infer<typeof RunReadinessReason>;
export type CodingRepositoryCode =
  | 'repository_local_only'
  | 'repository_unverified'
  | 'repository_connection_inactive'
  | 'repository_credential_missing';
/** ADR-0165: blockers that belong to the task's repository, whichever coding employee runs it. */
export const CODING_REPOSITORY_CODES: readonly CodingRepositoryCode[] = [
  'repository_local_only',
  'repository_unverified',
  'repository_connection_inactive',
  'repository_credential_missing',
];

/** Whether a run with these tools works in a copy of the task's repository (as the worker decides). */
export const needsWorkingCopy = (repositoryId: string | null, tools: readonly string[]) =>
  repositoryId !== null && tools.some((t) => WORKSPACE_TOOLS.includes(t));

/**
 * ADR-0165: can a coding run prepare a working copy of this repository? The worker's own check
 * (`codingTarget`) as a readiness reason, read from the records only: the repository must be a
 * GitHub repository, verified, read through an active GitHub connection that names a credential.
 * Catalog verification of a local git repository answers "can we inspect it?", not this. No
 * provider is called. Returns the first problem, or null when a coding run can prepare it.
 */
export async function codingRepositoryReason(
  trx: Trx,
  repositoryId: string,
): Promise<(Reason & { code: CodingRepositoryCode; blocking: true }) | null> {
  const r = await trx
    .selectFrom('repositories as r')
    .innerJoin('applications as a', 'a.id', 'r.application_id')
    .leftJoin('connections as c', 'c.id', 'r.connection_id')
    .select([
      'r.id',
      'r.provider',
      'r.owner_name',
      'r.repo_name',
      'r.verification_status',
      'r.application_id',
      'a.owning_project_id',
      'c.id as connection_id',
      'c.provider as connection_provider',
      'c.display_name',
      'c.status as connection_status',
      'c.credential_ref',
    ])
    .where('r.id', '=', repositoryId)
    .executeTakeFirst();
  // A repository the task names is always visible in the task's tenant (composite FK).
  if (!r) return null;
  const name = `${r.owner_name}/${r.repo_name}`;
  const repository = {
    id: r.id,
    name,
    provider: r.provider,
    applicationId: r.application_id,
    projectId: r.owning_project_id,
  };
  const reason = (code: CodingRepositoryCode, message: string) => ({
    code,
    blocking: true as const,
    message,
    repository,
  });
  if (r.provider !== 'github')
    return reason(
      'repository_local_only',
      `${name} is a local git repository. Its catalog verification lets the company inspect it, but a coding run can only prepare a working copy from GitHub today, so this run could not change it. Choose a GitHub repository for this task, or register one on the project's application.`,
    );
  if (r.verification_status !== 'verified')
    return reason(
      'repository_unverified',
      `${name} ${
        r.verification_status === 'unverified'
          ? 'has never been verified'
          : `is ${r.verification_status.replace(/_/g, ' ')} at GitHub`
      }; a coding run needs it verified through an active GitHub connection.`,
    );
  if (!r.connection_id || r.connection_provider !== 'github' || r.connection_status !== 'active')
    return reason(
      'repository_connection_inactive',
      !r.connection_id
        ? `${name} has no GitHub connection; verify it through an active one before a coding run.`
        : r.connection_provider !== 'github'
          ? `${name} is linked to ${r.display_name ?? 'a connection'}, which is not a GitHub connection; verify it through an active GitHub connection.`
          : `${name} is read through ${r.display_name ?? 'its connection'}, which is ${r.connection_status}; reconnect GitHub or verify the repository through an active connection.`,
    );
  if (!r.credential_ref)
    return reason(
      'repository_credential_missing',
      `${r.display_name ?? 'The connection'} of ${name} names no credential; reconnect GitHub so a coding run can read the repository.`,
    );
  return null;
}
