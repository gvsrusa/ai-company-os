import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { Pencil } from 'lucide-react';
import {
  AgentList,
  LedgerWorkerAvailability,
  PLAN_REVIEW_ANSWER_MAX,
  PLAN_REVIEW_NOTE_MAX,
  PlanDraft,
  PlanDraftList,
  PlanReview,
} from '@aicos/contracts';
import type { z } from 'zod';
import { usd, when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';
import { must } from '@/server/data';
import {
  answerPlanReviewAction,
  applyPlanAction,
  cancelPlanAction,
  confirmObjectiveAction,
  draftPlanAction,
  editPlanTaskAction,
  handOffPlanReviewAction,
  remapToSuccessorAction,
  selectPlanTaskAction,
} from './plan-actions';
import { retryPlanAction } from '@/app/queue-actions';
import { LaunchSection } from './launch-section';
import { PlanDraftFields } from './plan-draft-fields';

type Draft = z.infer<typeof PlanDraft>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Draft status as a badge: generating reads as work in progress, applied as an outcome. */
function DraftBadge({ status, confirming }: { status: Draft['status']; confirming: boolean }) {
  // ADR-0086: the hand-off is not confirmed yet; it is looked up again, never started twice.
  if (confirming) return <StatusBadge status="running" text="Confirming dispatch" />;
  if (status === 'generating') return <StatusBadge status="running" text="Generating" />;
  if (status === 'applied') return <StatusBadge status="done" text="Applied" />;
  if (status === 'draft') return <StatusBadge status="draft" text="Not started" />;
  if (status === 'cancelled') return <StatusBadge status="cancelled" text="Cancelled" />;
  return <StatusBadge status={status} />;
}

/** An unsettled hand-off (ADR-0086): the draft waits for its workflow to be confirmed. */
const confirmingDispatch = (d: Pick<Draft, 'dispatch' | 'status'>) =>
  d.dispatch?.state === 'pending' && (d.status === 'draft' || d.status === 'generating');

/** A planning run past its dispatch deadline is stranded; the reconciler gives it an outcome. */
function overdueRun(d: Draft): boolean {
  if (d.status !== 'generating' || confirmingDispatch(d)) return false;
  const deadline = d.dispatchDeadline
    ? Date.parse(d.dispatchDeadline)
    : Date.parse(d.updatedAt) + (d.limits.maxDurationSeconds + 900) * 1000;
  return Date.now() > deadline;
}

const tokens = (d: Draft) => d.usage.promptTokens + d.usage.completionTokens;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * "Task plan" on the objective page (ADR-0059): an AI employee drafts tasks for a linked
 * project; people edit, include or leave out each one, and apply the plan, which creates the
 * included tasks as proposed tasks with their dependencies. The planner's text is untrusted
 * data and is shown as plain text only.
 */
export async function PlanSection({
  tenantId,
  objectiveId,
  objectiveVersion,
  objectiveText,
  companyId,
  linked,
  write,
  closedObjective,
  draftId,
  userId,
  role,
}: {
  tenantId: string;
  objectiveId: string;
  objectiveVersion: number;
  /** ADR-0148: the objective as it is now, compared with the one a plan serves. */
  objectiveText: { title: string; description: string };
  companyId: string;
  linked: { id: string; name: string; status: string }[];
  write: boolean;
  closedObjective: boolean;
  draftId: string | undefined;
  /** The caller and their tenant role: the creator or an owner/admin cancels (ADR-0091). */
  userId: string;
  role: string;
}) {
  const t = { tenantId };
  const [list, agents] = await Promise.all([
    api(PlanDraftList, `/v1/objectives/${encodeURIComponent(objectiveId)}/plan-drafts`, t).then(
      must,
    ),
    write
      ? api(AgentList, `/v1/companies/${encodeURIComponent(companyId)}/agents`, t).then(must)
      : Promise.resolve({ items: [] }),
  ]);
  // ADR-0143: a planner on a private worker pool plans there (one tool-free call).
  const planners = agents.items.filter((a) => a.status === 'active');
  const projects = linked.filter((p) => p.status !== 'archived');
  // ADR-0095: a requested draft is read by its id, whatever its age, and shown only when it
  // belongs to this objective. Otherwise nothing is shown in its place: never another draft.
  let draft: Draft | null = null;
  let missing = false;
  if (draftId !== undefined) {
    const r = UUID.test(draftId)
      ? await api(PlanDraft, `/v1/plan-drafts/${encodeURIComponent(draftId)}`, t)
      : null;
    if (r?.ok && r.data.objectiveId === objectiveId) draft = r.data;
    else if (r && !r.ok && r.status !== 404) must(r);
    else missing = true;
  } else if (list.items[0]) {
    draft = must(
      await api(PlanDraft, `/v1/plan-drafts/${encodeURIComponent(list.items[0].id)}`, t),
    );
  }
  const shownId = draft?.id;
  const unlisted = shownId !== undefined && !list.items.some((d) => d.id === shownId);
  const canDraft = write && !closedObjective && projects.length > 0 && planners.length > 0;
  // ADR-0083: the planning run is queued on the spend-ledger queue; say when it would wait.
  const workers = canDraft
    ? await api(
        LedgerWorkerAvailability,
        `/v1/tenants/${encodeURIComponent(tenantId)}/ledger-workers`,
        t,
      ).then((r) => (r.ok ? r.data : null))
    : null;
  // ADR-0139: who a ready plan waits for, and whether the caller may hand its review on.
  // ADR-0153: its handoff questions and answers stay readable once it is applied or cancelled.
  const reviewed =
    draft?.status === 'ready' || draft?.status === 'applied' || draft?.status === 'cancelled'
      ? await api(PlanReview, `/v1/plan-drafts/${encodeURIComponent(draft.id)}/review`, t).then(
          (r) => (r.ok ? r.data : null),
        )
      : null;
  const review = draft?.status === 'ready' ? reviewed : null;
  const editable = write && draft?.status === 'ready';
  // ADR-0148: a plan serves the objective it was drafted from, or the change someone confirmed.
  const staleObjective = draft !== null && draft.servesObjectiveVersion !== objectiveVersion;
  const served = draft ? (draft.objectiveConfirmations.at(-1) ?? null) : null;
  const servedText = draft
    ? served
      ? { title: served.objectiveTitle, description: served.objectiveDescription }
      : draft.plannedObjective
    : null;
  const included = draft?.tasks.filter((x) => x.selected) ?? [];
  const self = `/t/${tenantId}/o/${objectiveId}`;
  const overdue = draft !== null && overdueRun(draft);
  const confirming = draft !== null && confirmingDispatch(draft);
  const cancellable =
    write &&
    draft !== null &&
    (draft.status === 'draft' || draft.status === 'generating') &&
    (draft.createdBy === userId || role === 'owner' || role === 'admin');
  // ADR-0103: "Generate again" replaces a failed draft once; the API rechecks eligibility.
  const retryable =
    write &&
    !closedObjective &&
    draft?.status === 'failed' &&
    draft.replacedBy === null &&
    (draft.createdBy === userId || role === 'owner' || role === 'admin');
  const reqKey = new Map<string, { key: string }>([
    ...(draft?.requirements ?? []).map((r) => [r.id, r] as const),
    // ADR-0114: successors people remapped tasks to.
    ...(draft?.amendments ?? []).map((a) => [a.successorId, { key: a.successorKey }] as const),
  ]);
  // ADR-0114: superseded requirements of the snapshot whose successor is agreed: the tasks that
  // still map to them can be moved to it.
  const replaceable = (draft?.requirements ?? []).flatMap((r) =>
    r.currentStatus === 'superseded' && r.replacedBy?.status === 'agreed'
      ? [{ ...r, next: r.replacedBy }]
      : [],
  );
  // Included tasks mapped to a requirement that is no longer agreed: apply refuses them.
  const unavailable = (draft?.requirements ?? []).filter(
    (r) => r.currentStatus !== 'agreed' && included.some((x) => x.requirementIds.includes(r.id)),
  );

  const why = !write
    ? ''
    : closedObjective
      ? ' The objective is closed, so no new plan can be drafted.'
      : projects.length === 0
        ? ' Link a project first: a plan is drafted for one linked project.'
        : planners.length === 0
          ? ' No active AI employee can plan; add or resume one on AI employees.'
          : ' Use “Draft a task plan” to have an AI employee propose tasks.';

  return (
    <Section
      id="plan-h"
      title="Task plan"
      action={
        canDraft && (
          <FormOverlay
            trigger="Draft a task plan"
            size="sm"
            title="Draft a task plan"
            description="An AI employee proposes tasks for one linked project. It has no tools and changes nothing; you review every task before any is created. The run is metered against the company execution policy; an employee on a private worker pool makes its one call on that pool."
          >
            {workers?.message && (
              <p className="notice m-0 mb-3" id="draft-plan-workers">
                {workers.message}
              </p>
            )}
            <ActionForm
              id="draft-plan"
              action={draftPlanAction.bind(null, tenantId, objectiveId)}
              idempotencyKey={randomUUID()}
              submit="Draft plan"
              pending="Starting…"
              fields={[]}
            >
              {/* ADR-0108: agreed requirements of the selected project, searched and paged. */}
              <PlanDraftFields
                tenantId={tenantId}
                objectiveId={objectiveId}
                projects={projects.map((p) => ({ id: p.id, name: p.name }))}
                planners={planners.map((a) => ({
                  id: a.id,
                  label: `${a.name} (${a.roleTitle})${a.workerPoolId ? ' · private worker pool' : ''}`,
                }))}
              />
            </ActionForm>
          </FormOverlay>
        )
      }
    >
      {missing ? (
        <div className="grid gap-1.5 px-4 py-5" role="alert">
          <p className="m-0">
            The plan draft in this link is not part of this objective, or you cannot open it. No
            other draft is shown in its place.
          </p>
          {list.items.length > 0 && (
            <p className="m-0">
              <Link href={self}>Show this objective’s latest draft</Link>
            </p>
          )}
        </div>
      ) : !draft ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">No plan has been drafted yet.{why}</p>
      ) : (
        <>
          <div className="grid gap-2 border-b px-4 py-3">
            <p className="m-0 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] leading-5 text-muted-foreground">
              <DraftBadge status={draft.status} confirming={confirming} />
              <span className="text-foreground">
                {draft.plannerName} for{' '}
                <Link href={`/t/${tenantId}/p/${draft.projectId}`}>{draft.projectName}</Link>
              </span>
              {draft.workerPool && (
                <span className="[overflow-wrap:anywhere]">
                  on private worker pool {draft.workerPool.name || 'no longer listed'}
                </span>
              )}
              <span>
                from objective <Mono>v{draft.objectiveVersion}</Mono>
                {draft.servesObjectiveVersion !== draft.objectiveVersion && (
                  <>
                    , confirmed for <Mono>v{draft.servesObjectiveVersion}</Mono>
                  </>
                )}
              </span>
              <span className="tabular-nums">{when(draft.createdAt)}</span>
              {draft.status !== 'draft' &&
                draft.status !== 'generating' &&
                draft.status !== 'cancelled' && (
                  <span className="tabular-nums">
                    {draft.usageMeasured
                      ? `${tokens(draft)} tokens · ${usd(draft.usage.costMicros)}`
                      : 'Usage unknown'}
                  </span>
                )}
              <span title="Record version. Edits must start from the latest version.">
                <Mono>v{draft.version}</Mono>
              </span>
            </p>
            {draft.retryOf && (
              <p className="m-0 text-muted-foreground">
                Generated again from{' '}
                <Link href={`${self}?draft=${draft.retryOf}`}>a draft whose generation failed</Link>
                .
              </p>
            )}
            {draft.requirements.length > 0 && (
              <div className="grid gap-1">
                <p className="m-0 text-muted-foreground">
                  Planned against {draft.requirements.length} agreed{' '}
                  {draft.requirements.length === 1 ? 'requirement' : 'requirements'} of{' '}
                  {draft.projectName}, as they were when the plan was drafted:
                </p>
                <ul className="m-0 grid list-none gap-0.5 p-0">
                  {draft.requirements.map((r) => (
                    <li key={r.id} className="[overflow-wrap:anywhere]">
                      <Link href={`/t/${tenantId}/r/${r.id}`}>
                        <Mono>{r.key}</Mono>
                      </Link>{' '}
                      {r.statement}
                      {r.currentStatus !== 'agreed' && (
                        <span className="text-warning"> ({r.currentStatus} since then)</span>
                      )}
                      {r.replacedBy && (
                        <>
                          {' '}
                          Replaced by{' '}
                          <Link href={`/t/${tenantId}/r/${r.replacedBy.id}`}>
                            <Mono>{r.replacedBy.key}</Mono>
                          </Link>{' '}
                          ({r.replacedBy.status});{' '}
                          {r.replacedBy.status === 'agreed'
                            ? `tasks that still map to ${r.key} can use it instead.`
                            : `this plan still maps to ${r.key}; ${r.replacedBy.key} must be agreed before tasks can use it.`}
                        </>
                      )}
                    </li>
                  ))}
                </ul>
                {draft.amendments.length > 0 && (
                  <ul
                    className="m-0 grid list-none gap-0.5 p-0 text-muted-foreground"
                    aria-label="Requirement changes made in review"
                  >
                    {draft.amendments.map((a) => (
                      <li key={a.id} className="[overflow-wrap:anywhere]">
                        <Mono>{a.taskKeys.join(', ')}</Mono> moved from{' '}
                        <Mono>{a.predecessorKey}</Mono> to{' '}
                        <Link href={`/t/${tenantId}/r/${a.successorId}`}>
                          <Mono>{a.successorKey}</Mono>
                        </Link>{' '}
                        (agreed <Mono>v{a.successorVersion}</Mono>) by{' '}
                        {a.createdBy === userId ? 'you' : 'a member'} on plan{' '}
                        <Mono>v{a.draftVersion}</Mono>, {when(a.createdAt)}
                        {a.successorCurrentStatus !== 'agreed' && (
                          <span className="text-warning">
                            {' '}
                            ({a.successorKey} is {a.successorCurrentStatus} now)
                          </span>
                        )}
                        .
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {confirming && (
              <p className="m-0" role="status">
                Confirming dispatch: the execution service did not confirm that it accepted this
                planning run. It is checked again automatically and started only if it is confirmed
                missing, so the plan is never drafted or billed twice. Do not draft again;{' '}
                <Link href={`${self}?draft=${draft.id}`}>reload</Link> to see the result.
              </p>
            )}
            {cancellable && (
              <div>
                <ActionForm
                  id="cancel-plan"
                  fields={[]}
                  action={cancelPlanAction.bind(
                    null,
                    tenantId,
                    objectiveId,
                    draft.id,
                    draft.version,
                  )}
                  submit="Cancel generation"
                  pending="Cancelling…"
                  destructive
                  compact
                  confirm={{
                    title: 'Cancel generation?',
                    description:
                      'The planning run is withdrawn: it is not started, or no further model call is made. A call already in flight may still be charged; its answer will not become tasks. This cannot be undone.',
                    action: 'Cancel generation',
                  }}
                />
              </div>
            )}
            {draft.status === 'cancelled' && draft.cancellation && (
              <div className="grid gap-1.5" role="status">
                <p className="m-0">
                  Generation cancelled {when(draft.cancellation.cancelledAt)}. No task was proposed
                  and nothing was created.
                </p>
                {draft.cancellation.afterCall ? (
                  <p className="m-0 text-muted-foreground">
                    A model call had already been authorized when it was cancelled, so it may have
                    been sent. Its charge is kept (
                    <span className="tabular-nums">
                      {usd(draft.cancellation.settledMicros)} settled
                      {draft.cancellation.unresolvedMicros > 0 &&
                        `, up to ${usd(draft.cancellation.unresolvedMicros)} not yet confirmed`}
                    </span>
                    ); no further call was made and its answer is discarded.
                  </p>
                ) : (
                  <p className="m-0 text-muted-foreground">
                    No model call had been authorized, so nothing was spent.
                  </p>
                )}
              </div>
            )}
            {draft.status === 'draft' && !confirming && (
              <p className="m-0">
                This plan was never handed to the planning worker. Draft a new plan to try again.
              </p>
            )}
            {draft.status === 'generating' && !overdue && !confirming && (
              <p className="m-0" role="status">
                {draft.plannerName} is drafting the plan. When it is ready it waits for you under
                Needs attention on the organization home, or{' '}
                <Link href={`${self}?draft=${draft.id}`}>reload</Link> to see the result.
              </p>
            )}
            {overdue && (
              <p className="m-0 text-warning">
                The planning run has not reported back by its deadline. It is being checked and will
                be marked failed with the reason; nothing was proposed and no model call will be
                repeated.
              </p>
            )}
            {draft.status === 'failed' && (
              <div className="grid gap-1.5">
                <p className="m-0 text-destructive">
                  Planning failed. No task was proposed and nothing was created.
                </p>
                <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {draft.failureReason}
                </p>
                {!draft.usageMeasured && (
                  <p className="m-0 text-muted-foreground">
                    The run ended without a usage report, so its model cost is unknown; it is
                    counted apart in Usage, not as zero.
                  </p>
                )}
                {/model route|endpoint|could not be reached/.test(draft.failureReason ?? '') && (
                  <p className="m-0">
                    <Link href={`/t/${tenantId}/c/${draft.companyId}/agents`}>
                      Check the model endpoints on AI employees
                    </Link>
                  </p>
                )}
                {draft.replacedBy && (
                  <p className="m-0">
                    Generated again:{' '}
                    <Link href={`${self}?draft=${draft.replacedBy}`}>open the new draft</Link>.
                  </p>
                )}
                {retryable && (
                  <div>
                    <ActionForm
                      id="retry-plan"
                      action={retryPlanAction.bind(
                        null,
                        tenantId,
                        draft.id,
                        draft.version,
                        objectiveId,
                      )}
                      idempotencyKey={randomUUID()}
                      fields={[]}
                      submit="Generate again"
                      pending="Starting…"
                      secondary
                      compact
                    />
                  </div>
                )}
              </div>
            )}
            {draft.status === 'ready' && staleObjective && (
              <div className="grid gap-2">
                <p className="m-0 text-warning">
                  The objective changed since this plan was {served ? 'last confirmed' : 'drafted'}{' '}
                  (v{draft.servesObjectiveVersion}, now v{objectiveVersion}).{' '}
                  {closedObjective
                    ? 'The objective is closed, so this plan can no longer be applied.'
                    : 'It cannot be applied until someone reviews the change. The edits made to this plan are kept.'}
                </p>
                {editable && !closedObjective && servedText && (
                  <div>
                    <FormOverlay
                      trigger="Review objective changes"
                      size="sm"
                      variant="outline"
                      title="Review objective changes"
                      description={`Compare the objective this plan serves with the objective now. Confirming keeps every edit, selection and dependency of plan version ${draft.version}; it creates no task and calls no model.`}
                    >
                      <ActionForm
                        id="confirm-objective"
                        action={confirmObjectiveAction.bind(
                          null,
                          tenantId,
                          objectiveId,
                          draft.id,
                          draft.version,
                          draft.servesObjectiveVersion,
                          objectiveVersion,
                        )}
                        fields={[{ kind: 'hidden', name: 'compare', value: '' }]}
                        afterField={{
                          name: 'compare',
                          node: (
                            <dl className="kv m-0">
                              <dt>
                                Plan serves <Mono>v{draft.servesObjectiveVersion}</Mono>
                              </dt>
                              <dd className="grid gap-1 [overflow-wrap:anywhere]">
                                <span className="font-semibold">{servedText.title}</span>
                                <span className="whitespace-pre-wrap text-muted-foreground">
                                  {servedText.description || 'No description.'}
                                </span>
                              </dd>
                              <dt>
                                Objective now <Mono>v{objectiveVersion}</Mono>
                              </dt>
                              <dd className="grid gap-1 [overflow-wrap:anywhere]">
                                <span className="font-semibold">{objectiveText.title}</span>
                                <span className="whitespace-pre-wrap text-muted-foreground">
                                  {objectiveText.description || 'No description.'}
                                </span>
                              </dd>
                            </dl>
                          ),
                        }}
                        submit={`Plan serves v${objectiveVersion}`}
                        pending="Confirming…"
                      />
                    </FormOverlay>
                  </div>
                )}
              </div>
            )}
            {draft.objectiveConfirmations.length > 0 && (
              <ul
                className="m-0 grid list-none gap-0.5 p-0 text-muted-foreground"
                aria-label="Objective changes confirmed in review"
              >
                {draft.objectiveConfirmations.map((c) => (
                  <li key={c.id} className="[overflow-wrap:anywhere]">
                    Objective <Mono>v{c.fromObjectiveVersion}</Mono> to{' '}
                    <Mono>v{c.toObjectiveVersion}</Mono> confirmed by{' '}
                    {c.confirmedBy === userId ? 'you' : 'a member'} on plan{' '}
                    <Mono>v{c.draftVersion}</Mono>, {when(c.confirmedAt)}.
                  </li>
                ))}
              </ul>
            )}
            {draft.status === 'ready' && !staleObjective && (
              <p className="m-0 text-muted-foreground">
                Proposed by {draft.plannerName}; review before applying. Applying creates the
                included tasks as proposed tasks in {draft.projectName}, with their dependencies.
              </p>
            )}
            {review && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <p className="m-0">
                  {review.recipient ? (
                    <>
                      Review waits for{' '}
                      <span className="font-semibold">
                        {review.recipient.userId === userId ? 'you' : review.recipient.displayName}
                      </span>
                    </>
                  ) : (
                    'Review waits for owners and admins'
                  )}
                  <span className="text-muted-foreground">
                    {review.assignment
                      ? `, handed off by ${review.assignment.assignedBy.userId === userId ? 'you' : review.assignment.assignedBy.displayName} ${when(review.assignment.createdAt)}`
                      : review.routing === 'creator'
                        ? ', who drafted it'
                        : ''}
                    {review.fallback === 'assignee_ineligible'
                      ? ': the teammate it was handed to can no longer apply plans here'
                      : review.fallback === 'creator_ineligible'
                        ? ': the person who drafted it can no longer apply plans here'
                        : ''}
                    . Anyone who may apply plans can still apply it.
                  </span>
                </p>
                {review.assignment?.note && (
                  <figure
                    id={`exchange-${review.assignment.id}`}
                    className="m-0 grid w-full gap-1 border-l-2 pl-3"
                  >
                    <figcaption className="text-muted-foreground">
                      What needs review, from{' '}
                      {review.assignment.assignedBy.userId === userId
                        ? 'you'
                        : review.assignment.assignedBy.displayName}{' '}
                      {when(review.assignment.createdAt)} on plan{' '}
                      <Mono>v{review.assignment.draftVersion}</Mono>
                      {review.assignment.draftVersion !== draft.version &&
                        ` (the plan is at v${draft.version} now; the note refers to the earlier version)`}
                    </figcaption>
                    <blockquote className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {review.assignment.note}
                    </blockquote>
                  </figure>
                )}
                {review.assignment && review.answerReturn && (
                  <AnswerAndReturn
                    tenantId={tenantId}
                    objectiveId={objectiveId}
                    draft={draft}
                    review={review}
                    assignmentId={review.assignment.id}
                    answerReturn={review.answerReturn}
                    userId={userId}
                  />
                )}
                {review.mayHandOff && review.candidates.length > 0 && (
                  <FormOverlay
                    trigger="Hand off plan review"
                    size="sm"
                    variant="outline"
                    title="Hand off plan review"
                    description="The plan moves to your teammate’s Needs attention queue (and their plan-ready notification, if they turned it on). It stays your draft; applying it is unchanged."
                  >
                    <ActionForm
                      id="hand-off-plan"
                      action={handOffPlanReviewAction.bind(
                        null,
                        tenantId,
                        objectiveId,
                        draft.id,
                        draft.version,
                        review.revision,
                      )}
                      fields={[
                        {
                          kind: 'select',
                          name: 'assigneeId',
                          label: 'Teammate',
                          options: review.candidates.map((c) => ({
                            value: c.userId,
                            label: c.userId === userId ? `${c.displayName} (you)` : c.displayName,
                          })),
                        },
                        {
                          kind: 'textarea',
                          name: 'note',
                          label: 'What needs review? (optional)',
                          help: `Which dependency, criterion or task needs a decision. Plain text, up to ${PLAN_REVIEW_NOTE_MAX} characters; shown with plan v${draft.version}, never in notifications.`,
                          maxLength: PLAN_REVIEW_NOTE_MAX,
                        },
                      ]}
                      submit="Hand off"
                      pending="Handing off…"
                    />
                  </FormOverlay>
                )}
              </div>
            )}
            {reviewed && (
              <ReviewExchanges
                exchanges={reviewed.exchanges.filter(
                  (x) => x.answer !== null || !review || x.assignmentId !== review.assignment?.id,
                )}
                userId={userId}
              />
            )}
            {draft.status === 'applied' && draft.appliedAt && (
              <p className="m-0">
                Applied {when(draft.appliedAt)}: {draft.tasks.filter((x) => x.createdTaskId).length}{' '}
                proposed tasks created in{' '}
                <Link href={`/t/${tenantId}/p/${draft.projectId}`}>{draft.projectName}</Link>.
              </p>
            )}
          </div>

          {draft.tasks.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Task</TableHead>
                  <TableHead className="max-sm:hidden">Depends on</TableHead>
                  {draft.requirements.length > 0 && (
                    <TableHead className="max-sm:hidden">Requirements</TableHead>
                  )}
                  <TableHead className={`max-sm:hidden ${editable ? '' : 'pr-4'}`}>
                    {draft.status === 'applied' ? 'Result' : 'In plan'}
                  </TableHead>
                  {editable && (
                    <TableHead className="pr-4">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {draft.tasks.map((task) => {
                  const deps = task.dependsOn.length ? task.dependsOn.join(', ') : 'None';
                  const reqs = task.requirementIds
                    .map((id) => reqKey.get(id)?.key)
                    .filter((k): k is string => k !== undefined);
                  return (
                    <TableRow key={task.key}>
                      <TableCell className="pl-4 whitespace-normal [overflow-wrap:anywhere]">
                        <span className="font-semibold">
                          {task.createdTaskId ? (
                            <Link href={`/t/${tenantId}/task/${task.createdTaskId}`}>
                              {task.title}
                            </Link>
                          ) : (
                            task.title
                          )}
                        </span>
                        <span className="mt-0.5 block text-muted-foreground">
                          <Mono>{task.key}</Mono>
                          {task.acceptanceCriteria.length > 0 &&
                            ` · ${task.acceptanceCriteria.length} acceptance ${task.acceptanceCriteria.length === 1 ? 'criterion' : 'criteria'}`}
                        </span>
                        {task.description && (
                          <span className="mt-0.5 line-clamp-2 block text-muted-foreground">
                            {task.description}
                          </span>
                        )}
                        <span className="mt-0.5 block text-muted-foreground sm:hidden">
                          {task.dependsOn.length > 0 && `Depends on ${deps} · `}
                          {reqs.length > 0 && `Realizes ${reqs.join(', ')} · `}
                          {draft.status === 'applied'
                            ? task.createdTaskId
                              ? 'Created'
                              : 'Left out'
                            : task.selected
                              ? 'Included'
                              : 'Left out'}
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-normal text-muted-foreground max-sm:hidden">
                        {task.dependsOn.length ? <Mono>{deps}</Mono> : 'None'}
                      </TableCell>
                      {draft.requirements.length > 0 && (
                        <TableCell className="whitespace-normal text-muted-foreground max-sm:hidden">
                          {reqs.length ? <Mono>{reqs.join(', ')}</Mono> : 'None'}
                        </TableCell>
                      )}
                      <TableCell className={`max-sm:hidden ${editable ? '' : 'pr-4'}`}>
                        {draft.status === 'applied' ? (
                          task.createdTaskId ? (
                            <StatusBadge status="proposed" text="Created" />
                          ) : (
                            <span className="text-muted-foreground">Left out</span>
                          )
                        ) : task.selected ? (
                          'Included'
                        ) : (
                          <span className="text-muted-foreground">Left out</span>
                        )}
                      </TableCell>
                      {editable && (
                        <TableCell className="pr-4">
                          <div className="flex flex-wrap justify-end gap-2">
                            <ActionForm
                              id={`select-${task.key}`}
                              action={selectPlanTaskAction.bind(
                                null,
                                tenantId,
                                objectiveId,
                                draft.id,
                                draft.version,
                                task.key,
                                !task.selected,
                              )}
                              fields={[]}
                              submit={
                                <>
                                  {task.selected ? 'Leave out' : 'Include'}
                                  <span className="sr-only"> {task.title}</span>
                                </>
                              }
                              pending="Saving…"
                              secondary
                              compact
                            />
                            {replaceable
                              .filter((r) => task.requirementIds.includes(r.id))
                              .map((r) => {
                                const next = r.next;
                                const affected = draft.tasks.filter((x) =>
                                  x.requirementIds.includes(r.id),
                                );
                                return (
                                  <FormOverlay
                                    key={r.id}
                                    size="sm"
                                    variant="outline"
                                    trigger={
                                      <>
                                        Use agreed successor
                                        <span className="sr-only">
                                          {' '}
                                          {next.key} for {task.title}
                                        </span>
                                      </>
                                    }
                                    title={`Use ${next.key} instead of ${r.key}`}
                                    description={`${r.key} was replaced by ${next.key}, which is agreed. The chosen tasks map to ${next.key} instead; the plan keeps a record of the change. You are editing version ${draft.version} of this plan draft.`}
                                  >
                                    <ActionForm
                                      id={`successor-${task.key}-${r.key}`}
                                      action={remapToSuccessorAction.bind(
                                        null,
                                        tenantId,
                                        objectiveId,
                                        draft.id,
                                        draft.version,
                                        r.id,
                                        next.id,
                                        next.key,
                                      )}
                                      submit={`Use ${next.key}`}
                                      pending="Saving…"
                                      afterField={{
                                        name: 'statements',
                                        node: (
                                          <dl className="kv m-0">
                                            <dt>
                                              <Mono>{r.key}</Mono> as planned
                                            </dt>
                                            <dd className="[overflow-wrap:anywhere]">
                                              {r.statement}
                                            </dd>
                                            <dt>
                                              <Mono>{next.key}</Mono> agreed{' '}
                                              <Mono>v{next.version}</Mono>
                                            </dt>
                                            <dd className="[overflow-wrap:anywhere]">
                                              {next.statement}
                                            </dd>
                                          </dl>
                                        ),
                                      }}
                                      fields={[
                                        { kind: 'hidden', name: 'statements', value: '' },
                                        {
                                          kind: 'checkboxes',
                                          name: 'taskKeys',
                                          label: `Tasks that map to ${next.key} instead`,
                                          options: affected.map((x) => ({
                                            value: x.key,
                                            label: `${x.title}${x.selected ? '' : ' (left out)'}`,
                                          })),
                                          defaultValues: [task.key],
                                        },
                                      ]}
                                    />
                                  </FormOverlay>
                                );
                              })}
                            <FormOverlay
                              kind="sheet"
                              size="sm"
                              trigger={
                                <>
                                  <Pencil aria-hidden="true" />
                                  Edit<span className="sr-only"> {task.title}</span>
                                </>
                              }
                              title="Edit planned task"
                              description={`You are editing version ${draft.version} of this plan draft. Its key ${task.key} stays the same.`}
                            >
                              <ActionForm
                                id={`edit-${task.key}`}
                                action={editPlanTaskAction.bind(
                                  null,
                                  tenantId,
                                  objectiveId,
                                  draft.id,
                                  draft.version,
                                  task.key,
                                )}
                                submit="Save task"
                                pending="Saving…"
                                fields={[
                                  {
                                    kind: 'text',
                                    name: 'title',
                                    label: 'Title',
                                    required: true,
                                    maxLength: 300,
                                    defaultValue: task.title,
                                  },
                                  {
                                    kind: 'textarea',
                                    name: 'description',
                                    label: 'Description',
                                    maxLength: 10000,
                                    defaultValue: task.description,
                                  },
                                  {
                                    kind: 'textarea',
                                    name: 'acceptanceCriteria',
                                    label: 'Acceptance criteria',
                                    help: 'One per line.',
                                    defaultValue: task.acceptanceCriteria.join('\n'),
                                  },
                                  ...(draft.tasks.length > 1
                                    ? [
                                        {
                                          kind: 'checkboxes' as const,
                                          name: 'dependsOn',
                                          label: 'Depends on',
                                          options: draft.tasks
                                            .filter((o) => o.key !== task.key)
                                            .map((o) => ({ value: o.key, label: o.title })),
                                          defaultValues: task.dependsOn,
                                        },
                                      ]
                                    : []),
                                  ...(draft.requirements.length > 0
                                    ? [
                                        {
                                          kind: 'hidden' as const,
                                          name: 'hasRequirements',
                                          value: 'true',
                                        },
                                        {
                                          kind: 'checkboxes' as const,
                                          name: 'requirementIds',
                                          label: 'Realizes requirements',
                                          options: [
                                            ...draft.requirements.map((r) => ({
                                              value: r.id,
                                              label: `${r.key}${r.currentStatus === 'agreed' ? '' : ` (${r.currentStatus})`}: ${clip(r.statement, 140)}`,
                                            })),
                                            // ADR-0114: a successor this task was moved to.
                                            ...draft.amendments
                                              .filter((a) => a.taskKeys.includes(task.key))
                                              .filter(
                                                (a, i, all) =>
                                                  all.findIndex(
                                                    (b) => b.successorId === a.successorId,
                                                  ) === i,
                                              )
                                              .map((a) => ({
                                                value: a.successorId,
                                                label: `${a.successorKey}${a.successorCurrentStatus === 'agreed' ? '' : ` (${a.successorCurrentStatus})`}: ${clip(a.successorStatement, 140)}`,
                                              })),
                                          ],
                                          defaultValues: task.requirementIds,
                                        },
                                      ]
                                    : []),
                                  {
                                    kind: 'checkbox',
                                    name: 'selected',
                                    label: 'Include in the plan',
                                    defaultChecked: task.selected,
                                  },
                                ]}
                              />
                            </FormOverlay>
                          </div>
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}

          {draft.status === 'applied' && (
            <LaunchSection
              tenantId={tenantId}
              objectiveId={objectiveId}
              draftId={draft.id}
              companyId={draft.companyId}
              projectId={draft.projectId}
              write={write}
            />
          )}

          {editable && unavailable.length > 0 && (
            <p className="m-0 border-t px-4 py-3 text-warning">
              {unavailable.map((r) => `${r.key} is ${r.currentStatus}`).join('; ')} since this plan
              was drafted. Included tasks still map to {unavailable.length === 1 ? 'it' : 'them'};
              {unavailable.some((r) => replaceable.some((x) => x.id === r.id))
                ? ' use the agreed successor on each affected task, or edit their requirements, before applying, or the plan is refused.'
                : ' edit those tasks’ requirements before applying, or the plan is refused.'}
            </p>
          )}
          {editable && !staleObjective && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3">
              <p className="m-0 text-muted-foreground">
                {included.length} of {draft.tasks.length} tasks included.
              </p>
              {included.length > 0 ? (
                <ActionForm
                  id="apply-plan"
                  action={applyPlanAction.bind(
                    null,
                    tenantId,
                    objectiveId,
                    draft.id,
                    draft.version,
                  )}
                  idempotencyKey={randomUUID()}
                  fields={[]}
                  submit="Apply plan"
                  pending="Creating tasks…"
                  confirm={{
                    title: `Create ${included.length} proposed ${included.length === 1 ? 'task' : 'tasks'}?`,
                    description: `They are created in ${draft.projectName} as proposed tasks, with the dependencies shown${draft.requirements.length ? ' and linked to the requirements they realize' : ''}. This cannot be undone here; unwanted tasks can be cancelled afterwards.`,
                    action: 'Create tasks',
                  }}
                />
              ) : (
                <p className="m-0">Include at least one task to apply the plan.</p>
              )}
            </div>
          )}
        </>
      )}

      {(list.items.length > 1 || (unlisted && list.items.length > 0)) && (
        <div className="border-t px-4 py-3">
          <h3 className="m-0 mb-1.5 text-sm font-semibold">All drafts</h3>
          {unlisted && (
            <p className="m-0 mb-1.5 text-muted-foreground">
              The draft shown above is older than the {list.items.length} most recent listed here.
            </p>
          )}
          <ul className="m-0 grid list-none gap-1 p-0">
            {list.items.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                {d.id === draft?.id ? (
                  <span aria-current="true" className="font-semibold">
                    {d.projectName}, {when(d.createdAt)}
                  </span>
                ) : (
                  <Link href={`${self}?draft=${d.id}`}>
                    {d.projectName}, {when(d.createdAt)}
                  </Link>
                )}
                <DraftBadge status={d.status} confirming={confirmingDispatch(d)} />
                <span className="text-muted-foreground">
                  {d.plannerName} · {d.taskCount} {d.taskCount === 1 ? 'task' : 'tasks'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}

type Review = z.infer<typeof PlanReview>;
const who = (p: { userId: string; displayName: string }, userId: string) =>
  p.userId === userId ? 'you' : p.displayName;

/**
 * ADR-0153 "Answer and return" for the teammate holding a handoff with a question. The plan goes
 * back to the reviewer it came from; when they can no longer apply plans the form asks who gets
 * it (the handoff candidates). The answer is saved with the question and this plan version.
 */
function AnswerAndReturn({
  tenantId,
  objectiveId,
  draft,
  review,
  assignmentId,
  answerReturn,
  userId,
}: {
  tenantId: string;
  objectiveId: string;
  draft: Draft;
  review: Review;
  assignmentId: string;
  answerReturn: NonNullable<Review['answerReturn']>;
  userId: string;
}) {
  const choose = !answerReturn.returnToEligible;
  const options = review.candidates.filter((c) => c.userId !== userId);
  if (choose && options.length === 0)
    return (
      <p className="m-0 w-full text-muted-foreground">
        No teammate who may apply plans can receive an answer now; an owner can add or reinstate
        one.
      </p>
    );
  const to = answerReturn.returnTo;
  return (
    <FormOverlay
      trigger="Answer and return"
      size="sm"
      variant="outline"
      title="Answer and return"
      description={
        choose
          ? `${to ? `${to.displayName} can no longer apply plans here` : 'There is no reviewer to return it to'}; choose who receives the plan with your answer. The answer is kept with the question and plan v${draft.version}.`
          : `The plan goes back to ${to?.displayName ?? 'the reviewer'} with your answer. The answer is kept with the question and plan v${draft.version}, and is never sent in a notification.`
      }
    >
      <ActionForm
        id="answer-plan-review"
        action={answerPlanReviewAction.bind(
          null,
          tenantId,
          objectiveId,
          draft.id,
          draft.version,
          assignmentId,
          review.revision,
          choose,
        )}
        fields={[
          {
            kind: 'textarea',
            name: 'answer',
            label: 'Answer',
            required: true,
            help: `Plain text, up to ${PLAN_REVIEW_ANSWER_MAX} characters.`,
            maxLength: PLAN_REVIEW_ANSWER_MAX,
          },
          ...(choose
            ? [
                {
                  kind: 'select' as const,
                  name: 'assigneeId',
                  label: 'Return the plan to',
                  options: options.map((c) => ({ value: c.userId, label: c.displayName })),
                },
              ]
            : []),
        ]}
        submit={choose ? 'Answer and return' : `Answer and return to ${to?.displayName ?? 'them'}`}
        pending="Saving answer…"
      />
    </FormOverlay>
  );
}

/**
 * ADR-0153: the plan's handoff questions and their answers, newest first: who asked whom at
 * which plan version, and who answered at which version and received the plan back. Plain text.
 */
function ReviewExchanges({
  exchanges,
  userId,
}: {
  exchanges: Review['exchanges'];
  userId: string;
}) {
  if (exchanges.length === 0) return null;
  return (
    <section aria-labelledby="review-exchanges-h" className="grid gap-2">
      <h3 id="review-exchanges-h" className="m-0 text-[13px] font-semibold">
        Review questions
      </h3>
      <ol className="m-0 grid list-none gap-3 p-0">
        {exchanges.map((x) => (
          <li
            key={x.assignmentId}
            id={`exchange-${x.assignmentId}`}
            className="grid gap-2 border-l-2 pl-3"
          >
            <figure className="m-0 grid gap-1">
              <figcaption className="text-muted-foreground">
                {who(x.askedBy, userId) === 'you' ? 'You' : x.askedBy.displayName} asked{' '}
                {who(x.askedOf, userId)} {when(x.askedAt)} on plan <Mono>v{x.askedAtVersion}</Mono>
              </figcaption>
              <blockquote className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                {x.question}
              </blockquote>
            </figure>
            {x.answer ? (
              <figure className="m-0 grid gap-1">
                <figcaption className="text-muted-foreground">
                  {who(x.answer.answeredBy, userId) === 'you'
                    ? 'You'
                    : x.answer.answeredBy.displayName}{' '}
                  answered {when(x.answer.answeredAt)} after reviewing plan{' '}
                  <Mono>v{x.answer.reviewedVersion}</Mono> and returned it to{' '}
                  {who(x.answer.returnedTo, userId)}
                </figcaption>
                <blockquote className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {x.answer.text}
                </blockquote>
              </figure>
            ) : (
              <p className="m-0 text-muted-foreground">Not answered.</p>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
