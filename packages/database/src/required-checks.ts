import { createHash } from 'node:crypto';
import type { Transaction } from 'kysely';
import { canonicalJson } from '@aicos/domain';
import type { DB, RequiredCheckRow } from './schema.js';

/**
 * Required named CI checks before merge (ADR-0079), shared by the merge-target builder (API and
 * worker), approval decisions and the executor (which judges a fresh provider read). Everything
 * here is either pure or reads in the caller's transaction under its row policies.
 */
type Trx = Transaction<DB>;

/** At most this many checks may be required of one repository. */
export const MAX_REQUIRED_CHECKS = 25;

/** A check run as stored on a pull request or returned by the provider (ADR-0071 + app). */
export interface ObservedCheckRun {
  id?: string | null;
  name: string;
  status: string;
  conclusion: string | null;
  url?: string | null;
  app?: { id: string; slug: string | null } | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

/** One read of a commit's check runs: the commit, its coverage and the runs. */
export interface CheckRead {
  headSha: string | null;
  completeness: 'complete' | 'truncated' | 'unavailable' | null;
  runs: ObservedCheckRun[];
}

export type RequiredCheckResult =
  'passed' | 'missing' | 'pending' | 'not_passed' | 'ambiguous' | 'not_read';

export interface RequiredCheckOutcome {
  requirement: RequiredCheckRow;
  result: RequiredCheckResult;
  /** The newest matching run, when one decides the result. */
  run: ObservedCheckRun | null;
}

/** The policy a target is bound to (contracts: RequiredChecksBinding). */
export interface RequiredChecksBinding {
  policyVersion: number;
  policyDigest: string;
  runs: { name: string; appId: string | null; checkRunId: string }[];
}

export interface RequiredCheckPolicy {
  version: number;
  checks: RequiredCheckRow[];
}

const key = (c: { name: string; appId: string | null }) => `${c.appId ?? ''}|${c.name}`;

/** Digest of what a policy requires (order-insensitive; slugs are display only). */
export function requiredChecksDigest(checks: { name: string; appId: string | null }[]) {
  const sorted = checks
    .map((c) => ({ name: c.name, appId: c.appId }))
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return `sha256:${createHash('sha256').update(canonicalJson(sorted)).digest('hex')}`;
}

/** The repository's required checks (null: none stored). */
export async function requiredCheckPolicy(
  trx: Trx,
  repositoryId: string,
): Promise<RequiredCheckPolicy | null> {
  const row = await trx
    .selectFrom('repository_check_policies')
    .select(['version', 'required_checks'])
    .where('repository_id', '=', repositoryId)
    .executeTakeFirst();
  return row ? { version: row.version, checks: row.required_checks } : null;
}

/** The last stored check read of a tracked pull request. */
export async function storedCheckRead(trx: Trx, pullRequestId: string): Promise<CheckRead | null> {
  const row = await trx
    .selectFrom('pull_requests')
    .select(['checks', 'checks_head_sha', 'checks_completeness'])
    .where('id', '=', pullRequestId)
    .executeTakeFirst();
  return row
    ? { headSha: row.checks_head_sha, completeness: row.checks_completeness, runs: row.checks }
    : null;
}

const numericId = (id: string | null | undefined) =>
  id && /^[0-9]{1,30}$/.test(id) ? BigInt(id) : -1n;

/** Newer first: by start (or completion) time, then by GitHub's increasing run id. */
function newerFirst(a: ObservedCheckRun, b: ObservedCheckRun) {
  const ta = Date.parse(a.startedAt ?? a.completedAt ?? '') || 0;
  const tb = Date.parse(b.startedAt ?? b.completedAt ?? '') || 0;
  if (ta !== tb) return tb - ta;
  const ia = numericId(a.id);
  const ib = numericId(b.id);
  return ia === ib ? 0 : ia < ib ? 1 : -1;
}

/**
 * One requirement against the runs of a read. Only runs with a provider id count (a run cannot
 * be bound without one). With an app pinned, only that app's runs match; without one, runs of
 * several apps under the name are ambiguous. The newest matching run decides: a newer pending or
 * failed rerun outranks an older success.
 */
export function evaluateRequirement(
  requirement: RequiredCheckRow,
  runs: ObservedCheckRun[],
): RequiredCheckOutcome {
  const matching = runs.filter(
    (r) =>
      !!r.id &&
      r.name === requirement.name &&
      (requirement.appId === null || r.app?.id === requirement.appId),
  );
  if (!matching.length) return { requirement, result: 'missing', run: null };
  if (requirement.appId === null && new Set(matching.map((r) => r.app?.id ?? '')).size > 1)
    return { requirement, result: 'ambiguous', run: null };
  const [run] = [...matching].sort(newerFirst);
  if (!run) return { requirement, result: 'missing', run: null };
  const result: RequiredCheckResult =
    run.status !== 'completed' ? 'pending' : run.conclusion === 'success' ? 'passed' : 'not_passed';
  return { requirement, result, run };
}

/**
 * Every requirement against a read of `headSha`. A read of another commit, or a partial read,
 * cannot establish success: each requirement is then `not_read` (with the runs that were seen
 * still reported, so a reviewer sees an observed failure).
 */
export function evaluateRequiredChecks(
  checks: RequiredCheckRow[],
  read: CheckRead | null,
  headSha: string,
): { met: boolean; readable: boolean; outcomes: RequiredCheckOutcome[] } {
  const readable = !!read && read.headSha === headSha && read.completeness === 'complete';
  const outcomes = checks.map((c) => {
    if (!read || read.headSha !== headSha)
      return { requirement: c, result: 'not_read' as const, run: null };
    const o = evaluateRequirement(c, read.runs);
    // A partial read may show a failure, never a success.
    return readable || o.result === 'not_passed' || o.result === 'pending'
      ? o
      : { ...o, result: 'not_read' as const };
  });
  return { met: readable && outcomes.every((o) => o.result === 'passed'), readable, outcomes };
}

const RESULT_TEXT: Record<RequiredCheckResult, string> = {
  passed: 'passed',
  missing: 'did not run',
  pending: 'has not completed',
  not_passed: 'did not pass',
  ambiguous: 'is reported by more than one app (pin the app in the policy)',
  not_read: 'was not read',
};

const label = (o: RequiredCheckOutcome) =>
  `"${o.requirement.name}"${o.requirement.appSlug ? ` (${o.requirement.appSlug})` : ''}`;

/** A sentence naming each requirement that is not met, and why. */
export function describeUnmet(
  outcomes: RequiredCheckOutcome[],
  read: CheckRead | null,
  headSha: string,
) {
  if (!read || read.headSha !== headSha)
    return `The checks of ${headSha.slice(0, 12)} have not been read. Refresh the pull request.`;
  if (read.completeness !== 'complete')
    return `The last read of the checks at ${headSha.slice(0, 12)} was partial (${read.completeness}); success cannot be established. Refresh the pull request.`;
  return outcomes
    .filter((o) => o.result !== 'passed')
    .map((o) => {
      const c = o.run?.conclusion ? ` (${o.run.conclusion})` : '';
      return `${label(o)} ${RESULT_TEXT[o.result]}${o.result === 'not_passed' ? c : ''}`;
    })
    .join('; ');
}

/** The binding of a met evaluation. */
export function bindRequiredChecks(
  policy: RequiredCheckPolicy,
  outcomes: RequiredCheckOutcome[],
): RequiredChecksBinding {
  return {
    policyVersion: policy.version,
    policyDigest: requiredChecksDigest(policy.checks),
    runs: outcomes.map((o) => {
      // Only a met evaluation is bound, and a passed outcome always carries its run.
      if (o.run?.id == null) throw new Error(`required check ${o.requirement.name} has no run`);
      return { name: o.requirement.name, appId: o.requirement.appId, checkRunId: o.run.id };
    }),
  };
}

export type RequiredChecksVerdict =
  | { ok: true }
  | {
      ok: false;
      code: 'required_checks_unmet' | 'required_checks_stale';
      error: string;
      /** True when the request can never pass (a new request is needed). */
      final: boolean;
      reasons: ('policy_changed' | 'head_changed' | 'run_changed' | 'not_bound')[];
    };

/**
 * Re-checks a merge target's required checks against `read` (the stored read at a decision, a
 * fresh provider read at execution). The current policy must be the bound one (an edit after
 * approval is final); the read must be a complete read of the approved head; and each bound
 * run must still be the newest matching run, completed with success. A partial or missing read
 * is not final (read again, then decide or execute again); a newer run or a changed head is.
 */
export async function verifyRequiredChecks(
  trx: Trx,
  target: {
    repositoryId: string;
    headSha: string;
    requiredChecks?: RequiredChecksBinding | undefined;
  },
  read: CheckRead | null,
): Promise<RequiredChecksVerdict> {
  const policy = await requiredCheckPolicy(trx, target.repositoryId);
  const b = target.requiredChecks;
  const requires = !!policy && policy.checks.length > 0;
  if (!b) {
    if (!requires) return { ok: true };
    return {
      ok: false,
      code: 'required_checks_stale',
      error:
        'This repository now requires named CI checks, and this request was raised without them. Raise a new request.',
      final: true,
      reasons: ['not_bound'],
    };
  }
  if (
    !policy ||
    policy.version !== b.policyVersion ||
    requiredChecksDigest(policy.checks) !== b.policyDigest
  )
    return {
      ok: false,
      code: 'required_checks_stale',
      error:
        'The required CI checks of this repository changed after this request was raised. Raise a new request.',
      final: true,
      reasons: ['policy_changed'],
    };
  if (read && read.headSha !== null && read.headSha !== target.headSha)
    return {
      ok: false,
      code: 'required_checks_stale',
      error: `The checks were last read at ${read.headSha.slice(0, 12)}, not the approved head ${target.headSha.slice(0, 12)}. Raise a new request for the new head.`,
      final: true,
      reasons: ['head_changed'],
    };
  const ev = evaluateRequiredChecks(policy.checks, read, target.headSha);
  const bound = new Map(b.runs.map((r) => [key(r), r.checkRunId]));
  const changed = ev.outcomes.filter(
    (o) => o.run?.id && bound.has(key(o.requirement)) && o.run.id !== bound.get(key(o.requirement)),
  );
  if (changed.length)
    return {
      ok: false,
      code: 'required_checks_stale',
      error: `A newer run of ${changed.map(label).join(', ')} exists than the one this request is bound to (${describeUnmet(changed, read, target.headSha) || 'it passed again'}). Raise a new request.`,
      final: true,
      reasons: ['run_changed'],
    };
  if (!ev.readable)
    return {
      ok: false,
      code: 'required_checks_unmet',
      error: describeUnmet(ev.outcomes, read, target.headSha),
      final: false,
      reasons: [],
    };
  if (!ev.met)
    // A complete read of the approved head without the bound runs: they vanished or were never
    // the qualifying ones. The request cannot pass.
    return {
      ok: false,
      code: 'required_checks_stale',
      error: `${describeUnmet(ev.outcomes, read, target.headSha)}. Raise a new request.`,
      final: true,
      reasons: ['run_changed'],
    };
  return { ok: true };
}
