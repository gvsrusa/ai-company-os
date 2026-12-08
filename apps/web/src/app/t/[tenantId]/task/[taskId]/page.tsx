import Link from 'next/link';
import { runFailureText } from '@/components/messages';
import { randomUUID } from 'node:crypto';
import {
  AgentList,
  ApplicationDetail,
  Company,
  DesignBriefList,
  ObjectiveDetail,
  ApplicationPage,
  Project,
  ReviewerAssignment,
  ReviewQuestionList,
  RunBrief,
  RunFileStart,
  RunKnowledgeChanges,
  TaskDetail,
  TaskPage,
  TaskEvidence,
  TrackerConflictList,
  TrackerLink,
} from '@aicos/contracts';
import { TrackerSection } from '@/components/tracker';
import { ReviewQuestionHistory, ReviewQuestions } from '@/components/review-questions';
import { PullRequestImpact } from '@/components/pr-impact';
import { ChecksSummary, ciEvidenceCoverage } from '@/components/ci-checks';
import { CircleX, Pencil, Play, TriangleAlert } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { label, when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge, TabNav } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { DecisionChoice } from '@/components/decision-choice';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm, type FieldSpec } from '@/components/action-form';
import { RailPlace } from '@/components/rail';
import { elapsed } from '@/components/time';
import { ListPane } from '@/components/list-pane';
import { personFields, personLabel } from '@/components/person';
import { StartRunForm } from './start-run';
import { MandateStart } from './mandate-start';
import { DependencyPicker } from '@/components/dependency-picker';
import { AcceptanceReceiptSection } from '@/components/acceptance-receipt';
import { CriterionEvidenceReader } from '@/components/criterion-evidence';
import { FocusOnHash } from '@/components/keep-in-view';
import { KnowledgeOriginSection } from '@/components/knowledge-origin';
import { TaskCoordinatorSection } from '@/components/task-coordinator';
import { briefChangeText } from '@/components/run-brief-text';
import { ReviewRunBrief } from '@/components/review-run-brief';
import { loadReviewRunBriefAction } from '@/app/run-brief-actions';
import { ReviewRunKnowledge } from '@/components/review-run-knowledge';
import { loadReviewRunKnowledgeAction } from '@/app/attempt-actions';
import {
  removeDependencyAction,
  setReviewerAction,
  transitionTaskAction,
  updateTaskAction,
} from '@/app/work-actions';
import { refreshPullRequestAction } from '@/app/engineering-actions';
import {
  cancelRunIntentAction,
  renewRunIntentAction,
  reworkTaskAction,
  setRunIntentAction,
} from '@/app/runtime-actions';
import { IntentSourcePicker } from './intent-source';
import { FolderSourceSection } from './folder-source/section';
import { intentTermFields, renewalTerms } from '@/app/run-terms';
import { requestMergeAction } from '@/app/approval-actions';
import { api } from '@/server/api';
import { TaskSkills } from '@/app/t/[tenantId]/c/[companyId]/agents/skills/task-skills';
import {
  canCreateProjects,
  canManageCompanies,
  canSelfReview,
  loadPeople,
  loadReviewerIds,
  loadTenant,
  must,
} from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the task's title; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; taskId: string }>;
}): Promise<Metadata> {
  const { tenantId, taskId } = await params;
  // ponytail: a second read of the task per request; share it with the page if it shows up in
  // timings.
  const r = await api(TaskDetail, `/v1/tasks/${encodeURIComponent(taskId)}`, { tenantId });
  return { title: r.ok ? r.data.task.title : 'Task' };
}

export const dynamic = 'force-dynamic';

const SOURCE_TEXT: Record<string, string> = {
  human: 'created by a person',
  capability_request: 'cross-team capability request',
  change_proposal: 'contract change impact',
  incident: 'incident',
  tracker: 'external tracker',
  blueprint: 'blueprint',
  plan_draft: 'task plan drafted from an objective',
};
const OUTCOME_TEXT: Record<string, string> = {
  open: 'Open: no decision yet',
  awaiting_review: 'Awaiting review',
  accepted: 'Accepted',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** Human transitions the UI offers per state (the API enforces the same rules). */
const HUMAN_MOVES: Record<string, { to: string; short: string; label: string }[]> = {
  proposed: [
    { to: 'ready', short: 'Mark ready', label: 'Ready for work: scope and criteria are agreed' },
    { to: 'cancelled', short: 'Cancel task', label: 'Cancel this task' },
  ],
  ready: [
    { to: 'blocked', short: 'Mark blocked', label: 'Mark blocked' },
    { to: 'cancelled', short: 'Cancel task', label: 'Cancel this task' },
  ],
  blocked: [
    { to: 'ready', short: 'Unblock', label: 'Unblock: ready for work' },
    { to: 'cancelled', short: 'Cancel task', label: 'Cancel this task' },
  ],
  in_review: [
    { to: 'accepted', short: 'Accept work', label: 'Accept: the result meets the criteria' },
    { to: 'ready', short: 'Request rework', label: 'Request rework' },
  ],
  failed: [
    { to: 'ready', short: 'Retry', label: 'Retry: ready for another run' },
    { to: 'cancelled', short: 'Cancel task', label: 'Cancel this task' },
  ],
};
const TABS = ['overview', 'runs', 'dependencies', 'evidence', 'history'] as const;

export default async function TaskRecord({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; taskId: string }>;
  searchParams: Promise<{
    tab?: string;
    agent?: string;
    repo?: string;
    from?: string;
    seq?: string;
    digest?: string;
    crit?: string;
    ev?: string;
    receipt?: string;
    dpage?: string;
  }>;
}) {
  const { tenantId, taskId } = await params;
  // ADR-0098: `agent` preselects the employee the first-run checklist's preview passed for.
  // ADR-0114: `repo` is the repository the checklist judged the task on; the start rechecks it.
  // ADR-0175: `from`/`seq`/`digest`: the attempt the checklist offered to continue from, pinned.
  const {
    tab: asked,
    agent: preferredAgent,
    repo: checkedRepo,
    from: pinnedRun,
    seq: pinnedSeq,
    digest: pinnedDigest,
    crit,
    ev,
    receipt: readerReceipt,
    dpage,
  } = await searchParams;
  // Cowork 22a: the criterion (and evidence) open in the evidence reader, from the URL.
  const readerPos = crit && /^\d{1,2}$/.test(crit) ? Number(crit) : null;
  const readerEv = ev && /^[0-9a-f-]{36}$/i.test(ev) ? ev : null;
  // Cowork 22b: the page of the evidence's safe view.
  const derivativePage = dpage && /^\d{1,3}$/.test(dpage) ? Number(dpage) : 0;
  const tab = TABS.find((x) => x === asked) ?? 'overview';
  const t = { tenantId };
  const [tenant, d, people, assignment, reviewerIds] = await Promise.all([
    loadTenant(tenantId),
    api(TaskDetail, `/v1/tasks/${encodeURIComponent(taskId)}`, t).then(must),
    loadPeople(tenantId),
    // ADR-0094: whether the named reviewer can still decide the review, and who may be named.
    api(ReviewerAssignment, `/v1/tasks/${encodeURIComponent(taskId)}/reviewer-assignment`, t).then(
      must,
    ),
    loadReviewerIds(tenantId),
  ]);
  const stranded = assignment.status === 'ineligible';
  // The API's effective blockers (ADR-0061): accepted or cancelled work no longer holds this task,
  // nor does the provider task of a capability request whose delivery released it.
  const waitingOn = d.dependsOn.filter((x) => d.blockingTaskIds.includes(x.taskId));
  // Review authority as the API decides it (ADR-0061); the decision re-checks it.
  const mayReview = d.reviewBasis !== null;
  const whoReviews = stranded
    ? `${personLabel(d.task.reviewerUserId ?? '', people)} is the named reviewer but can no longer decide it: ${assignment.detail?.replace(/^The named reviewer /, '')} Nobody can accept or send back this work until an owner or admin reassigns the review.`
    : d.task.reviewerUserId
      ? `Only ${personLabel(d.task.reviewerUserId, people)}, the named reviewer, can accept or send back this work.`
      : d.task.createdBy === people.me.id
        ? 'You created this task, so another member who may review work accepts or sends it back.'
        : 'A member who may review work and did not create this task accepts or sends it back.';
  const project = must(
    await api(Project, `/v1/projects/${encodeURIComponent(d.task.projectId)}`, t),
  );
  const [company, objective, siblings] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(d.task.companyId)}`, t).then(must),
    project.objectiveId
      ? api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(project.objectiveId)}`, t)
      : null,
    // Panes (ADR-0213): the project's active tasks, listed beside this one. A failed read only
    // hides the list.
    api(TaskPage, `/v1/projects/${encodeURIComponent(project.id)}/tasks?view=active&limit=50`, t),
  ]);
  const paneTasks = siblings.ok ? siblings.data.items : [];
  if (!paneTasks.some((x) => x.id === d.task.id)) paneTasks.unshift(d.task);
  const PANE_ORDER = ['in_review', 'running', 'ready', 'blocked', 'proposed'];
  const paneGroups = [
    ...PANE_ORDER,
    ...new Set(paneTasks.map((x) => x.state).filter((s) => !PANE_ORDER.includes(s))),
  ].map((s) => ({
    name: label(s.replace(/_/g, ' ')),
    items: paneTasks
      .filter((x) => x.state === s)
      .map((x) => ({
        id: x.id,
        href: `/t/${tenantId}/task/${x.id}`,
        title: x.title,
        state: x.state,
        right: elapsed(x.updatedAt),
      })),
  }));
  const agents = must(
    await api(AgentList, `/v1/companies/${encodeURIComponent(d.task.companyId)}/agents`, t),
  ).items.filter((a) => a.status === 'active');
  const evidence = must(
    await api(TaskEvidence, `/v1/tasks/${encodeURIComponent(taskId)}/evidence`, t),
  );
  // ADR-0163: questions the reviewer asked teammates about this task's evidence.
  const questions = must(
    await api(ReviewQuestionList, `/v1/tasks/${encodeURIComponent(taskId)}/review-questions`, t),
  );
  const write = canCreateProjects(tenant.role);
  // Issue tracker link (404 = not linked) and its conflicts; GitHub repositories of the
  // project's applications are the ones a new link may use.
  const linkRes = await api(TrackerLink, `/v1/tasks/${encodeURIComponent(taskId)}/tracker-link`, t);
  if (!linkRes.ok && linkRes.status !== 404) must(linkRes);
  const link = linkRes.ok ? linkRes.data : null;
  const conflicts = link
    ? must(
        await api(
          TrackerConflictList,
          `/v1/tracker-links/${encodeURIComponent(link.id)}/conflicts`,
          t,
        ),
      ).items
    : [];
  const closed = ['accepted', 'cancelled'].includes(d.task.state);
  const live = d.runs.find((r) => r.state === 'queued' || r.state === 'running');
  // Not while a run works on it or a reviewer checks it against its criteria.
  const editable = write && !closed && !live && d.task.state !== 'in_review';
  // The repository and design brief can change only before the first run (the API enforces it).
  const attachable = editable && d.runs.length === 0;
  // Repositories of the applications the task's project owns: the ones its tasks may change.
  const ownedRepositories =
    link && !attachable
      ? []
      : (
          await Promise.all(
            must(
              await api(
                ApplicationPage,
                `/v1/companies/${encodeURIComponent(d.task.companyId)}/applications?limit=100`,
                t,
              ),
            )
              .items.filter((a) => a.owningProjectId === d.task.projectId)
              .slice(0, 20)
              .map(
                async (a) =>
                  must(
                    await api(ApplicationDetail, `/v1/applications/${encodeURIComponent(a.id)}`, t),
                  ).repositories,
              ),
          )
        ).flat();
  const repositories = link ? [] : ownedRepositories.filter((r) => r.provider === 'github');
  const briefs = attachable
    ? must(
        await api(
          DesignBriefList,
          `/v1/projects/${encodeURIComponent(d.task.projectId)}/design-briefs`,
          t,
        ),
      ).items
    : [];
  const moves = HUMAN_MOVES[d.task.state] ?? [];
  // Review decisions only for someone who may make them; others see who can.
  const offered = d.task.state === 'in_review' && !mayReview ? [] : moves;
  const here = `/t/${tenantId}/task/${taskId}`;
  // ADR-0214: a reviewer decides in place, with the criteria and what was produced beside the choice.
  const reviewing = d.task.state === 'in_review' && offered.length > 0;
  // The decide panel takes a tone only when work cannot go on: a failed run, or nobody to run it.
  const failed = d.task.state === 'failed';
  const blocked = d.task.state === 'ready' && !live && agents.length === 0;
  const stateTag = (state: string) => <StatusBadge status={state} />;
  const lastRun = d.runs.reduce<(typeof d.runs)[number] | undefined>(
    (a, r) => (!a || r.createdAt > a.createdAt ? r : a),
    undefined,
  );
  // ADR-0107: at review, whether the task changed after the run being reviewed pinned its brief.
  const reviewBriefRes =
    d.task.state === 'in_review' && lastRun
      ? await api(RunBrief, `/v1/agent-runs/${encodeURIComponent(lastRun.id)}/brief`, t)
      : null;
  const reviewBrief = reviewBriefRes?.ok ? reviewBriefRes.data : null;
  // ADR-0166: knowledge the latest run received that was corrected since (read-only).
  const reviewKnowledgeRes =
    d.task.state === 'in_review' && lastRun
      ? await api(
          RunKnowledgeChanges,
          `/v1/agent-runs/${encodeURIComponent(lastRun.id)}/knowledge-changes`,
          t,
        )
      : null;
  const reviewKnowledge =
    reviewKnowledgeRes?.ok && reviewKnowledgeRes.data.taskId === taskId
      ? reviewKnowledgeRes.data
      : null;
  // ADR-0113: each decision form shows the brief of the run selected in it, starting with the
  // default (latest) run's, read above with the page.
  const initialBrief =
    reviewBriefRes === null
      ? null
      : reviewBriefRes.ok && reviewBriefRes.data.taskId === taskId
        ? { kind: 'brief' as const, brief: reviewBriefRes.data }
        : { kind: 'unavailable' as const };
  const selectedRunBrief = (currentLabel: string) =>
    lastRun
      ? {
          name: 'reviewedRunId',
          node: (
            <>
              <ReviewRunBrief
                tenantId={tenantId}
                field="reviewedRunId"
                initialRunId={lastRun.id}
                initial={initialBrief}
                load={loadReviewRunBriefAction.bind(null, tenantId, taskId)}
                currentCriteria={d.task.acceptanceCriteria}
                currentLabel={currentLabel}
              />
              <ReviewRunKnowledge
                tenantId={tenantId}
                field="reviewedRunId"
                initialRunId={lastRun.id}
                initial={reviewKnowledge ? { kind: 'changes', changes: reviewKnowledge } : null}
                load={loadReviewRunKnowledgeAction.bind(null, tenantId, taskId)}
              />
            </>
          ),
        }
      : undefined;
  // Rework (ADR-0056): the reviewer names the run being sent back (latest by default) and may
  // cite evidence of the task, its runs or its pull requests; the next run gets both.
  const runsNewestFirst = d.runs.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  const citable = evidence.evidence
    .filter((e) => ['task', 'run', 'pull_request'].includes(e.subjectType))
    .slice(-20)
    .reverse();
  // ADR-0074: the next run may continue from an open pull request of this task, at the head shown.
  const prNumbers = new Map(evidence.pullRequests.map((pr) => [pr.id, pr.number]));
  const continuable = [...evidence.pullRequests]
    .filter((pr) => pr.state === 'open')
    .sort((a, b) => b.number - a.number);
  const reworkForm = (
    <>
      <p className="mt-0 text-muted-foreground">
        The task goes back to Ready. Its next run is given your note and the evidence you cite as
        feedback on what to fix.
      </p>
      <ActionForm
        id="move-rework"
        action={reworkTaskAction.bind(null, tenantId, taskId, d.task.version)}
        submit="Request rework"
        pending="Saving…"
        afterField={selectedRunBrief(
          `The task’s acceptance criteria now (version ${d.task.version}), which the next run is given`,
        )}
        fields={[
          ...(runsNewestFirst[0]
            ? ([
                {
                  kind: 'select',
                  name: 'reviewedRunId',
                  label: 'Run being sent back',
                  defaultValue: runsNewestFirst[0].id,
                  options: runsNewestFirst.map((r, i) => ({
                    value: r.id,
                    label: `${r.agentName}, ${when(r.createdAt)}${i === 0 ? ' (latest)' : ''}`,
                  })),
                },
              ] satisfies FieldSpec[])
            : []),
          {
            kind: 'textarea',
            name: 'reason',
            label: 'What to fix',
            help: 'Recorded in the task history and given to the next run as reviewer feedback.',
            required: true,
            maxLength: 2000,
          },
          ...(continuable[0]
            ? ([
                {
                  kind: 'select',
                  name: 'continueFrom',
                  label: 'Next run starts from',
                  defaultValue: `${continuable[0].id}:${continuable[0].headSha}`,
                  options: [
                    ...continuable.map((pr) => ({
                      value: `${pr.id}:${pr.headSha}`,
                      label: `Pull request #${pr.number} at ${pr.headSha.slice(0, 12)}: keep its changes and open a linked replacement`,
                    })),
                    { value: '', label: 'The default branch: start the work again' },
                  ],
                },
              ] satisfies FieldSpec[])
            : []),
          ...(citable.length
            ? ([
                {
                  kind: 'checkboxes',
                  name: 'evidenceIds',
                  label: 'Evidence to cite (optional)',
                  options: citable.map((e) => ({
                    value: e.id,
                    label: `${label(e.evidenceType.replace('_', ' '))} from ${e.origin}, ${when(e.observedAt)}`,
                  })),
                },
              ] satisfies FieldSpec[])
            : []),
        ]}
      />
    </>
  );
  // ADR-0080: the pull request the reviewer reviewed, at the head and CI read shown here. The
  // acceptance refuses it if either changed since; the default is the latest run's latest one.
  const prsNewestFirst = evidence.pullRequests.toSorted((a, b) => b.number - a.number);
  // Only the default run's own pull request is a valid default: the server refuses a pull request
  // of another run, so with none of its own the default is "I did not review a pull request".
  const defaultPr = prsNewestFirst.find((pr) => pr.runId === runsNewestFirst[0]?.id);
  const prChecksText = (pr: (typeof prsNewestFirst)[number]) =>
    pr.checksHeadSha === null
      ? 'checks not read'
      : pr.checksHeadSha !== pr.headSha
        ? `checks ${pr.checksStatus} for an earlier commit`
        : `checks ${pr.checksStatus}`;
  // Acceptance receipt (ADR-0073): the reviewer names the run accepted and the evidence that
  // informed the decision, or states that none did; the receipt freezes them with this version.
  const acceptForm = (
    <>
      <p className="mt-0 text-muted-foreground">
        Accept version {d.task.version} because the result meets the criteria. The receipt keeps
        this version, its criteria, your note, the run and evidence you select, and the pull request
        you reviewed at the head and CI result shown here. If either changes before you accept,
        nothing is accepted and you are told what changed.
      </p>
      <ActionForm
        id="move-accepted"
        action={transitionTaskAction.bind(null, tenantId, taskId, d.task.version)}
        submit="Accept work"
        pending="Saving…"
        afterField={selectedRunBrief(
          `Criteria being accepted: the task’s acceptance criteria now (version ${d.task.version})`,
        )}
        fields={[
          { kind: 'hidden', name: 'to', value: 'accepted' },
          ...(runsNewestFirst[0]
            ? ([
                {
                  kind: 'select',
                  name: 'reviewedRunId',
                  label: 'Run you reviewed',
                  defaultValue: runsNewestFirst[0].id,
                  options: [
                    ...runsNewestFirst.map((r, i) => ({
                      value: r.id,
                      label: `${r.agentName}, ${when(r.createdAt)}${i === 0 ? ' (latest)' : ''}`,
                    })),
                    { value: '', label: 'No specific run' },
                  ],
                },
              ] satisfies FieldSpec[])
            : []),
          ...(prsNewestFirst.length > 0
            ? ([
                {
                  kind: 'select',
                  name: 'reviewedPullRequest',
                  label: 'Pull request you reviewed',
                  defaultValue: defaultPr
                    ? `${defaultPr.id}:${defaultPr.headSha}:${defaultPr.checksObservationSha256}`
                    : 'none',
                  options: [
                    ...prsNewestFirst.map((pr) => ({
                      value: `${pr.id}:${pr.headSha}:${pr.checksObservationSha256}`,
                      label: `#${pr.number} at ${pr.headSha.slice(0, 12)}, ${prChecksText(pr)}${pr.state === 'open' ? '' : ` (${pr.state})`}`,
                    })),
                    { value: 'none', label: 'I did not review a pull request' },
                  ],
                },
              ] satisfies FieldSpec[])
            : []),
          {
            kind: 'textarea',
            name: 'reason',
            label: 'Why it meets the criteria',
            help: 'Recorded on the acceptance receipt and in the task history.',
            required: true,
            maxLength: 2000,
          },
          ...(citable.length
            ? ([
                {
                  kind: 'checkboxes',
                  name: 'evidenceIds',
                  label: 'Evidence that informed your decision',
                  options: citable.map((e) => ({
                    value: e.id,
                    label: `${label(e.evidenceType.replace('_', ' '))} from ${e.origin}, ${when(e.observedAt)}`,
                  })),
                },
              ] satisfies FieldSpec[])
            : []),
          {
            kind: 'checkbox',
            name: 'noEvidenceCited',
            label: 'No evidence informed this decision',
            help: citable.length
              ? 'Select evidence above, or confirm that you decided without it.'
              : 'Nothing is recorded for this task, its runs or its pull requests yet.',
            defaultChecked: citable.length === 0,
          },
          // ADR-0105: optionally, which of the cited evidence informed each criterion.
          ...(citable.length && d.task.acceptanceCriteria.length
            ? ([
                {
                  kind: 'checkbox',
                  name: 'criterionAssessments',
                  label: 'Record which evidence supports each criterion',
                  help: 'Tick the cited evidence under each criterion it informed; one record can support several. Criteria with nothing ticked are recorded as not assessed. Leave this off to record no criterion assessment.',
                },
                ...d.task.acceptanceCriteria.flatMap((c, i): FieldSpec[] => [
                  { kind: 'hidden', name: `criterionText-${i}`, value: c },
                  {
                    kind: 'checkboxes',
                    name: `criterion-${i}`,
                    label: `Criterion ${i + 1}: ${c}`,
                    options: citable.map((e) => ({
                      value: e.id,
                      label: `${label(e.evidenceType.replace('_', ' '))} from ${e.origin}, ${when(e.observedAt)}`,
                    })),
                  },
                ]),
              ] satisfies FieldSpec[])
            : []),
        ]}
      />
    </>
  );
  // Run intent (ADR-0056): one employee authorized in advance to start when dependencies clear.
  const intent = d.runIntent;
  const intentStartable = ['proposed', 'blocked', 'failed', 'ready'].includes(d.task.state);
  const showIntent = !closed && waitingOn.length > 0 && intentStartable;
  const intentFailedLater =
    !closed &&
    waitingOn.length === 0 &&
    intent?.status === 'failed' &&
    !d.runs.some((r) => intent.failedAt !== null && r.createdAt > intent.failedAt);
  // ADR-0174: the pending authorization a change or renewal replaces (active, or expired unused).
  const pendingIntent = intent?.status === 'active' || intent?.status === 'expired' ? intent : null;
  const renewing = intent?.status === 'expired';
  const intentForm = (
    <FormOverlay
      trigger={pendingIntent ? 'Change' : 'Authorize a start'}
      variant={pendingIntent ? 'outline' : 'default'}
      title={pendingIntent ? 'Change the authorization' : 'Start when dependencies clear'}
      description={`The run starts on your authority once everything this task waits for is accepted or cancelled. It is for version ${d.task.version}: any change to the task before then cancels the start.${pendingIntent ? ' The current terms are filled in; what you save replaces them.' : ''}`}
    >
      <ActionForm
        id="run-intent"
        action={setRunIntentAction.bind(null, tenantId, taskId, d.task.version)}
        submit={pendingIntent ? 'Save authorization' : 'Authorize start'}
        pending="Saving…"
        fields={[
          // ADR-0174: the pending authorization this form replaces, as shown (empty: none). A
          // teammate's replacement or cancellation in the meantime refuses the save (412).
          { kind: 'hidden', name: 'replacesIntentId', value: pendingIntent?.id ?? '' },
          {
            kind: 'select',
            name: 'agentId',
            label: 'AI employee',
            defaultValue: pendingIntent ? pendingIntent.agentId : (agents[0]?.id ?? ''),
            options: agents.map((a) => ({ value: a.id, label: `${a.name} (${a.roleTitle})` })),
          },
          {
            kind: 'select',
            name: 'expiresInDays',
            label: 'Authorization expires after',
            defaultValue: '3',
            options: [
              { value: '1', label: '1 day' },
              { value: '3', label: '3 days' },
              { value: '7', label: '7 days (the longest)' },
            ],
          },
          // ADR-0128/0174/0185: the repair, publish-gate and repository-change terms of a direct
          // start, for the run this authorizes; a change or renewal opens with the stored ones.
          ...intentTermFields(pendingIntent, d.task.repositoryId !== null),
        ]}
      >
        {/* ADR-0170: pin an earlier attempt's files for the run this authorizes. ADR-0180: a
            change or renewal opens with the pending authorization's own source selected. */}
        {d.task.repositoryId !== null &&
        (pendingIntent?.startFrom || d.runs.some((r) => r.endedAt !== null)) ? (
          <IntentSourcePicker
            tenantId={tenantId}
            taskId={taskId}
            stored={pendingIntent?.startFrom ?? null}
          />
        ) : null}
      </ActionForm>
    </FormOverlay>
  );
  // ADR-0190: Renew changes only the expiry; the API keeps the employee, files and every term.
  const renewForm = pendingIntent ? (
    <FormOverlay
      trigger="Renew"
      variant={renewing ? 'default' : 'outline'}
      title="Renew the authorization"
      description={`Only the expiry changes. ${renewalTerms(pendingIntent, d.task.repositoryId !== null).join(' ')} If any of this no longer holds, nothing is renewed and you are told what to change.`}
    >
      <ActionForm
        id="run-intent-renew"
        action={renewRunIntentAction.bind(null, tenantId, taskId, d.task.version)}
        submit="Renew authorization"
        pending="Renewing…"
        fields={[
          { kind: 'hidden', name: 'intentId', value: pendingIntent.id },
          {
            kind: 'select',
            name: 'expiresInDays',
            label: 'Authorization expires after',
            defaultValue: '3',
            options: [
              { value: '1', label: '1 day' },
              { value: '3', label: '3 days' },
              { value: '7', label: '7 days (the longest)' },
            ],
          },
        ]}
      />
    </FormOverlay>
  ) : null;
  // ADR-0112: requested rework whose replacement run has not started (a run refused at dispatch
  // never started). The run preview opens from the work queue (#start-run) on the employee of the
  // run that was sent back, unless the link names one.
  const rework =
    d.task.state === 'ready'
      ? d.transitions
          .filter((x) => x.fromState === 'in_review' && x.toState === 'ready')
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
      : undefined;
  const reworkPending =
    rework &&
    !d.runs.some((r) => r.feedbackTransitionId === rework.id && r.outcome !== 'dispatch_failed')
      ? rework
      : undefined;
  // ADR-0214: after a decision (accepted, or sent back for rework), the next task in this project
  // still waiting for review, so a reviewer moves on without returning to a list.
  const nextReview =
    d.task.state === 'accepted' || reworkPending
      ? paneTasks.find((x) => x.state === 'in_review' && x.id !== d.task.id)
      : undefined;
  const reworkAgent = reworkPending
    ? d.runs.find((r) => r.id === reworkPending.reviewedRunId)?.agentId
    : undefined;
  const firstAgent = preferredAgent ?? reworkAgent;
  // ADR-0166: a coding task with an ended attempt may start from an earlier attempt's files.
  const attemptsChoosable = d.task.repositoryId !== null && d.runs.some((r) => r.endedAt !== null);
  const startRun = (
    <FormOverlay
      openOnHash="start-run"
      trigger={
        <>
          <Play aria-hidden="true" />
          Start a run
        </>
      }
      variant="default"
      title="Start a run"
      description="The AI employee works within the company's execution policy. Its output stays unverified until a person reviews it."
    >
      <StartRunForm
        tenantId={tenantId}
        taskId={taskId}
        idempotencyKey={randomUUID()}
        attempts={attemptsChoosable}
        expectedRepositoryId={
          checkedRepo && /^[0-9a-f-]{36}$/i.test(checkedRepo) ? checkedRepo : d.task.repositoryId
        }
        agents={[
          ...agents.filter((a) => a.id === firstAgent),
          ...agents.filter((a) => a.id !== firstAgent),
        ].map((a) => ({ id: a.id, label: `${a.name} (${a.roleTitle})` }))}
      />
    </FormOverlay>
  );
  // ADR-0161: the latest attempt ended without a pull request: a fresh run may start from its
  // final files (offered only when the records show it is eligible; the start re-checks).
  // ADR-0175: a pinned attempt (from the checklist) is resolved instead of the latest one, and
  // only offered when it is still exactly what was shown; otherwise the page says why and offers
  // no substitute.
  const pin =
    pinnedRun && /^[0-9a-f-]{36}$/i.test(pinnedRun)
      ? { runId: pinnedRun, seq: Number(pinnedSeq), digest: pinnedDigest ?? '' }
      : null;
  const sourceRunId = pin ? pin.runId : lastRun?.endedAt ? lastRun.id : null;
  const fileSourceRes =
    write && d.task.state === 'ready' && !live && agents.length > 0 && sourceRunId
      ? await api(RunFileStart, `/v1/agent-runs/${encodeURIComponent(sourceRunId)}/file-start`, t)
      : null;
  const pinProblem = !pin
    ? null
    : !write
      ? null
      : d.task.state !== 'ready'
        ? `“${d.task.title}” is ${d.task.state.replace('_', ' ')} now, so no run can start from the attempt you chose.`
        : live
          ? 'A run is already working on this task, so no other run can start now.'
          : agents.length === 0
            ? `Nobody in ${company.name} can run it yet, so no run can start from it.`
            : !fileSourceRes?.ok || fileSourceRes.data.taskId !== taskId
              ? 'That attempt is not a run of this task.'
              : !fileSourceRes.data.source.eligible
                ? (fileSourceRes.data.source.refusal?.message ?? 'Its files cannot be used now.')
                : fileSourceRes.data.source.terminal?.seq !== pin.seq ||
                    fileSourceRes.data.source.manifestDigest !== pin.digest
                  ? 'Its recorded files are no longer the ones you were shown.'
                  : null;
  const fileSource =
    fileSourceRes?.ok && fileSourceRes.data.source.eligible && !(pin && pinProblem)
      ? fileSourceRes.data
      : null;
  // ADR-0175: a newer attempt than the one chosen is named, never silently used instead.
  const newerAttempt =
    pin && fileSource && lastRun && lastRun.id !== pin.runId ? lastRun : undefined;
  const startFromFiles = fileSource && (
    <FormOverlay
      openOnHash="start-from-files"
      trigger="Start from these files"
      variant="outline"
      title="Start from these files"
      description="A fresh run of this task starts at the attempt’s base commit with its final files applied. It gets its own tests, costs and review."
    >
      <StartRunForm
        tenantId={tenantId}
        taskId={taskId}
        idempotencyKey={randomUUID()}
        expectedRepositoryId={d.task.repositoryId}
        attempts={attemptsChoosable}
        startFrom={{
          runId: fileSource.runId,
          href: `/t/${tenantId}/run/${fileSource.runId}`,
          source: fileSource.source,
        }}
        agents={[
          ...agents.filter((a) => a.id === (pin ? preferredAgent : lastRun?.agentId)),
          ...agents.filter((a) => a.id !== (pin ? preferredAgent : lastRun?.agentId)),
        ].map((a) => ({ id: a.id, label: `${a.name} (${a.roleTitle})` }))}
      />
    </FormOverlay>
  );
  return (
    <>
      <RailPlace companyId={d.task.companyId} label={project.name} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link> ›{' '}
        {objective?.ok && (
          <>
            <Link href={`/t/${tenantId}/o/${objective.data.objective.id}`}>
              {objective.data.objective.title}
            </Link>{' '}
            ›{' '}
          </>
        )}
        <Link href={`/t/${tenantId}/p/${project.id}`}>{project.name}</Link> ›{' '}
        <span>{d.task.title}</span>
      </nav>
      <div className="pane-split">
        <div className="pane-record">
          {/* Panes: narrower than the list pane, where this task sits among its siblings. */}
          {paneTasks.length > 1 && (
            <p className="pane-pos">
              {paneTasks.findIndex((x) => x.id === d.task.id) + 1} of {paneTasks.length} in{' '}
              <Link href={`/t/${tenantId}/p/${project.id}`}>{project.name}</Link>
            </p>
          )}
          <PageHead
            title={d.task.title}
            meta={
              <>
                {stateTag(d.task.state)}
                <span className="text-foreground">
                  <span className="text-muted-foreground">Created by</span>{' '}
                  {personLabel(d.task.createdBy, people)}
                </span>
                <span className="text-foreground">
                  <span className="text-muted-foreground">Changed</span>{' '}
                  <span className="tabular-nums">{when(d.task.updatedAt)}</span>
                </span>
                <span title="Record version. Edits must start from the latest version.">
                  <Mono>v{d.task.version}</Mono>
                </span>
              </>
            }
            readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
            actions={
              editable && (
                <FormOverlay
                  kind="sheet"
                  trigger={
                    <>
                      <Pencil aria-hidden="true" />
                      Edit task
                    </>
                  }
                  title="Edit task"
                  description={`You are editing version ${d.task.version}. If someone saves first, you will see their version and keep what you typed.`}
                >
                  <ActionForm
                    id="task-edit"
                    action={updateTaskAction.bind(null, tenantId, taskId, d.task.version)}
                    submit="Save task"
                    pending="Saving…"
                    fields={[
                      {
                        kind: 'text',
                        name: 'title',
                        label: 'Title',
                        required: true,
                        maxLength: 300,
                        defaultValue: d.task.title,
                      },
                      {
                        kind: 'textarea',
                        name: 'description',
                        label: 'What needs doing',
                        maxLength: 10000,
                        defaultValue: d.task.description,
                      },
                      {
                        kind: 'textarea',
                        name: 'acceptanceCriteria',
                        label: 'Acceptance criteria',
                        help: 'One per line, up to 20. A reviewer checks the result against these before accepting.',
                        maxLength: 10000,
                        defaultValue: d.task.acceptanceCriteria.join('\n'),
                      },
                      ...(attachable
                        ? ([
                            {
                              kind: 'select',
                              name: 'repositoryId',
                              label: 'Repository to change',
                              defaultValue: d.task.repositoryId ?? '',
                              options: [
                                { value: '', label: 'None (no code changes)' },
                                ...ownedRepositories.map((r) => ({
                                  value: r.id,
                                  label: `${r.ownerName}/${r.repoName}${r.verificationStatus === 'verified' ? '' : ' (not verified)'}`,
                                })),
                              ],
                            },
                            {
                              kind: 'select',
                              name: 'designBriefId',
                              label: 'Design brief',
                              defaultValue: d.task.designBriefId ?? '',
                              options: [
                                { value: '', label: 'None' },
                                ...briefs.map((b) => ({ value: b.id, label: b.title })),
                              ],
                            },
                          ] satisfies FieldSpec[])
                        : []),
                    ]}
                  />
                  {!attachable && (
                    <p className="mt-4 mb-0 text-muted-foreground">
                      The repository and design brief are fixed: this task has already run.
                    </p>
                  )}
                </FormOverlay>
              )
            }
          />
          {nextReview && (
            <p className="next-review" role="status">
              Next waiting for review in {project.name}:{' '}
              <Link href={`/t/${tenantId}/task/${nextReview.id}`}>{nextReview.title}</Link>
            </p>
          )}

          {waitingOn.length > 0 && !closed && (
            <p className="notice">
              Waiting on{' '}
              {waitingOn.map((x) => `"${x.title}" (${x.state.replace('_', ' ')})`).join(', ')}. This
              task cannot become ready or run until those are accepted.
            </p>
          )}

          {showIntent && (
            <section
              id="handoff"
              aria-labelledby="intent-h"
              className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-3 border-l-2 border-border-strong py-1 pl-4"
            >
              <div className="min-w-60 flex-1">
                <h2 id="intent-h" className="m-0 text-sm font-medium">
                  Start when dependencies clear
                </h2>
                <p className="m-0 text-muted-foreground">
                  {intent?.status === 'active' ? (
                    <>
                      <span className="text-foreground">{intent.agentName}</span> starts as soon as
                      the dependencies clear. Authorized by {personLabel(intent.createdBy, people)}{' '}
                      for version {intent.taskVersion}, until{' '}
                      <span className="tabular-nums">{when(intent.expiresAt)}</span>. A change to
                      the task before then cancels the start.{' '}
                      {intent.testRepair
                        ? 'The run may repair one failing final test before it publishes.'
                        : 'A failing final test is not returned to the run for repair.'}{' '}
                      {/* ADR-0174: the recorded publish gate, a term of this authorization. */}
                      {intent.publishOnlyIfGreen
                        ? 'It publishes only if the final tests pass; otherwise nothing is written to the repository.'
                        : d.task.repositoryId
                          ? 'It publishes its draft whatever the final tests report.'
                          : null}{' '}
                      {/* ADR-0185: the recorded "repository change required" term. */}
                      {intent.repositoryChangeRequired
                        ? 'It must change the repository: a run that finishes without a change gets one correction, then fails instead of going to review.'
                        : d.task.repositoryId
                          ? 'A run that changes no file still goes to review.'
                          : null}
                      {intent.startFrom ? (
                        <span className="block">
                          Starts from the files of{' '}
                          <Link href={`/t/${tenantId}/run/${intent.startFrom.runId}`}>
                            run <Mono>{intent.startFrom.runId.slice(0, 8)}</Mono>
                          </Link>{' '}
                          at base commit <Mono>{intent.startFrom.baseSha.slice(0, 12)}</Mono>. If
                          they can no longer be used then, nothing starts.
                        </span>
                      ) : d.task.repositoryId ? (
                        <span className="block">Starts clean from the default branch.</span>
                      ) : null}
                    </>
                  ) : intent?.status === 'expired' ? (
                    <>
                      The authorization for {intent.agentName} expired on{' '}
                      <span className="tabular-nums">{when(intent.expiresAt)}</span> while the work
                      it waits for is still open, so nothing will start. Renew it with the same
                      terms, or change them, to start automatically.
                      {intent.publishOnlyIfGreen
                        ? ' It was to publish only if the final tests pass.'
                        : ''}
                      {intent.repositoryChangeRequired ? ' It required a repository change.' : ''}
                    </>
                  ) : intent?.status === 'failed' ? (
                    <>
                      {intent.agentName} did not start: {intent.failureReason}
                    </>
                  ) : (
                    'Choose an AI employee to start as soon as the work this task waits for is accepted. Nothing starts until then.'
                  )}
                </p>
              </div>
              {write && (
                <div className="flex flex-wrap gap-2">
                  {renewForm}
                  {agents.length > 0 ? (
                    intentForm
                  ) : (
                    <Link
                      href={`/t/${tenantId}/c/${company.id}/agents`}
                      className={buttonVariants({ variant: 'outline', size: 'lg' })}
                    >
                      Add or resume an AI employee
                    </Link>
                  )}
                  {intent?.status === 'active' || intent?.status === 'expired' ? (
                    <ActionForm
                      id="run-intent-cancel"
                      action={cancelRunIntentAction.bind(null, tenantId, taskId)}
                      submit="Cancel start"
                      pending="Cancelling…"
                      destructive
                      confirm={{
                        title: 'Cancel the authorized start?',
                        description: `${intent.agentName} will not start when the dependencies clear.`,
                        action: 'Cancel start',
                      }}
                      fields={[]}
                    />
                  ) : null}
                </div>
              )}
            </section>
          )}
          {/* ADR-0175: the attempt chosen to continue from no longer resolves as shown: say why and
          start nothing, rather than open a clean start or a newer attempt in its place. */}
          {pin && pinProblem && (
            <div id="start-from-files" role="alert" className="notice error mb-5">
              <p className="m-0 font-medium">The attempt you chose cannot be continued from now</p>
              <p className="m-0 mt-1 break-words">
                {pinProblem} Nothing was started.{' '}
                <Link href={`/t/${tenantId}/run/${pin.runId}`}>Open the attempt</Link> to see what
                it recorded, or choose how to go on below.
              </p>
            </div>
          )}
          {intentFailedLater && intent && (
            <p id="handoff" className="notice">
              The start authorized in advance for {intent.agentName} did not happen:{' '}
              {intent.failureReason}
            </p>
          )}

          {write && d.task.state === 'ready' && !live && (
            <MandateStart tenantId={tenantId} taskId={taskId} agents={agents} />
          )}
          {d.task.repositoryId && (
            <p className="m-0 mb-3 text-[13px]">
              <Link href={`/t/${tenantId}/task/${taskId}/comparisons`}>Compare two attempts</Link>
            </p>
          )}

          {write && moves.length > 0 && (
            <section
              id="start-run"
              aria-labelledby="decide-h"
              className={`mb-5 flex flex-wrap items-center gap-x-4 gap-y-3 border-l-2 py-1 pl-4 ${failed ? 'border-destructive' : blocked ? 'border-warning' : 'border-border-strong'}`}
            >
              <div className="min-w-60 flex-1">
                <h2 id="decide-h" className="m-0 flex items-start gap-1.5 text-sm font-medium">
                  {failed && (
                    <CircleX
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-destructive"
                    />
                  )}
                  {blocked && (
                    <TriangleAlert
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-warning"
                    />
                  )}
                  {d.task.state === 'in_review'
                    ? 'This task is waiting for review'
                    : d.task.state === 'failed'
                      ? lastRun?.failureReason
                        ? runFailureText(lastRun.failureReason).replace(/\.$/, '')
                        : 'The last run failed'
                      : d.task.state === 'ready' && !live && agents.length === 0
                        ? 'No active AI employee'
                        : `This task is ${label(d.task.state.replace('_', ' ')).toLowerCase()}`}
                </h2>
                <p className="m-0 text-muted-foreground">
                  {d.task.state === 'in_review'
                    ? `An agent finished the work. It stays unverified until a person checks it against the acceptance criteria.${d.reviewBasis === 'sole_reviewer' ? ' Nobody else here may review work, so you review your own task.' : ''}`
                    : d.task.state === 'proposed'
                      ? 'Mark it ready once scope and criteria are agreed; an agent can work on it then.'
                      : d.task.state === 'ready' && live
                        ? 'A run is working on this task now.'
                        : d.task.state === 'ready' && agents.length === 0
                          ? `This task is ready, but nobody in ${company.name} can run it yet.`
                          : d.task.state === 'ready' && reworkPending
                            ? 'Changes were requested. The next run is given the reviewer’s note and cited evidence; start it when you are ready.'
                            : d.task.state === 'ready'
                              ? 'Start a run to have an AI employee work on it, or choose what happens next.'
                              : d.task.state === 'failed'
                                ? null
                                : 'Choose what happens next. The decision and its reason go into the history.'}
                  {d.task.state === 'failed' && (
                    <>
                      {lastRun && (
                        <>
                          <Link href={`/t/${tenantId}/run/${lastRun.id}`}>Open the run</Link> to see
                          what happened.{' '}
                        </>
                      )}
                      Retry returns the task to Ready.
                    </>
                  )}
                </p>
                {fileSource && !pin && (
                  <p className="mt-1 mb-0 text-muted-foreground">
                    The <Link href={`/t/${tenantId}/run/${fileSource.runId}`}>last attempt</Link>{' '}
                    ended with {fileSource.source.files.length} changed{' '}
                    {fileSource.source.files.length === 1 ? 'file' : 'files'} and no pull request.
                    Start from these files to keep them, or start a clean run.
                  </p>
                )}
                {fileSource && pin && (
                  <p className="mt-1 mb-0 text-muted-foreground">
                    Continuing from the{' '}
                    <Link href={`/t/${tenantId}/run/${fileSource.runId}`}>attempt you chose</Link>,
                    with its {fileSource.source.files.length} recorded{' '}
                    {fileSource.source.files.length === 1 ? 'file' : 'files'}. Confirm the run in
                    Start from these files; it checks them again.
                    {newerAttempt && (
                      <>
                        {' '}
                        A <Link href={`/t/${tenantId}/run/${newerAttempt.id}`}>
                          newer attempt
                        </Link>{' '}
                        exists; it is not used unless you choose it.
                      </>
                    )}
                  </p>
                )}
                {d.task.state === 'in_review' && !mayReview && (
                  <p className="mt-1 mb-0 text-muted-foreground">{whoReviews}</p>
                )}
                {reworkPending && (
                  <p className="mt-1 mb-0 break-words">
                    <span className="text-muted-foreground">
                      {personLabel(reworkPending.actorId, people)} asked:
                    </span>{' '}
                    “{reworkPending.reason}”
                  </p>
                )}
                {lastRun && reviewBrief && !reviewBrief.captured && (
                  <p className="mt-1 mb-0 text-muted-foreground">
                    The latest run was queued before briefs were fixed per run; check its work
                    against the criteria as they are now.
                  </p>
                )}
                {lastRun && reviewBrief && reviewBrief.changes.length > 0 && (
                  <p className="mt-1 mb-0 text-warning" role="note">
                    Changed since the latest run was queued: {briefChangeText(reviewBrief.changes)}.{' '}
                    <Link href={`/t/${tenantId}/run/${lastRun.id}#brief-h`}>
                      See the brief it worked from
                    </Link>
                    .
                  </p>
                )}
                {lastRun && reviewKnowledge && reviewKnowledge.total > 0 && (
                  <p className="mt-1 mb-0 text-warning" role="note" data-knowledge-changed-notice>
                    Knowledge changed since this run: {reviewKnowledge.total}{' '}
                    {reviewKnowledge.total === 1 ? 'version' : 'versions'} it received{' '}
                    {reviewKnowledge.total === 1 ? 'was' : 'were'} corrected after it retrieved{' '}
                    {reviewKnowledge.total === 1 ? 'it' : 'them'}. Accept work and Request rework
                    list each version and correction.
                  </p>
                )}
                {reviewBriefRes && !reviewBriefRes.ok && (
                  <p className="mt-1 mb-0 text-muted-foreground">
                    Whether the task changed since the latest run was queued could not be checked.
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {d.task.state === 'ready' &&
                  (live ? (
                    <Link
                      href={`/t/${tenantId}/run/${live.id}`}
                      className={buttonVariants({ variant: 'default', size: 'lg' })}
                    >
                      Open the run
                    </Link>
                  ) : agents.length > 0 ? (
                    <>
                      {startRun}
                      {startFromFiles}
                    </>
                  ) : (
                    <Link
                      href={`/t/${tenantId}/c/${company.id}/agents`}
                      className={buttonVariants({ variant: 'default', size: 'lg' })}
                    >
                      Add or resume an AI employee
                    </Link>
                  ))}
                {offered.map((m, i) =>
                  d.task.state === 'in_review' ? null : (
                    <FormOverlay
                      key={m.to}
                      trigger={m.short}
                      variant={
                        m.to === 'cancelled'
                          ? 'destructive'
                          : i === 0 && d.task.state !== 'ready'
                            ? 'default'
                            : 'outline'
                      }
                      title={m.short}
                      description={
                        m.to === 'cancelled'
                          ? `Work on “${d.task.title}” stops. A cancelled task cannot be reopened.`
                          : m.label
                      }
                    >
                      <ActionForm
                        id={`move-${m.to}`}
                        action={transitionTaskAction.bind(null, tenantId, taskId, d.task.version)}
                        submit={m.short}
                        pending="Saving…"
                        destructive={m.to === 'cancelled'}
                        {...(m.to === 'cancelled' ? { cancelLabel: 'Keep task' } : {})}
                        fields={[
                          { kind: 'hidden', name: 'to', value: m.to },
                          {
                            kind: 'textarea',
                            name: 'reason',
                            label: 'Reason',
                            help: 'Recorded in the task history.',
                            required: true,
                            maxLength: 2000,
                          },
                        ]}
                      />
                    </FormOverlay>
                  ),
                )}
              </div>
              {reviewing && (
                <div className="review-check basis-full">
                  <div>
                    <h3 className="m-0 text-sm font-medium">
                      Check against the criteria (version {d.task.version})
                    </h3>
                    {d.task.acceptanceCriteria.length ? (
                      <ol className="m-0 mt-1 list-decimal pl-5">
                        {d.task.acceptanceCriteria.map((c, i) => (
                          <li
                            key={`${i}-${c}`}
                            id={`criterion-${i}`}
                            tabIndex={-1}
                            aria-current={!readerReceipt && readerPos === i ? 'true' : undefined}
                          >
                            <FocusOnHash key={crit ?? 'none'} id={`criterion-${i}`} />
                            {c}
                            <Link
                              className="block text-[13px]"
                              href={`${here}?crit=${i}#criterion-reader`}
                            >
                              Inspect evidence
                              <span className="sr-only"> for criterion {i + 1}</span>
                            </Link>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="m-0 mt-1 text-muted-foreground">
                        None recorded; judge the work against the description.
                      </p>
                    )}
                  </div>
                  <div>
                    <h3 className="m-0 text-sm font-medium">What was produced</h3>
                    <ul className="m-0 mt-1 grid list-none gap-1 p-0">
                      {lastRun ? (
                        <li>
                          <Link href={`/t/${tenantId}/run/${lastRun.id}`}>
                            Run by {lastRun.agentName}
                          </Link>
                          , {label(lastRun.state.replace(/_/g, ' ')).toLowerCase()},{' '}
                          {when(lastRun.createdAt)}
                          {d.runs.length > 1 && (
                            <>
                              {' '}
                              (<Link href={`${here}?tab=runs`}>all {d.runs.length} runs</Link>)
                            </>
                          )}
                        </li>
                      ) : (
                        <li className="text-muted-foreground">No run recorded.</li>
                      )}
                      {prsNewestFirst.slice(0, 3).map((pr) => (
                        <li key={pr.id}>
                          <a href={pr.url} target="_blank" rel="noreferrer">
                            Pull request #{pr.number}
                          </a>
                          , {prChecksText(pr)}
                          {pr.state === 'open' ? '' : ` (${pr.state})`}
                        </li>
                      ))}
                      <li>
                        {citable.length ? (
                          <Link href={`${here}?tab=evidence`}>
                            {citable.length} evidence {citable.length === 1 ? 'record' : 'records'}
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">No recorded evidence.</span>
                        )}
                      </li>
                    </ul>
                  </div>
                  {!readerReceipt &&
                    readerPos !== null &&
                    readerPos < d.task.acceptanceCriteria.length && (
                      <CriterionEvidenceReader
                        tenantId={tenantId}
                        taskId={taskId}
                        here={here}
                        address={{ kind: 'live', taskVersion: d.task.version }}
                        position={readerPos}
                        criterion={d.task.acceptanceCriteria[readerPos] ?? ''}
                        evidenceId={readerEv}
                        derivativePage={derivativePage}
                        projectId={d.task.projectId}
                        choices={citable.map((e) => ({
                          id: e.id,
                          evidenceType: e.evidenceType,
                          origin: e.origin,
                          observedAt: e.observedAt,
                        }))}
                      />
                    )}
                  <div className="basis-full">
                    <DecisionChoice
                      choices={[
                        { key: 'accepted', label: 'Accept work', primary: true, body: acceptForm },
                        { key: 'rework', label: 'Request rework', body: reworkForm },
                      ]}
                    />
                  </div>
                </div>
              )}
            </section>
          )}

          <ReviewQuestions
            tenantId={tenantId}
            taskId={taskId}
            list={questions}
            people={people}
            runs={d.runs}
            evidence={evidence.evidence}
          />

          <TabNav
            label="Task sections"
            current={tab}
            href={(k) => (k === 'overview' ? here : `${here}?tab=${k}`)}
            tabs={[
              { key: 'overview', text: 'Overview' },
              { key: 'runs', text: 'Runs', count: d.runs.length },
              {
                key: 'dependencies',
                text: 'Dependencies',
                count: d.dependsOn.length + d.blocks.length,
              },
              { key: 'evidence', text: 'Evidence', count: d.outcome.evidenceCount },
              { key: 'history', text: 'History' },
            ]}
          />

          {tab === 'overview' && (
            <div className="record-doc">
              <aside className="record-props" aria-label="Responsibility and details">
                {/* ADR-0181: the accepted work and knowledge correction a follow-up task reviews. */}
                {/* ADR-0192: who agreed to move this task forward. */}
                <TaskCoordinatorSection
                  tenantId={tenantId}
                  taskId={taskId}
                  meId={people.me.id}
                  quiet={reviewing}
                />
                <Section
                  id="details-h"
                  title="Details"
                  action={
                    write &&
                    !closed && (
                      <FormOverlay
                        trigger={
                          stranded && assignment.mayReassign ? 'Reassign review' : 'Change reviewer'
                        }
                        size="sm"
                        title="Reviewer"
                        description="When a reviewer is named, only that person can accept the task. Once named, only the reviewer or an owner/admin can hand the review to someone else. Members cannot name themselves."
                      >
                        <ActionForm
                          id="reviewer-form"
                          action={setReviewerAction.bind(null, tenantId, taskId, d.task.version)}
                          submit="Save reviewer"
                          pending="Saving…"
                          fields={personFields(
                            'reviewerUserId',
                            'Reviewer',
                            people,
                            d.task.reviewerUserId,
                            {
                              noneLabel: 'No named reviewer',
                              excludeSelf: !canSelfReview(tenant.role),
                              only: reviewerIds,
                            },
                          )}
                        />
                      </FormOverlay>
                    )
                  }
                >
                  <dl className="kv px-4 py-3">
                    <dt>Outcome</dt>
                    <dd>
                      <strong>{OUTCOME_TEXT[d.outcome.status]}</strong>
                      {d.outcome.decidedAt && d.outcome.decidedBy && (
                        <>
                          {' '}
                          by{' '}
                          {d.outcome.decidedByType === 'agent'
                            ? 'an agent run'
                            : personLabel(d.outcome.decidedBy, people)}{' '}
                          on {when(d.outcome.decidedAt)}: “{d.outcome.reason}”
                        </>
                      )}
                      .{' '}
                      {d.outcome.evidenceCount === 0
                        ? 'No recorded evidence backs this task.'
                        : `${d.outcome.evidenceCount} evidence record${d.outcome.evidenceCount === 1 ? '' : 's'} recorded.`}
                    </dd>
                    <dt>Reviewer</dt>
                    <dd id="reviewer">
                      {d.task.reviewerUserId
                        ? personLabel(d.task.reviewerUserId, people)
                        : 'Anyone who may review'}
                      {stranded && (
                        <span className="mt-1 flex items-start gap-1.5">
                          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                          <span>
                            <strong className="font-medium">Cannot decide this review.</strong>{' '}
                            {assignment.detail}{' '}
                            {assignment.mayReassign
                              ? 'Reassign it to someone who may accept work.'
                              : 'An owner or admin must reassign the review.'}
                          </span>
                        </span>
                      )}
                    </dd>
                    <dt>Source</dt>
                    <dd>
                      {label(SOURCE_TEXT[d.task.source] ?? d.task.source)}
                      {d.task.sourceRef ? (
                        <>
                          {' '}
                          (<span className="digest">{d.task.sourceRef}</span>)
                        </>
                      ) : null}
                    </dd>
                  </dl>
                </Section>
              </aside>

              <div className="grid min-w-0 content-start gap-5">
                <Section id="desc-h" title="What needs doing">
                  <div className="px-4 py-3">
                    {d.task.description ? (
                      <p className="m-0 whitespace-pre-wrap">{d.task.description}</p>
                    ) : (
                      <p className="m-0 text-muted-foreground">No description.</p>
                    )}
                  </div>
                </Section>
                {!reviewing && (
                  <Section id="criteria-h" title="Acceptance criteria">
                    <div className="px-4 py-3">
                      {d.task.acceptanceCriteria.length ? (
                        <ol className="m-0 list-decimal pl-5">
                          {d.task.acceptanceCriteria.map((c) => (
                            <li key={c}>{c}</li>
                          ))}
                        </ol>
                      ) : (
                        <p className="m-0 text-muted-foreground">None recorded.</p>
                      )}
                    </div>
                  </Section>
                )}
                <KnowledgeOriginSection tenantId={tenantId} taskId={taskId} people={people} />
                <FolderSourceSection
                  tenantId={tenantId}
                  taskId={taskId}
                  projectId={d.task.projectId}
                />
                {d.acceptance && (
                  <AcceptanceReceiptSection
                    tenantId={tenantId}
                    receipt={d.acceptance}
                    runs={d.runs}
                    people={people}
                    inspectFrom={here}
                    focusKey={crit ?? 'none'}
                  >
                    {d.acceptance.kind === 'recorded' &&
                      readerReceipt === d.acceptance.transitionId &&
                      readerPos !== null &&
                      d.acceptance.acceptanceCriteria &&
                      readerPos < d.acceptance.acceptanceCriteria.length && (
                        <>
                          <CriterionEvidenceReader
                            tenantId={tenantId}
                            taskId={taskId}
                            here={here}
                            address={{
                              kind: 'recorded',
                              transitionId: d.acceptance.transitionId,
                            }}
                            position={readerPos}
                            criterion={d.acceptance.acceptanceCriteria[readerPos] ?? ''}
                            evidenceId={readerEv}
                            derivativePage={derivativePage}
                            projectId={d.task.projectId}
                            choices={d.acceptance.evidence
                              .filter((e) =>
                                d.acceptance?.criterionAssessments
                                  ?.find((a) => a.position === readerPos)
                                  ?.evidenceIds.includes(e.evidenceId),
                              )
                              .map((e) => ({
                                id: e.evidenceId,
                                evidenceType: e.evidenceType,
                                origin: e.origin,
                                observedAt: e.observedAt,
                              }))}
                          />
                        </>
                      )}
                  </AcceptanceReceiptSection>
                )}
              </div>
            </div>
          )}

          {tab === 'runs' && (
            <TaskSkills
              tenantId={tenantId}
              taskId={taskId}
              agentId={firstAgent ?? agents[0]?.id}
              agentName={agents.find((a) => a.id === (firstAgent ?? agents[0]?.id))?.name ?? ''}
              write={write}
            />
          )}
          {tab === 'runs' && (
            <Section id="runs-h" title="Agent runs" count={d.runs.length}>
              {d.runs.length === 0 ? (
                <p className="m-0 px-4 py-5 text-muted-foreground">
                  No runs yet.{' '}
                  {d.task.state === 'proposed'
                    ? 'Mark the task ready before an agent can work on it.'
                    : write && d.task.state === 'ready' && agents.length === 0
                      ? 'Add an AI employee to this company to run tasks.'
                      : ''}
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">AI employee</TableHead>
                      <TableHead>Started</TableHead>
                      <TableHead>Result</TableHead>
                      <TableHead className="pr-4">Outcome</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {d.runs.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell className="pl-4 font-medium">
                          <Link href={`/t/${tenantId}/run/${r.id}`}>
                            {r.agentName}
                            <span className="sr-only">, run of {when(r.createdAt)}</span>
                          </Link>
                        </TableCell>
                        <TableCell>
                          <span className="tabular-nums">{when(r.createdAt)}</span>
                        </TableCell>
                        <TableCell>{stateTag(r.state)}</TableCell>
                        <TableCell className="pr-4 text-muted-foreground">
                          {r.outcome ? label(r.outcome.replace('_', ' ')) : ''}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Section>
          )}

          {tab === 'dependencies' && (
            <div className="grid gap-5 md:grid-cols-2">
              <Section
                id="waits-h"
                title="Waits for"
                count={d.dependsOn.length}
                action={
                  write &&
                  !closed && (
                    <FormOverlay
                      trigger="Add a dependency"
                      size="sm"
                      title="Add a dependency"
                      description="This task will wait until the task you choose is accepted. Any project of this company can be searched."
                    >
                      <DependencyPicker tenantId={tenantId} taskId={taskId} />
                    </FormOverlay>
                  )
                }
              >
                {d.dependsOn.length === 0 ? (
                  <p className="m-0 px-4 py-5 text-muted-foreground">
                    Nothing. This task does not wait on other work.
                  </p>
                ) : (
                  <ul className="m-0 list-none divide-y p-0">
                    {d.dependsOn.map((x) => (
                      <li
                        key={x.taskId}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2"
                      >
                        <span className="min-w-40 flex-1">
                          <Link className="font-medium" href={`/t/${tenantId}/task/${x.taskId}`}>
                            {x.title}
                          </Link>
                          <span className="block text-muted-foreground">“{x.reason}”</span>
                          {!d.blockingTaskIds.includes(x.taskId) &&
                            x.state !== 'accepted' &&
                            x.state !== 'cancelled' && (
                              <span className="block text-muted-foreground">
                                No longer holds this task: its capability was delivered.
                              </span>
                            )}
                        </span>
                        {stateTag(x.state)}
                        {write && (
                          <ActionForm
                            id={`undep-${x.taskId}`}
                            action={removeDependencyAction.bind(null, tenantId, taskId, x.taskId)}
                            submit="Remove"
                            pending="Removing…"
                            destructive
                            confirm={{
                              title: 'Remove this dependency?',
                              description: `This task will no longer wait for “${x.title}”.`,
                              action: 'Remove dependency',
                            }}
                            fields={[]}
                          />
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
              <Section id="blocks-h" title="Blocks" count={d.blocks.length}>
                {d.blocks.length === 0 ? (
                  <p className="m-0 px-4 py-5 text-muted-foreground">
                    No other task waits for this one.
                  </p>
                ) : (
                  <ul className="m-0 list-none divide-y p-0">
                    {d.blocks.map((x) => (
                      <li
                        key={x.taskId}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2"
                      >
                        <span className="min-w-40 flex-1">
                          <Link className="font-medium" href={`/t/${tenantId}/task/${x.taskId}`}>
                            {x.title}
                          </Link>
                          <span className="block text-muted-foreground">“{x.reason}”</span>
                        </span>
                        {stateTag(x.state)}
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            </div>
          )}

          {tab === 'evidence' && (
            <>
              <TrackerSection
                tenantId={tenantId}
                taskId={taskId}
                link={link}
                conflicts={conflicts}
                repositories={repositories}
                write={write}
                resolve={canManageCompanies(tenant.role)}
              />

              <Section id="evidence-h" title="Evidence">
                <div className="px-4 py-3">
                  <p className="coverage">
                    Links to the real sources behind this task. Anything not listed here has not
                    been verified.
                  </p>
                  <dl className="kv">
                    <dt>Repository</dt>
                    <dd>
                      {evidence.repository ? (
                        <>
                          <a href={evidence.repository.sourceUri} rel="noreferrer noopener">
                            {evidence.repository.ownerName}/{evidence.repository.repoName}
                          </a>{' '}
                          ({evidence.repository.verificationStatus})
                        </>
                      ) : (
                        'None'
                      )}
                    </dd>
                    <dt>Design</dt>
                    <dd>
                      {evidence.designBrief ? (
                        <>
                          <Link href={`/t/${tenantId}/design/${evidence.designBrief.id}`}>
                            {evidence.designBrief.title}
                          </Link>
                          {evidence.approvedConcept
                            ? `, approved concept "${evidence.approvedConcept.title}"`
                            : ', no approved concept yet'}
                        </>
                      ) : (
                        'None'
                      )}
                    </dd>
                  </dl>
                  {evidence.pullRequests.map((pr) => (
                    <div key={pr.id} id={`pr-${pr.id}`} className="conn">
                      <h3>
                        <a href={pr.url} rel="noreferrer noopener">
                          Pull request #{pr.number}
                        </a>
                        : {pr.state}
                      </h3>
                      {pr.continuesPullRequestId && prNumbers.has(pr.continuesPullRequestId) && (
                        <p className="m-0 text-muted-foreground">
                          Replaces pull request #{prNumbers.get(pr.continuesPullRequestId)}: a
                          rework run continued its reviewed head. Both keep their own review.
                        </p>
                      )}
                      <dl className="kv">
                        <dt>Branch</dt>
                        <dd>
                          <code>{pr.headBranch}</code> into <code>{pr.baseBranch}</code> at{' '}
                          <span className="digest">{pr.headSha.slice(0, 12)}</span>
                        </dd>
                        <dt>Checks</dt>
                        <dd>
                          <ChecksSummary
                            status={pr.checksStatus}
                            completeness={pr.checksCompleteness}
                            runs={pr.checks.length}
                            total={pr.checksTotal}
                            checksHeadSha={pr.checksHeadSha}
                            headSha={pr.headSha}
                          />
                          {pr.checks.length > 0 && (
                            <details className="mt-1">
                              <summary className="cursor-pointer text-muted-foreground">
                                {pr.checks.length} check run{pr.checks.length === 1 ? '' : 's'} read
                              </summary>
                              <ul className="m-0 mt-1 list-none p-0">
                                {pr.checks.map((c, i) => (
                                  <li key={c.id ?? `${c.name}-${i}`}>
                                    {c.name}: {c.conclusion ?? c.status}
                                  </li>
                                ))}
                              </ul>
                            </details>
                          )}
                        </dd>
                        <dt>Read from GitHub</dt>
                        <dd>
                          {when(pr.observedAt)}
                          {pr.needsRefresh ? '. GitHub reported a change since then.' : ''}
                        </dd>
                      </dl>
                      {write && (
                        <ActionForm
                          id={`pr-${pr.id}`}
                          action={refreshPullRequestAction.bind(null, tenantId, taskId, pr.id)}
                          submit="Refresh from GitHub"
                          pending="Reading GitHub…"
                          fields={[]}
                        />
                      )}
                      {write && pr.state === 'open' && (
                        <ActionForm
                          id={`merge-${pr.id}`}
                          action={requestMergeAction.bind(
                            null,
                            tenantId,
                            d.task.companyId,
                            pr.id,
                            pr.headSha,
                          )}
                          submit="Ask for merge approval"
                          pending="Requesting…"
                          idempotencyKey={randomUUID()}
                          fields={[
                            {
                              kind: 'textarea',
                              name: 'reason',
                              label: `Why #${pr.number} is ready to merge at ${pr.headSha.slice(0, 12)}`,
                              help: 'Merging needs the approvals the company policy requires; you cannot approve your own request.',
                              maxLength: 2000,
                            },
                          ]}
                        />
                      )}
                      <PullRequestImpact
                        tenantId={tenantId}
                        taskId={taskId}
                        pullRequest={pr}
                        write={write}
                      />
                    </div>
                  ))}
                  {evidence.evidence.length > 0 && (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">Evidence</th>
                            <th scope="col">Source</th>
                            <th scope="col">Digest</th>
                            <th scope="col">Observed</th>
                          </tr>
                        </thead>
                        <tbody>
                          {evidence.evidence.map((e) => (
                            <tr key={e.id}>
                              <td>
                                {e.evidenceType.replace('_', ' ')}
                                {e.evidenceType === 'ci_check' && (
                                  <span className="block text-muted-foreground">
                                    {ciEvidenceCoverage(e.summary)}
                                  </span>
                                )}
                              </td>
                              <td>
                                {e.artifactUri?.startsWith('https://') ? (
                                  <a href={e.artifactUri} rel="noreferrer noopener">
                                    {e.origin}
                                  </a>
                                ) : e.artifactUri?.startsWith('artifact:') ? (
                                  <a href={`/artifact/${tenantId}/${e.artifactUri.slice(9)}`}>
                                    {e.origin} log
                                  </a>
                                ) : (
                                  e.origin
                                )}
                              </td>
                              <td className="digest">
                                {e.contentSha256 ? `${e.contentSha256.slice(0, 15)}…` : ''}
                              </td>
                              <td>{when(e.observedAt)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </Section>
            </>
          )}

          {tab === 'history' && (
            <div className="grid gap-5">
              <Section id="history-h" title="History">
                <div className="px-4 py-3">
                  {d.transitions.length === 0 ? (
                    <p className="m-0 text-muted-foreground">
                      Created {when(d.task.createdAt)}. No changes yet.
                    </p>
                  ) : (
                    <ol className="m-0 list-decimal pl-5">
                      {d.transitions.map((x) => (
                        <li key={x.id} id={`transition-${x.id}`}>
                          <span className="tabular-nums">{when(x.createdAt)}</span>:{' '}
                          {label(x.fromState.replace('_', ' '))} to {x.toState.replace('_', ' ')} by{' '}
                          {x.actorType === 'agent' ? 'an agent run' : 'a person'}, “{x.reason}”
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </Section>
              <ReviewQuestionHistory
                tenantId={tenantId}
                taskId={taskId}
                list={questions}
                people={people}
                runs={d.runs}
                evidence={evidence.evidence}
              />
            </div>
          )}
        </div>
        <ListPane
          label={`Tasks in ${project.name}`}
          title={project.name}
          href={`/t/${tenantId}/p/${project.id}`}
          count={paneTasks.length}
          groups={paneGroups}
          currentId={d.task.id}
        />
      </div>
    </>
  );
}
