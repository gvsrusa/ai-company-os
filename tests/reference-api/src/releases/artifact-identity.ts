import type { Transaction } from 'kysely';
import type { z } from 'zod';
import type { ArtifactChoice, BuildIdentity } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import type { DB as Schema } from '@aicos/database';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;

/** Most choices listed in an `artifact_ambiguous` problem. */
const CHOICES = 20;

/**
 * Exact build artifacts (ADR-0087). Two builds of one revision can record the same digest (a
 * reproducible build run twice, or from another repository of the application) or different
 * digests (a non-reproducible one). A deployment names one recorded artifact; nothing here
 * picks "the newest" of several.
 */
const identityQuery = (trx: Trx) =>
  trx
    .selectFrom('artifacts_built as a')
    .innerJoin('builds as b', 'b.id', 'a.build_id')
    .select([
      'a.id as artifact_id',
      'a.digest',
      'b.id as build_id',
      'b.application_id',
      'b.repository_id',
      'b.revision',
      'b.status',
      'b.source',
      'b.name',
      'b.external_id',
      'b.run_attempt',
      'b.finished_at',
    ]);
type IdentityRow = Awaited<ReturnType<ReturnType<typeof identityQuery>['execute']>>[number];

const toIdentity = (r: IdentityRow): In<typeof BuildIdentity> => ({
  buildId: r.build_id,
  artifactId: r.artifact_id,
  repositoryId: r.repository_id,
  source: r.source,
  name: r.name,
  externalId: r.external_id,
  runAttempt: r.run_attempt,
  finishedAt: r.finished_at ? r.finished_at.toISOString() : null,
});
const toChoice = (r: IdentityRow): In<typeof ArtifactChoice> => ({
  ...toIdentity(r),
  revision: r.revision,
  artifactDigest: r.digest,
});

/** The build identity of each artifact (visible under RLS), by artifact id. */
export async function buildIdentities(
  trx: Trx,
  artifactIds: string[],
): Promise<Map<string, In<typeof BuildIdentity>>> {
  const ids = [...new Set(artifactIds)];
  if (!ids.length) return new Map();
  const rows = await identityQuery(trx).where('a.id', 'in', ids).execute();
  return new Map(rows.map((r) => [r.artifact_id, toIdentity(r)]));
}

/** The identity of one deployment's artifact; the composite FKs guarantee it exists. */
export async function buildIdentity(trx: Trx, artifactId: string) {
  const r = (await buildIdentities(trx, [artifactId])).get(artifactId);
  if (!r) throw new Error(`artifact ${artifactId} is not visible`);
  return r;
}

const invalid = (path: string, message: string) =>
  new DomainError('validation_failed', message, { errors: [{ path, message }] });

export interface ArtifactPick {
  artifactId?: string | undefined;
  revision?: string | undefined;
  artifactDigest?: string | undefined;
}

/**
 * The exact artifact a forward deployment deploys (ADR-0087): named by `artifactId` (an output
 * of a succeeded build of this application; revision and digest, if sent, must match it), or —
 * for clients that send only revision and digest — the one succeeded build artifact of the
 * application that matches. None: 409 `conflict`; several: 409 `artifact_ambiguous` with the
 * choices. Another tenant's artifact is not visible and is refused like any foreign one.
 */
export async function resolveArtifact(trx: Trx, applicationId: string, pick: ArtifactPick) {
  if (pick.artifactId) {
    const r = await identityQuery(trx).where('a.id', '=', pick.artifactId).executeTakeFirst();
    if (!r || r.application_id !== applicationId)
      throw invalid('artifactId', 'artifactId is not a built artifact of this application.');
    if (r.status !== 'succeeded')
      throw new DomainError(
        'conflict',
        `The build that recorded this artifact is ${r.status}; only a succeeded build's artifact is deployed.`,
      );
    if (pick.revision !== undefined && pick.revision !== r.revision)
      throw invalid(
        'revision',
        `The artifact was built from ${r.revision.slice(0, 12)}; the revision sent does not match it.`,
      );
    if (pick.artifactDigest !== undefined && pick.artifactDigest !== r.digest)
      throw invalid(
        'artifactDigest',
        `The artifact's digest is ${r.digest.slice(0, 19)}; the digest sent does not match it.`,
      );
    return r;
  }
  const revision = pick.revision as string;
  const digest = pick.artifactDigest as string;
  const rows = await identityQuery(trx)
    .where('b.application_id', '=', applicationId)
    .where('b.revision', '=', revision)
    .where('b.status', '=', 'succeeded')
    .where('a.digest', '=', digest)
    .orderBy('b.finished_at', 'desc')
    .orderBy('a.id')
    .limit(CHOICES + 1)
    .execute();
  const [only, second] = rows;
  if (!only)
    throw new DomainError(
      'conflict',
      `No succeeded build of this application at ${revision.slice(0, 12)} produced the artifact ${digest.slice(0, 19)}. Record the build first.`,
    );
  if (second)
    throw new DomainError(
      'artifact_ambiguous',
      `${rows.length > CHOICES ? `More than ${CHOICES}` : rows.length} succeeded builds of this application at ${revision.slice(0, 12)} recorded the artifact ${digest.slice(0, 19)}. Choose the exact one: send its artifactId.`,
      { choices: rows.slice(0, CHOICES).map(toChoice) },
    );
  return only;
}
