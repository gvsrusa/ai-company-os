import { createHash } from 'node:crypto';
import type { Selectable, Transaction } from 'kysely';
import type {
  AcceptanceReceipt,
  CitedEvidence,
  CriterionAssessment,
  CriterionAssessmentInput,
  RequirementTrace,
} from '@aicos/contracts';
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

type AssessmentInput = z.output<typeof CriterionAssessmentInput>;

const assessmentError = (detail: string, path: string, message: string) =>
  new DomainError('validation_failed', detail, { errors: [{ path, message }] });

/**
 * ADR-0105: checks a reviewer's per-criterion assessments before anything is written. Only an
 * acceptance carries them; when given, each criterion of the locked (accepted) version is listed
 * once, by its position and its exact text; a supported one names only evidence this acceptance
 * cites (`citedIds`, already checked to belong to the task), an unassessed one names none.
 * Anything else is 400 naming the field; the transition, receipt and quality sample are not
 * written.
 */
export function assertCriterionAssessments(
  task: Pick<Selectable<TasksTable>, 'version' | 'acceptance_criteria'>,
  accept: boolean,
  citedIds: readonly string[],
  input: readonly AssessmentInput[] | undefined,
): void {
  if (input === undefined) return;
  if (!accept)
    throw assessmentError(
      'Only an acceptance records which evidence supports each criterion.',
      'criterionAssessments',
      'only on acceptance',
    );
  const criteria = task.acceptance_criteria;
  const cited = new Set(citedIds);
  const seen = new Set<number>();
  input.forEach((a, i) => {
    const at = `criterionAssessments.${i}`;
    const text = criteria[a.position];
    if (text === undefined)
      throw assessmentError(
        `Version ${task.version} has ${criteria.length} acceptance criteri${criteria.length === 1 ? 'on' : 'a'}; there is no criterion ${a.position + 1}.`,
        `${at}.position`,
        'No criterion at this position.',
      );
    if (text !== a.criterion)
      throw assessmentError(
        `Criterion ${a.position + 1} of version ${task.version} reads differently. Reload the task and assess it as it is.`,
        `${at}.criterion`,
        'Does not match the criterion at this position.',
      );
    if (seen.has(a.position))
      throw assessmentError(
        `Criterion ${a.position + 1} is assessed twice.`,
        `${at}.position`,
        'Assessed twice.',
      );
    seen.add(a.position);
    const ids = new Set(a.evidenceIds);
    if (ids.size !== a.evidenceIds.length)
      throw assessmentError(
        `Criterion ${a.position + 1} names the same evidence twice.`,
        `${at}.evidenceIds`,
        'Duplicate evidence.',
      );
    if (a.assessment === 'unassessed' && ids.size > 0)
      throw assessmentError(
        `Criterion ${a.position + 1} is marked unassessed but names evidence.`,
        `${at}.evidenceIds`,
        'An unassessed criterion names no evidence.',
      );
    if (a.assessment === 'supported' && ids.size === 0)
      throw assessmentError(
        `Criterion ${a.position + 1} is marked supported but names no evidence.`,
        `${at}.evidenceIds`,
        'Name the cited evidence that supports it, or mark it unassessed.',
      );
    a.evidenceIds.forEach((id, j) => {
      if (!cited.has(id))
        throw assessmentError(
          `Criterion ${a.position + 1} names evidence this acceptance does not cite. Cite it, or choose among the evidence you cite.`,
          `${at}.evidenceIds.${j}`,
          'Not evidence cited by this acceptance.',
        );
    });
  });
  if (seen.size !== criteria.length)
    throw assessmentError(
      `Assess all ${criteria.length} criteria of version ${task.version}, marking any you did not assess as unassessed, or record no assessment.`,
      'criterionAssessments',
      'Every criterion must be listed once.',
    );
}

/** ADR-0105: writes checked assessments after their receipt, in the acceptance's transaction. */
async function recordCriterionAssessments(
  trx: Trx,
  scope: { tenantId: string; userId: string },
  receipt: Receipt,
  input: readonly AssessmentInput[],
): Promise<void> {
  if (input.length === 0) return;
  const key = {
    tenant_id: scope.tenantId,
    company_id: receipt.company_id,
    task_id: receipt.task_id,
    transition_id: receipt.transition_id,
    created_by: scope.userId,
  };
  await trx
    .insertInto('task_acceptance_criterion_assessments')
    .values(
      input.map((a) => ({
        ...key,
        position: a.position,
        criterion: a.criterion,
        assessment: a.assessment,
      })),
    )
    .execute();
  const links = input.flatMap((a) =>
    a.evidenceIds.map((evidence_id) => ({ ...key, position: a.position, evidence_id })),
  );
  if (links.length)
    await trx.insertInto('task_acceptance_criterion_evidence').values(links).execute();
}

/** ADR-0105: recorded assessments per acceptance transition, in criterion order. */
async function assessmentsFor(trx: Trx, transitionIds: string[]) {
  const out = new Map<string, In<typeof CriterionAssessment>[]>();
  if (transitionIds.length === 0) return out;
  const rows = await trx
    .selectFrom('task_acceptance_criterion_assessments')
    .select(['transition_id', 'position', 'criterion', 'assessment'])
    .where('transition_id', 'in', transitionIds)
    .orderBy('transition_id')
    .orderBy('position')
    .execute();
  const links = await trx
    .selectFrom('task_acceptance_criterion_evidence')
    .select(['transition_id', 'position', 'evidence_id'])
    .where('transition_id', 'in', transitionIds)
    .orderBy('evidence_id')
    .execute();
  for (const r of rows)
    out.set(r.transition_id, [
      ...(out.get(r.transition_id) ?? []),
      {
        position: r.position,
        criterion: r.criterion,
        assessment: r.assessment,
        evidenceIds: links
          .filter((l) => l.transition_id === r.transition_id && l.position === r.position)
          .map((l) => l.evidence_id),
      },
    ]);
  return out;
}

/**
 * ADR-0073/0080: freezes what an acceptance accepted, in the acceptance's own transaction. The
 * pull request is the one the reviewer named and the acceptance validated (`reviewed`, passed as
 * the locked row), none when they said they reviewed none, and otherwise (`not_stated`: an older
 * client or the workflow) the reviewed run's latest one when a run is named, else the task's
 * latest. Its head and checks are copied as they stand now, so a later CI refresh changes the
 * pull request, never the receipt. Cited evidence is the transition's citations (written before).
 * ADR-0131: the task description is frozen too (`''` when the task had none).
 */
export async function recordAcceptanceReceipt(
  trx: Trx,
  scope: { tenantId: string; userId: string },
  task: Pick<
    Selectable<TasksTable>,
    'id' | 'company_id' | 'version' | 'title' | 'description' | 'acceptance_criteria'
  >,
  transitionId: string,
  r: {
    source: Receipt['source'];
    reviewBasis: Receipt['review_basis'];
    reason: string;
    reviewedRunId: string | null;
    evidenceBasis: Receipt['evidence_basis'];
    pullRequest?: { selection: 'reviewed'; row: PrRow } | { selection: 'none_reviewed' };
    /** ADR-0105: checked by `assertCriterionAssessments` before anything was written. */
    criterionAssessments?: readonly AssessmentInput[] | undefined;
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
  const receipt = await trx
    .insertInto('task_acceptance_receipts')
    .values({
      tenant_id: scope.tenantId,
      company_id: task.company_id,
      task_id: task.id,
      transition_id: transitionId,
      source: r.source,
      task_version: task.version,
      task_title: task.title,
      // ADR-0131: the reviewed version's description, so a rebuilt summary can state it.
      task_description: task.description,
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
  if (r.criterionAssessments)
    await recordCriterionAssessments(trx, scope, receipt, r.criterionAssessments);
  return receipt;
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
  const assessed = r ? ((await assessmentsFor(trx, [t.id])).get(t.id) ?? null) : null;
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
    criterionAssessments: assessed,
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
 * (ADR-0099) and criterion coverage (ADR-0111) are added by the requirement trace.
 */
export async function traceAcceptances(
  trx: Trx,
  taskIds: string[],
): Promise<Map<string, Omit<TraceAcceptance, 'citation' | 'criterionCoverage'>>> {
  const found = await latestAcceptances(trx, taskIds);
  const recorded = found.filter((a) => a.receipt).map((a) => a.t.id);
  const cited = await citedFor(trx, recorded);
  const assessed = await assessmentsFor(trx, recorded);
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
        criterionAssessments: assessed.get(t.id) ?? null,
        pullRequestNumber: r?.pr_number ?? null,
        pullRequestHeadSha: r?.pr_head_sha ?? null,
        pullRequestSelection: r?.pr_selection ?? null,
      },
    ]),
  );
}
