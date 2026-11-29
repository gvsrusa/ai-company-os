import { createHash } from 'node:crypto';
import type { Selectable, Transaction } from 'kysely';
import type { AcceptanceReceipt, CitedEvidence, RequirementTrace } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import type {
  DB,
  PullRequestsTable,
  TaskAcceptanceReceiptsTable,
  TasksTable,
} from '@aicos/database';
import type { z } from 'zod';

type Trx = Transaction<DB>;
type In<T extends z.ZodType> = z.input<T>;
type Receipt = Selectable<TaskAcceptanceReceiptsTable>;
type TraceAcceptance = NonNullable<In<typeof RequirementTrace>['tasks'][number]['acceptance']>;

const iso = (d: Date) => d.toISOString();

type PrRow = Pick<
  Selectable<PullRequestsTable>,
  | 'id'
  | 'number'
  | 'url'
  | 'run_id'
  | 'head_sha'
  | 'checks_status'
  | 'checks_head_sha'
  | 'checks_completeness'
  | 'checks_total'
  | 'checks'
>;
const PR_COLUMNS = [
  'id',
  'number',
  'url',
  'run_id',
  'head_sha',
  'checks_status',
  'checks_head_sha',
  'checks_completeness',
  'checks_total',
  'checks',
] as const;

/**
 * ADR-0080: the identity of what a pull request showed a reviewer — its head and its last CI read
 * (status, coverage and the check runs, in a stable order). The time of the read is left out: a
 * refresh that observes the same thing is the same observation.
 */
export function checksObservationSha256(
  p: Pick<
    PrRow,
    | 'head_sha'
    | 'checks_status'
    | 'checks_head_sha'
    | 'checks_completeness'
    | 'checks_total'
    | 'checks'
  >,
): string {
  const checks = p.checks
    .map((c) => [c.id ?? null, c.name, c.status, c.conclusion, c.url] as const)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const canonical = JSON.stringify([
    'aicos.pr-observation.v1',
    p.head_sha,
    p.checks_status,
    p.checks_head_sha,
    p.checks_completeness,
    p.checks_total,
    checks,
  ]);
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export interface PullRequestSelection {
  pullRequestId: string;
  headSha: string;
  checksObservationSha256: string;
}

/**
 * ADR-0080: the pull request a reviewer named must be one of the task's (and of the reviewed
 * run, when one is named), and still show the head and CI read they saw. The row is locked
 * (FOR SHARE) until the acceptance commits, so a concurrent refresh lands after the receipt or is
 * seen here. Another task's or tenant's pull request is 404 on the field, as if it did not exist.
 */
export async function lockReviewedPullRequest(
  trx: Trx,
  taskId: string,
  reviewedRunId: string | null,
  sel: PullRequestSelection,
): Promise<PrRow> {
  const pr = await trx
    .selectFrom('pull_requests')
    .select([...PR_COLUMNS])
    .where('id', '=', sel.pullRequestId)
    .where('task_id', '=', taskId)
    .forShare()
    .executeTakeFirst();
  if (!pr)
    throw new DomainError('not_found', "The reviewed pull request is not one of this task's.", {
      errors: [
        { path: 'reviewedPullRequest.pullRequestId', message: 'Not a pull request of this task.' },
      ],
    });
  if (reviewedRunId && pr.run_id !== reviewedRunId)
    throw new DomainError(
      'validation_failed',
      `Pull request #${pr.number} was not opened by the run you reviewed. Select that run's pull request, or no specific run.`,
      {
        errors: [
          {
            path: 'reviewedPullRequest.pullRequestId',
            message: 'Not a pull request of the reviewed run.',
          },
        ],
      },
    );
  const current = checksObservationSha256(pr);
  const moved = pr.head_sha !== sel.headSha;
  if (moved || current !== sel.checksObservationSha256) {
    const changed = moved
      ? `moved from ${sel.headSha.slice(0, 12)} to ${pr.head_sha.slice(0, 12)} (checks now ${pr.checks_status})`
      : `has a different CI read at ${pr.head_sha.slice(0, 12)} (now ${pr.checks_status}${pr.checks_completeness && pr.checks_completeness !== 'complete' ? `, ${pr.checks_completeness}` : ''})`;
    throw new DomainError(
      'review_observation_stale',
      `Pull request #${pr.number} ${changed} since you reviewed it. Review it as it is now before accepting.`,
      {
        errors: [
          {
            path: moved
              ? 'reviewedPullRequest.headSha'
              : 'reviewedPullRequest.checksObservationSha256',
            message: `#${pr.number} ${changed}. Review it as it is now.`,
          },
        ],
      },
    );
  }
  return pr;
}

/**
 * ADR-0073/0080: freezes what an acceptance accepted, in the acceptance's own transaction. The
 * pull request is the one the reviewer named and the acceptance validated (`reviewed`, passed as
 * the locked row), none when they said they reviewed none, and otherwise (`not_stated`: an older
 * client or the workflow) the reviewed run's latest one when a run is named, else the task's
 * latest. Its head and checks are copied as they stand now, so a later CI refresh changes the
 * pull request, never the receipt. Cited evidence is the transition's citations (written before).
 */
export async function recordAcceptanceReceipt(
  trx: Trx,
  scope: { tenantId: string; userId: string },
  task: Pick<
    Selectable<TasksTable>,
    'id' | 'company_id' | 'version' | 'title' | 'acceptance_criteria'
  >,
  transitionId: string,
  r: {
    source: Receipt['source'];
    reviewBasis: Receipt['review_basis'];
    reason: string;
    reviewedRunId: string | null;
    evidenceBasis: Receipt['evidence_basis'];
    pullRequest?: { selection: 'reviewed'; row: PrRow } | { selection: 'none_reviewed' };
  },
): Promise<Receipt> {
  let pr: PrRow | undefined;
  const selection = r.pullRequest?.selection ?? 'not_stated';
  if (r.pullRequest?.selection === 'reviewed') pr = r.pullRequest.row;
  else if (!r.pullRequest) {
    let prs = trx
      .selectFrom('pull_requests')
      .select([...PR_COLUMNS])
      .where('task_id', '=', task.id);
    if (r.reviewedRunId) prs = prs.where('run_id', '=', r.reviewedRunId);
    pr = await prs.orderBy('created_at', 'desc').orderBy('id', 'desc').executeTakeFirst();
  }
  return trx
    .insertInto('task_acceptance_receipts')
    .values({
      tenant_id: scope.tenantId,
      company_id: task.company_id,
      task_id: task.id,
      transition_id: transitionId,
      source: r.source,
      task_version: task.version,
      task_title: task.title,
      acceptance_criteria: JSON.stringify(task.acceptance_criteria),
      reviewer_id: scope.userId,
      review_basis: r.reviewBasis,
      reason: r.reason,
      reviewed_run_id: r.reviewedRunId,
      evidence_basis: r.evidenceBasis,
      pull_request_id: pr?.id ?? null,
      pr_number: pr?.number ?? null,
      pr_url: pr?.url ?? null,
      pr_head_sha: pr?.head_sha ?? null,
      pr_checks_status: pr ? pr.checks_status : null,
      pr_checks_head_sha: pr?.checks_head_sha ?? null,
      pr_selection: selection,
      pr_observation_sha256: pr ? checksObservationSha256(pr) : null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

const kindOf = (r: Receipt | undefined): In<typeof AcceptanceReceipt>['kind'] =>
  !r ? 'historical' : r.source === 'review' ? 'recorded' : 'workflow';

/** The latest acceptance of each task in `taskIds` and its receipt, if any. */
async function latestAcceptances(trx: Trx, taskIds: string[]) {
  if (taskIds.length === 0) return [];
  const transitions = await trx
    .selectFrom('task_transitions')
    .select(['id', 'task_id', 'actor_id', 'reason', 'reviewed_run_id', 'created_at'])
    .where('task_id', 'in', taskIds)
    .where('to_state', '=', 'accepted')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  const latest = taskIds.flatMap((id) => {
    const t = transitions.find((x) => x.task_id === id);
    return t ? [t] : [];
  });
  if (latest.length === 0) return [];
  const receipts = await trx
    .selectFrom('task_acceptance_receipts')
    .selectAll()
    .where(
      'transition_id',
      'in',
      latest.map((t) => t.id),
    )
    .execute();
  return latest.map((t) => ({ t, receipt: receipts.find((r) => r.transition_id === t.id) }));
}

async function citedFor(trx: Trx, transitionIds: string[]) {
  const out = new Map<string, In<typeof CitedEvidence>[]>();
  if (transitionIds.length === 0) return out;
  const rows = await trx
    .selectFrom('task_transition_evidence')
    .selectAll()
    .where('transition_id', 'in', transitionIds)
    .orderBy('created_at')
    .orderBy('evidence_id')
    .execute();
  for (const e of rows)
    out.set(e.transition_id, [
      ...(out.get(e.transition_id) ?? []),
      {
        evidenceId: e.evidence_id,
        evidenceType: e.evidence_type,
        origin: e.origin,
        artifactUri: e.artifact_uri,
        summary: e.summary,
        contentSha256: e.content_sha256,
        observedAt: e.observed_at ? iso(e.observed_at) : null,
      },
    ]);
  return out;
}

/** The task's acceptance as recorded (ADR-0073); null unless the task was ever accepted. */
export async function taskAcceptance(
  trx: Trx,
  taskId: string,
): Promise<In<typeof AcceptanceReceipt> | null> {
  const [a] = await latestAcceptances(trx, [taskId]);
  if (!a) return null;
  const { t, receipt: r } = a;
  const evidence = r ? ((await citedFor(trx, [t.id])).get(t.id) ?? []) : [];
  return {
    kind: kindOf(r),
    transitionId: t.id,
    acceptedAt: iso(t.created_at),
    acceptedBy: t.actor_id,
    reason: t.reason,
    taskVersion: r?.task_version ?? null,
    taskTitle: r?.task_title ?? null,
    acceptanceCriteria: r?.acceptance_criteria ?? null,
    reviewBasis: r?.review_basis ?? null,
    reviewedRunId: r ? r.reviewed_run_id : t.reviewed_run_id,
    evidenceBasis: r?.evidence_basis ?? null,
    evidence,
    pullRequestSelection: r?.pr_selection ?? null,
    pullRequest:
      r?.pull_request_id && r.pr_number !== null && r.pr_url !== null && r.pr_head_sha !== null
        ? {
            id: r.pull_request_id,
            number: r.pr_number,
            url: r.pr_url,
            headSha: r.pr_head_sha,
            checksStatus: r.pr_checks_status,
            checksHeadSha: r.pr_checks_head_sha,
            checksObservationSha256: r.pr_observation_sha256,
          }
        : null,
  };
}

/**
 * Compact acceptance receipts for a requirement trace, keyed by task id. The citation class
 * (ADR-0099) is added by the requirement trace from its one derivation.
 */
export async function traceAcceptances(
  trx: Trx,
  taskIds: string[],
): Promise<Map<string, Omit<TraceAcceptance, 'citation'>>> {
  const found = await latestAcceptances(trx, taskIds);
  const recorded = found.filter((a) => a.receipt).map((a) => a.t.id);
  const cited = await citedFor(trx, recorded);
  return new Map(
    found.map(({ t, receipt: r }) => [
      t.task_id,
      {
        kind: kindOf(r),
        acceptedAt: iso(t.created_at),
        acceptedBy: t.actor_id,
        taskVersion: r?.task_version ?? null,
        evidenceBasis: r?.evidence_basis ?? null,
        citedEvidenceIds: (cited.get(t.id) ?? []).map((e) => e.evidenceId),
        transitionId: t.id,
        citedEvidence: (cited.get(t.id) ?? []).map((e) => ({
          evidenceId: e.evidenceId,
          evidenceType: e.evidenceType,
          origin: e.origin,
          contentSha256: e.contentSha256,
          observedAt: e.observedAt,
        })),
        pullRequestNumber: r?.pr_number ?? null,
        pullRequestHeadSha: r?.pr_head_sha ?? null,
        pullRequestSelection: r?.pr_selection ?? null,
      },
    ]),
  );
}
