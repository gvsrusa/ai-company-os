import type { Selectable, Transaction } from 'kysely';
import type { AcceptanceReceipt, CitedEvidence, RequirementTrace } from '@aicos/contracts';
import type { DB, TaskAcceptanceReceiptsTable, TasksTable } from '@aicos/database';
import type { z } from 'zod';

type Trx = Transaction<DB>;
type In<T extends z.ZodType> = z.input<T>;
type Receipt = Selectable<TaskAcceptanceReceiptsTable>;
type TraceAcceptance = NonNullable<In<typeof RequirementTrace>['tasks'][number]['acceptance']>;

const iso = (d: Date) => d.toISOString();

/**
 * ADR-0073: freezes what an acceptance accepted, in the acceptance's own transaction. The pull
 * request is the reviewed run's latest one when a run is named, otherwise the task's latest;
 * its head and checks are copied as they stand now, so a later CI refresh changes the pull
 * request, never the receipt. Cited evidence is the transition's citations (written before).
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
  },
): Promise<Receipt> {
  let prs = trx
    .selectFrom('pull_requests')
    .select(['id', 'number', 'url', 'head_sha', 'checks_status', 'checks_head_sha'])
    .where('task_id', '=', task.id);
  if (r.reviewedRunId) prs = prs.where('run_id', '=', r.reviewedRunId);
  const pr = await prs.orderBy('created_at', 'desc').orderBy('id', 'desc').executeTakeFirst();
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
    pullRequest:
      r?.pull_request_id && r.pr_number !== null && r.pr_url !== null && r.pr_head_sha !== null
        ? {
            id: r.pull_request_id,
            number: r.pr_number,
            url: r.pr_url,
            headSha: r.pr_head_sha,
            checksStatus: r.pr_checks_status,
            checksHeadSha: r.pr_checks_head_sha,
          }
        : null,
  };
}

/** Compact acceptance receipts for a requirement trace, keyed by task id. */
export async function traceAcceptances(
  trx: Trx,
  taskIds: string[],
): Promise<Map<string, TraceAcceptance>> {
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
        pullRequestNumber: r?.pr_number ?? null,
        pullRequestHeadSha: r?.pr_head_sha ?? null,
      },
    ]),
  );
}
