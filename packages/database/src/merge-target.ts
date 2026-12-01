import { createHash } from 'node:crypto';
import type { Selectable, Transaction } from 'kysely';
import { canonicalJson } from '@aicos/domain';
import type { DB, PullRequestImpactChecksTable } from './schema.js';
import {
  bindRequiredChecks,
  describeUnmet,
  evaluateRequiredChecks,
  requiredCheckPolicy,
  storedCheckRead,
  type RequiredChecksBinding,
} from './required-checks.js';
import { bindMergeMode, mergeModeOf, type MergeModeBinding } from './merge-mode.js';

export * from './required-checks.js';
export * from './merge-mode.js';

/**
 * The one builder of a `pull_request.merge` approval target (ADR-0075), shared by the API (a
 * person's request) and the worker (an agent's run-bound request), and the contract-evidence
 * state it binds (ADR-0063, ADR-0066). Everything is read in the caller's transaction, under the
 * caller's row policies: the API as a member, the worker as its run (migration 0061).
 */
type Trx = Transaction<DB>;
type CheckRow = Selectable<PullRequestImpactChecksTable>;

/** Interfaces one check reads; an application with more is refused rather than half-checked. */
export const MAX_INTERFACES = 25;

export type ImpactStaleReason =
  | 'head_changed'
  | 'baseline_changed'
  | 'interfaces_changed'
  | 'consumers_changed'
  | 'versions_changed'
  | 'versions_not_checked';

/**
 * What a check depends on: the head, the interfaces with a source in the repository, each one's
 * latest published version and digest, its registered direct consumers, and (ADR-0066) every
 * version that matters (latest + pinned) with its digest and, as recorded, the per-version
 * result. Sorted, so equal states have equal digests. `versions` is null for a check recorded
 * before per-version results; such a check is stale.
 */
export interface ImpactSnapshot {
  headSha: string;
  interfaces: {
    interfaceId: string;
    sourcePath: string | null;
    baselineVersionId: string | null;
    baselineDigest: string | null;
    consumers: string[];
    versions:
      | { versionId: string; digest: string; compatibility?: string; reason?: string | null }[]
      | null;
  }[];
}

const versionKey = (v: { versionId: string; digest: string }) => `${v.versionId}|${v.digest}`;

const consumerKey = (c: {
  consumerApplicationId: string;
  environment: string;
  semanticVersion: string;
}) => `${c.consumerApplicationId}|${c.environment}|${c.semanticVersion}`;

/** A binding names the immutable check. Compare its saved source path with the current
 * registration separately to keep the evidence digest used by outstanding approvals. */
export const snapshotDigest = (s: ImpactSnapshot) => {
  const interfaces = s.interfaces.map(
    ({ interfaceId, baselineVersionId, baselineDigest, consumers, versions }) => ({
      interfaceId,
      baselineVersionId,
      baselineDigest,
      consumers,
      versions,
    }),
  );
  return `sha256:${createHash('sha256')
    .update(canonicalJson({ headSha: s.headSha, interfaces }))
    .digest('hex')}`;
};

const sortSnapshot = (s: ImpactSnapshot): ImpactSnapshot => ({
  headSha: s.headSha,
  interfaces: [...s.interfaces]
    .map((i) => ({
      ...i,
      consumers: [...i.consumers].sort(),
      versions: i.versions
        ? [...i.versions].sort((a, b) => (versionKey(a) < versionKey(b) ? -1 : 1))
        : null,
    }))
    .sort((a, b) => (a.interfaceId < b.interfaceId ? -1 : a.interfaceId > b.interfaceId ? 1 : 0)),
});

/** Interfaces of the application with a source in this repository (registration order). */
export function eligibleInterfaces(trx: Trx, applicationId: string, repositoryId: string) {
  return trx
    .selectFrom('interfaces')
    .select(['id', 'name', 'source_path'])
    .where('application_id', '=', applicationId)
    .where('source_repository_id', '=', repositoryId)
    .where('source_path', 'is not', null)
    .orderBy('created_at')
    .orderBy('id')
    .limit(MAX_INTERFACES + 1)
    .execute();
}

/**
 * Known consumers of an interface: active dependency edges on ANY of its versions (consumers may
 * migrate at different paces), excluding unconfirmed inferred candidates. Shared by change
 * proposals, simulations, pull request impact checks and merge targets so they agree on who is
 * a consumer.
 */
export function knownConsumerEdges(trx: Trx, interfaceId: string) {
  return trx
    .selectFrom('dependency_edges as e')
    .innerJoin('interface_versions as v', 'v.id', 'e.interface_version_id')
    .innerJoin('applications as a', 'a.id', 'e.consumer_application_id')
    .select([
      'e.id',
      'e.consumer_application_id',
      'e.interface_version_id',
      'a.name',
      'a.owning_project_id',
      'v.semantic_version',
      'e.environment',
      'e.provenance',
    ])
    .where('v.interface_id', '=', interfaceId)
    .where('e.retired_at', 'is', null)
    .where('e.provenance', '!=', 'inferred_candidate')
    .orderBy('e.environment')
    .orderBy('a.name')
    .orderBy('e.id')
    .execute();
}

/** The versions that matter for a candidate: the latest and every version a consumer pins. */
export const versionIdsThatMatter = (
  latestId: string | null,
  edges: { interface_version_id: string }[],
) => [...new Set([...(latestId ? [latestId] : []), ...edges.map((e) => e.interface_version_id)])];

const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string') throw new Error(`impact check: ${what} is not a string`);
  return v;
};
const strOrNull = (v: unknown, what: string): string | null => (v === null ? null : str(v, what));

/** What a check recorded (its stored results, read strictly enough to digest). */
export function recordedSnapshot(row: CheckRow): ImpactSnapshot {
  const results = row.results as Record<string, unknown>[];
  const versions =
    row.version_results == null
      ? null
      : (row.version_results as Record<string, unknown>[]).map((v) => ({
          interfaceId: str(v.interfaceId, 'interfaceId'),
          versionId: str(v.versionId, 'versionId'),
          digest: str(v.digest, 'digest'),
          compatibility: str(v.compatibility, 'compatibility'),
          reason: v.reason === undefined ? undefined : strOrNull(v.reason, 'reason'),
        }));
  return sortSnapshot({
    headSha: row.head_sha,
    interfaces: results.map((r) => {
      const interfaceId = str(r.interfaceId, 'interfaceId');
      return {
        interfaceId,
        sourcePath: typeof r.sourcePath === 'string' ? r.sourcePath : null,
        baselineVersionId: strOrNull(r.baselineVersionId, 'baselineVersionId'),
        baselineDigest: strOrNull(r.baselineDigest, 'baselineDigest'),
        consumers: (r.consumers as Record<string, unknown>[]).map((c) =>
          consumerKey({
            consumerApplicationId: str(c.consumerApplicationId, 'consumerApplicationId'),
            environment: str(c.environment, 'environment'),
            semanticVersion: str(c.semanticVersion, 'semanticVersion'),
          }),
        ),
        versions: versions
          ? versions
              .filter((v) => v.interfaceId === interfaceId)
              .map((v) => ({
                versionId: v.versionId,
                digest: v.digest,
                compatibility: v.compatibility,
                // Matches the API's strict parse: an absent reason stays absent.
                ...(v.reason === undefined ? {} : { reason: v.reason }),
              }))
          : null,
      };
    }),
  });
}

/** The same state as it is now, read in the caller's transaction. */
export async function liveSnapshot(
  trx: Trx,
  pr: { head_sha: string; repository_id: string },
  applicationId: string,
): Promise<ImpactSnapshot> {
  const ifaces = await eligibleInterfaces(trx, applicationId, pr.repository_id);
  const ids = ifaces.map((i) => i.id);
  const versions = ids.length
    ? await trx
        .selectFrom('interface_versions')
        .select(['id', 'interface_id', 'contract_digest'])
        .distinctOn('interface_id')
        .where('interface_id', 'in', ids)
        .orderBy('interface_id')
        .orderBy('published_at', 'desc')
        .orderBy('id', 'desc')
        .execute()
    : [];
  const latest = new Map(versions.map((v) => [v.interface_id, v]));
  const interfaces: ImpactSnapshot['interfaces'] = [];
  for (const { id, source_path } of ifaces) {
    const edges = await knownConsumerEdges(trx, id);
    const v = latest.get(id);
    const matter = versionIdsThatMatter(v?.id ?? null, edges);
    const digests = matter.length
      ? await trx
          .selectFrom('interface_versions')
          .select(['id', 'contract_digest'])
          .where('id', 'in', matter)
          .execute()
      : [];
    interfaces.push({
      interfaceId: id,
      sourcePath: source_path,
      baselineVersionId: v?.id ?? null,
      baselineDigest: v?.contract_digest ?? null,
      versions: digests.map((m) => ({ versionId: m.id, digest: m.contract_digest })),
      consumers: edges.map((e) =>
        consumerKey({
          consumerApplicationId: e.consumer_application_id,
          environment: e.environment,
          semanticVersion: e.semantic_version,
        }),
      ),
    });
  }
  return sortSnapshot({ headSha: pr.head_sha, interfaces });
}

/** Why the recorded state `then` no longer describes `now`. Empty when it still holds. */
export function snapshotStaleReasons(
  then: ImpactSnapshot,
  now: ImpactSnapshot,
): ImpactStaleReason[] {
  const out: ImpactStaleReason[] = [];
  if (then.headSha !== now.headSha) out.push('head_changed');
  const a = then.interfaces;
  const b = now.interfaces;
  if (
    a.length !== b.length ||
    a.some((i, k) => i.interfaceId !== b[k]?.interfaceId || i.sourcePath !== b[k]?.sourcePath)
  )
    out.push('interfaces_changed');
  const byId = new Map(now.interfaces.map((i) => [i.interfaceId, i]));
  let baseline = false;
  let consumers = false;
  let versions = false;
  let unchecked = false;
  for (const i of then.interfaces) {
    if (!i.versions) unchecked = true;
    const n = byId.get(i.interfaceId);
    if (!n) continue;
    if (n.baselineVersionId !== i.baselineVersionId || n.baselineDigest !== i.baselineDigest)
      baseline = true;
    if (n.consumers.join('\n') !== i.consumers.join('\n')) consumers = true;
    // Pinned versions (a change of the latest alone is baseline_changed; a version compared as
    // the latest and now pinned was compared either way).
    if (i.versions && n.versions) {
      const skip = new Set([i.baselineVersionId, n.baselineVersionId]);
      const keys = (vs: { versionId: string; digest: string }[]) =>
        vs
          .filter((v) => !skip.has(v.versionId))
          .map(versionKey)
          .join('\n');
      if (keys(i.versions) !== keys(n.versions)) versions = true;
    }
  }
  if (baseline) out.push('baseline_changed');
  if (consumers) out.push('consumers_changed');
  if (versions) out.push('versions_changed');
  if (unchecked) out.push('versions_not_checked');
  return out;
}

/** Whether the repository requires contract evidence for merge (no policy row: off). */
export async function requiresContractEvidence(trx: Trx, repositoryId: string) {
  const row = await trx
    .selectFrom('repository_merge_policies')
    .select('require_contract_evidence')
    .where('repository_id', '=', repositoryId)
    .executeTakeFirst();
  return row?.require_contract_evidence ?? false;
}

/** The latest impact check of a pull request. */
export function latestImpactCheck(trx: Trx, pullRequestId: string) {
  return trx
    .selectFrom('pull_request_impact_checks')
    .selectAll()
    .where('pull_request_id', '=', pullRequestId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

const said = (r: string[]) => r.join(', ').replaceAll('_', ' ');

/** Why no usable merge target exists; `code` is a stable problem code (domain errors). */
export interface MergeTargetRefusal {
  ok: false;
  code:
    'conflict' | 'contract_evidence_required' | 'contract_evidence_stale' | 'required_checks_unmet';
  detail: string;
}

/** The exact, stored target of `pull_request.merge` (contracts: PullRequestMergeTarget). */
export interface MergeTarget {
  pullRequestId: string;
  repositoryId: string;
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  baseBranch: string;
  contractEvidence?: { checkId: string; evidenceDigest: string };
  requiredChecks?: RequiredChecksBinding;
  /** ADR-0082: the repository's stored merge mode and its version (absent: direct, v0). */
  mergeMode?: MergeModeBinding;
}

/** The tracked pull request a target is built from (with its repository's coordinates). */
export interface MergeTargetSource {
  id: string;
  repository_id: string;
  number: number;
  head_sha: string;
  base_branch: string;
  state: string;
  owner_name: string;
  repo_name: string;
}

/**
 * The merge target for one tracked pull request, or why none can be approved. When the
 * repository requires contract evidence, the latest impact check must exist and still describe
 * the pull request; the target binds it. A non-clean check may be bound (an exception can be
 * recorded before the decision). When the repository requires named CI checks (ADR-0079), the
 * last stored read must be a complete read of the head in which each passed; the target binds
 * the policy and the qualifying runs. Decisions and execution re-check everything.
 */
export async function buildMergeTarget(
  trx: Trx,
  pr: MergeTargetSource,
): Promise<{ ok: true; target: MergeTarget } | MergeTargetRefusal> {
  if (pr.state !== 'open')
    return {
      ok: false,
      code: 'conflict',
      detail: `Only an open pull request can be merged (#${pr.number} is ${pr.state}).`,
    };
  let contractEvidence: MergeTarget['contractEvidence'];
  if (await requiresContractEvidence(trx, pr.repository_id)) {
    const row = await latestImpactCheck(trx, pr.id);
    if (!row)
      return {
        ok: false,
        code: 'contract_evidence_required',
        detail:
          'This repository requires contract evidence for merge. Run an impact check of the pull request first.',
      };
    const then = recordedSnapshot(row);
    const stale = snapshotStaleReasons(then, await liveSnapshot(trx, pr, row.application_id));
    if (stale.length)
      return {
        ok: false,
        code: 'contract_evidence_stale',
        detail: `The latest impact check no longer describes the pull request (${said(stale)}). Run the check again.`,
      };
    contractEvidence = { checkId: row.id, evidenceDigest: snapshotDigest(then) };
  }
  // ADR-0079: required named CI checks, independent of contract evidence. The stored read must
  // be a complete read of this head, and each required producer/name must have passed.
  let requiredChecks: RequiredChecksBinding | undefined;
  const policy = await requiredCheckPolicy(trx, pr.repository_id);
  if (policy && policy.checks.length) {
    const read = await storedCheckRead(trx, pr.id);
    const ev = evaluateRequiredChecks(policy.checks, read, pr.head_sha);
    if (!ev.met)
      return {
        ok: false,
        code: 'required_checks_unmet',
        detail: `This repository requires named CI checks before merge: ${describeUnmet(ev.outcomes, read, pr.head_sha)}.`,
      };
    requiredChecks = bindRequiredChecks(policy, ev.outcomes);
  }
  // ADR-0082: who completes the merge is part of what is approved.
  const mergeMode = bindMergeMode(await mergeModeOf(trx, pr.repository_id));
  return {
    ok: true,
    target: {
      pullRequestId: pr.id,
      repositoryId: pr.repository_id,
      owner: pr.owner_name,
      repo: pr.repo_name,
      number: pr.number,
      headSha: pr.head_sha,
      baseBranch: pr.base_branch,
      ...(contractEvidence ? { contractEvidence } : {}),
      ...(requiredChecks ? { requiredChecks } : {}),
      ...(mergeMode ? { mergeMode } : {}),
    },
  };
}
