import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { ListPane } from '@/components/list-pane';
import { elapsed } from '@/components/time';
import { buttonVariants } from '@/components/ui/button';
import { Fragment } from 'react';
import { runFailureText } from '@/components/messages';
import {
  AgentRun,
  Company,
  ObjectiveDetail,
  Project,
  RunEventList,
  RunEvidence,
  RunFilesWritten,
  RunLeaseAttempts,
  type RunEventPlace,
  RunAbandonmentReview,
  RunContinuation,
  RunOutcomeCheck,
  RunBrief,
  RunReviewFeedback,
  type ReviewFeedback,
  TaskDetail,
} from '@aicos/contracts';
import { RunReviews } from './run-reviews';
import { RunMandatePanel } from './run-mandate';
import { RunAdmissionSection } from './run-admission';
import { ProposeReflection } from '@/components/knowledge-quarantine';
import type { z } from 'zod';
import { personLabel } from '@/components/person';
import { TriangleAlert } from 'lucide-react';
import { label, usd, when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge, Strip } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { LiveRefresh } from '@/components/live-refresh';
import { RailPlace } from '@/components/rail';
import { RunOutcomeCheckNote } from '@/components/run-outcome-check';
import { RunAbandonPanel } from '@/components/run-abandon';
import { RunBriefSection } from '@/components/run-brief';
import { FilesWrittenSection } from '@/components/run-files';
import { LeaseAttemptsSection } from '@/components/run-lease-attempts';
import { RunFileStartSection } from '@/components/run-file-start';
import { RunPublicationCheckSection } from '@/components/run-publication-check';
import { KnowledgeReceivedSection, receiptCursor } from '@/components/knowledge-receipts';
import { WebRetrievalSection } from '@/components/web-retrieval';
import { cancelRunAction } from '@/app/runtime-actions';
import { api } from '@/server/api';
import { RunSkills } from '@/app/t/[tenantId]/c/[companyId]/agents/skills/run-skills';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): whose run it is; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; runId: string }>;
}): Promise<Metadata> {
  const { tenantId, runId } = await params;
  // ponytail: a second read of the run per request; share it with the page if it shows up in
  // timings.
  const r = await api(AgentRun, `/v1/agent-runs/${encodeURIComponent(runId)}`, { tenantId });
  return { title: r.ok ? `Run by ${r.data.agentName}: ${r.data.taskTitle}` : 'Agent run' };
}

export const dynamic = 'force-dynamic';

const EVENT_TEXT: Record<string, string> = {
  RUN_QUEUED: 'Queued',
  RUN_STARTED: 'Started',
  MODEL_REQUESTED: 'Asked the model',
  MODEL_COMPLETED: 'Model answered',
  MODEL_FAILED: 'Model call failed',
  MODEL_FALLBACK: 'Fell back to another model',
  TOOL_REQUESTED: 'Requested a tool',
  TOOL_ALLOWED: 'Tool allowed by policy',
  TOOL_REJECTED: 'Tool refused by policy',
  TOOL_SUCCEEDED: 'Tool finished',
  TOOL_FAILED: 'Tool failed',
  BUDGET_EXHAUSTED: 'Stopped: limit reached',
  RUN_CANCELLED: 'Cancelled',
  RUN_FAILED: 'Failed',
  RUN_COMPLETED: 'Finished (awaiting review)',
  WORKSPACE_PREPARED: 'Prepared the working copy',
  SANDBOX_EXECUTED: 'Ran tests in the sandbox',
  PR_OPENED: 'Opened a pull request',
  TEST_REPAIR_REQUESTED: 'Returned failing tests for one repair',
  PUBLICATION_CONFLICT: 'Publication conflict',
  PUBLICATION_WITHHELD: 'Withheld the publication',
  REPOSITORY_CHANGE_MISSING: 'Finished without a repository change',
};

/**
 * Why a run's tests did not pass, by recorded outcome (ADR-0074); older events carry no outcome
 * and read as before.
 */
const TEST_NOT_PASSED: Record<string, string> = {
  failed: 'tests failed',
  no_tests: 'no tests ran',
  all_skipped: 'no test passed (all skipped, TODO or expected failures)',
  unreadable_report: 'test report unreadable',
  missing_dependencies: 'test dependencies missing',
  timed_out: 'tests timed out',
  unsupported_runner: 'tests not run (runner unsupported)',
};

/** ADR-0122: the test report an event carries (worker-written, read defensively). */
type Report = { outcome: string; tests: number | null; failed: number | null };
function report(p: Record<string, unknown>): Report | null {
  const r = p.report as Record<string, unknown> | undefined;
  if (!r || typeof r.outcome !== 'string') return null;
  const n = (v: unknown) => (typeof v === 'number' ? v : null);
  return { outcome: r.outcome, tests: n(r.tests), failed: n(r.failed) };
}
const countText = (r: Report) =>
  r.tests === null
    ? 'no complete test summary'
    : `${r.tests} test${r.tests === 1 ? '' : 's'}${r.failed ? `, ${r.failed} failed` : ''}`;

/** ADR-0147: what a hosted step's bounded conversation left out (worker-written, read defensively). */
function windowText(w: unknown): string {
  if (!w || typeof w !== 'object') return '';
  const n = (k: string) => {
    const v = (w as Record<string, unknown>)[k];
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
  };
  if (n('shortenedTurns') === 0 && n('omittedTurns') === 0) return '';
  const parts = [
    n('shortenedTurns') ? `${n('shortenedTurns')} earlier turns shortened` : '',
    n('omittedTurns') ? `${n('omittedTurns')} left out` : '',
  ].filter(Boolean);
  return `; ${parts.join(', ')} to fit the model request limit (${n('bytesSent').toLocaleString('en')} of ${n('bytesTotal').toLocaleString('en')} bytes, ${n('messagesSent')} of ${n('messagesTotal')} messages sent)`;
}

function detail(type: string, p: Record<string, unknown>): string {
  const s = (k: string) =>
    typeof p[k] === 'string' || typeof p[k] === 'number' ? String(p[k]) : '';
  switch (type) {
    case 'MODEL_REQUESTED':
      return `${s('route') || `${s('provider')}:${s('model')}`} via ${s('adapter')}${windowText(p.window)}`;
    case 'MODEL_COMPLETED':
      return `${p.usageReported === false ? '(provider reported no token usage) ' : ''}${s('route') ? `${s('route')}: ` : ''}${s('promptTokens')} prompt + ${s('completionTokens')} completion tokens${typeof p.costMicros === 'number' ? ` (${usd(p.costMicros)})` : ''}, ${s('durationMs')} ms${Array.isArray(p.toolCalls) && p.toolCalls.length ? `, wants ${p.toolCalls.join(', ')}` : ''}`;
    case 'MODEL_FALLBACK':
      return `${s('from')} was unavailable (${s('reason')}); used ${s('to')}`;
    case 'MODEL_FAILED':
      return `${s('route')}: ${s('error')}${s('fallback') ? `; no fallback: ${s('fallback')}` : ''}`;
    case 'TOOL_REQUESTED':
      return `${s('tool')} ${s('argumentsPreview')}`;
    case 'TOOL_REJECTED':
      return s('reason');
    case 'TOOL_ALLOWED':
    case 'TOOL_SUCCEEDED':
      return s('tool');
    case 'TOOL_FAILED':
      return `${s('tool')}: ${s('error')}`;
    case 'WORKSPACE_PREPARED':
      return `base ${s('baseSha').slice(0, 12)} on ${s('defaultBranch')}, ${s('files')} files`;
    case 'SANDBOX_EXECUTED': {
      const r = report(p);
      const result = r
        ? r.outcome === 'passed'
          ? 'tests passed, '
          : `${TEST_NOT_PASSED[r.outcome] ?? 'tests failed'}, `
        : '';
      const repair =
        p.repair === 'offered'
          ? '; returned to the agent for one repair'
          : p.repair === 'after_repair'
            ? '; after the repair'
            : '';
      const held = p.publication === 'withheld' ? '; publication withheld' : '';
      return `${result}exit ${s('exitCode')}${p.timedOut ? ' (timed out)' : ''}${repair}${held}`;
    }
    case 'TEST_REPAIR_REQUESTED': {
      const r = report(p);
      return r ? `${countText(r)}; nothing published yet` : '';
    }
    case 'PUBLICATION_CONFLICT':
      return `${s('message')}; nothing was recorded as published`;
    case 'PUBLICATION_WITHHELD': {
      const r = report(p);
      return `${r ? `${TEST_NOT_PASSED[r.outcome] ?? 'tests failed'}, ${countText(r)}; ` : ''}nothing was written to the repository`;
    }
    case 'REPOSITORY_CHANGE_MISSING': {
      const ops = typeof p.operations === 'number' ? p.operations : 0;
      const what =
        ops === 0
          ? 'no file written or deleted'
          : `${ops} ${ops === 1 ? 'operation' : 'operations'}, all back to the base content`;
      return `${what}; ${p.correction === 'offered' ? 'returned to the agent for one correction' : p.afterCorrection === true ? 'still none after the correction, so the run failed' : 'no allowance left for a correction, so the run failed'}; nothing was published`;
    }
    case 'PR_OPENED':
      return `#${s('number')} ${s('url')}, ${p.testsPassed ? 'tests passed' : `${TEST_NOT_PASSED[s('testOutcome')] ?? 'tests failed'}${p.draft === true ? ', draft' : ''}`}${p.recovered === true ? ', recovered from an earlier attempt' : ''}${typeof p.readyDespiteTests === 'string' ? `. ${p.readyDespiteTests}` : ''}`;
    case 'BUDGET_EXHAUSTED':
    case 'RUN_FAILED':
    case 'RUN_CANCELLED':
      return s('reason');
    default:
      return '';
  }
}

/** A limit meter whose empty track (muted, bordered) reads apart from its fill (primary). */
const METER =
  'h-2 w-full appearance-none overflow-hidden rounded-full border border-border bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary';

const BUDGET =
  'grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 sm:grid-cols-[7rem_minmax(0,1fr)_7.5rem]';

function Budget({ name, used, limit }: { name: string; used: number; limit: number }) {
  return (
    <div className={BUDGET}>
      <span>{name}</span>
      <progress
        className={METER}
        max={limit}
        value={Math.min(used, limit)}
        aria-label={`${name}: ${used} of ${limit}${used > limit ? ', over the limit' : ''}`}
      />
      <span className="text-right text-muted-foreground tabular-nums max-sm:col-start-2">
        {used.toLocaleString('en')} / {limit.toLocaleString('en')}
        {used > limit ? ' (over the limit)' : ''}
      </span>
    </div>
  );
}

/** ADR-0137: the refusal codes the platform records for deterministic workspace refusals. */
const REFUSAL_TEXT: Record<string, string> = {
  path_refused: 'the path is not allowed',
  size_limit: 'over a size limit',
  not_found: 'no such file',
  stale_cursor: 'a read continuation that no longer applies',
  invalid_input: 'invalid input',
  // ADR-0147: targeted edits.
  stale_revision: 'the file changed since the revision the call names',
  split_character: 'an offset inside a character',
  text_mismatch: 'the text to replace is not in the file',
  ambiguous_text: 'the text to replace occurs more than once',
  // ADR-0159: guarded whole-file writes (a stale revision reads as for an edit).
  file_exists: 'the file to create already exists',
};

const ids = (list: string[]) =>
  list.length
    ? list.map((id) => (
        <code key={id} className="digest">
          {id}{' '}
        </code>
      ))
    : 'none';

/** ADR-0149: the timeline page asked for (`?after=<sequence>`); anything else is the first. */
function afterOf(v: string | string[] | undefined): number {
  const n = typeof v === 'string' && /^(-1|[0-9]{1,9})$/.test(v) ? Number(v) : -1;
  return n;
}

export default async function RunInspector({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; runId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, runId } = await params;
  const sp = await searchParams;
  const after = afterOf(sp.after);
  const t = { tenantId };
  const run$ = `/v1/agent-runs/${encodeURIComponent(runId)}`;
  const [tenant, run, ev, evidence, feedback, people] = await Promise.all([
    loadTenant(tenantId),
    api(AgentRun, run$, t).then(must),
    // ADR-0149: one page of the timeline; outcome evidence is resolved over all of it.
    api(RunEventList, `${run$}/events?after=${after}`, t).then(must),
    api(RunEvidence, `${run$}/evidence`, t).then(must),
    api(RunReviewFeedback, `/v1/agent-runs/${encodeURIComponent(runId)}/review-feedback`, t).then(
      must,
    ),
    loadPeople(tenantId),
  ]);
  // ADR-0152: the files the run wrote, folded as of the last event the evidence read saw.
  const filesRes = await api(
    RunFilesWritten,
    `${run$}/files${evidence.lastSeq === null ? '' : `?upTo=${evidence.lastSeq}`}`,
    t,
  );
  // ADR-0162: a private-worker run's lease timeline (only steps whose leases need explaining).
  const leasesRes = run.workerPoolId
    ? await api(RunLeaseAttempts, `${run$}/lease-attempts`, t)
    : null;
  // ADR-0074: the pull request this run continued from (404: it started from the default branch).
  const contRes = feedback.given
    ? await api(RunContinuation, `/v1/agent-runs/${encodeURIComponent(runId)}/continuation`, t)
    : null;
  if (contRes && !contRes.ok && contRes.status !== 404) must(contRes);
  const continuation = contRes?.ok ? contRes.data : null;
  // ADR-0093: what the platform last saw of the workflow (404: not looked at yet).
  const outcomeRes = await api(
    RunOutcomeCheck,
    `/v1/agent-runs/${encodeURIComponent(runId)}/outcome-check`,
    t,
  );
  const outcomeCheck = outcomeRes.ok ? outcomeRes.data : null;
  // ADR-0107: the brief the run was queued with; a failed read is said, never hidden.
  const briefRes = await api(RunBrief, `/v1/agent-runs/${encodeURIComponent(runId)}/brief`, t);
  // A failed side read must not hide the run; it is said, not swallowed.
  const outcomeUnread = !outcomeRes.ok && outcomeRes.status !== 404;
  // ADR-0097: an open run with an unknown outcome may be closed by an owner; a closed one shows
  // the recorded decision.
  const abandonRes =
    outcomeCheck?.state === 'unknown' || outcomeCheck?.state === 'abandoned'
      ? await api(
          RunAbandonmentReview,
          `/v1/agent-runs/${encodeURIComponent(runId)}/abandonment`,
          t,
        )
      : null;
  const abandonReview = abandonRes?.ok ? abandonRes.data : null;
  // ADR-0056: reviewer text is shown as plain text (React escapes it), never as markup.
  const whatToFix = (f: z.infer<typeof ReviewFeedback>, intro: string) => (
    <div className="grid gap-2 px-4 py-3">
      <p className="m-0 text-muted-foreground">
        {intro} {personLabel(f.reviewerId, people)} on{' '}
        <span className="tabular-nums">{when(f.createdAt)}</span>
        {f.reviewedRunId && f.reviewedRunId !== runId && (
          <>
            {' '}
            (<Link href={`/t/${tenantId}/run/${f.reviewedRunId}`}>the run sent back</Link>)
          </>
        )}
        .
      </p>
      <p className="m-0 whitespace-pre-wrap">{f.reason}</p>
      {f.evidence.length > 0 && (
        <ul className="m-0 pl-5">
          {f.evidence.map((e) => (
            <li key={e.evidenceId}>
              {e.evidenceType.replace('_', ' ')} from{' '}
              {e.artifactUri?.startsWith('https://') ? (
                <a href={e.artifactUri} rel="noreferrer noopener">
                  {e.origin}
                </a>
              ) : (
                e.origin
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
  // Breadcrumb trail: company › objective (when linked) › project › task › run.
  // The list pane: this task's other runs (one extra read; if it fails only the pane is missing).
  const [project, taskRes] = await Promise.all([
    api(Project, `/v1/projects/${encodeURIComponent(run.projectId)}`, t),
    api(TaskDetail, `/v1/tasks/${encodeURIComponent(run.taskId)}`, t),
  ]);
  const paneRuns = taskRes.ok ? taskRes.data.runs : [];
  const [company, objective] = project.ok
    ? await Promise.all([
        api(Company, `/v1/companies/${encodeURIComponent(project.data.companyId)}`, t),
        project.data.objectiveId
          ? api(
              ObjectiveDetail,
              `/v1/objectives/${encodeURIComponent(project.data.objectiveId)}`,
              t,
            )
          : null,
      ])
    : [null, null];
  const live = run.state === 'queued' || run.state === 'running';
  const write = canCreateProjects(tenant.role);
  // ADR-0122: every pre-publication report (a repaired run has two) and a publication conflict,
  // resolved over the whole timeline (ADR-0149), each linking to the page that holds it.
  const testReports = evidence.testReports;
  const conflict = evidence.conflict?.event.payload;
  /** ADR-0149: a link to a cited event, on this page or on the timeline page that holds it. */
  const onPage = new Set(ev.items.map((e) => e.seq));
  const eventHref = (place: z.infer<typeof RunEventPlace>) =>
    onPage.has(place.seq)
      ? `#event-${place.seq}`
      : `/t/${tenantId}/run/${runId}?after=${place.pageAfter}#event-${place.seq}`;
  const eventLink = (place: z.infer<typeof RunEventPlace>, text = `event ${place.position}`) => (
    <Link href={eventHref(place)} title={`Event sequence ${place.seq}`}>
      {text}
    </Link>
  );
  const pageHref = (a: number) =>
    `/t/${tenantId}/run/${runId}${a < 0 ? '' : `?after=${a}`}#events-h`;
  const observed = conflict?.observed as
    | {
        branchSha?: unknown;
        treeSha?: unknown;
        pullRequest?: {
          number?: unknown;
          url?: unknown;
          state?: unknown;
          headSha?: unknown;
          baseBranch?: unknown;
        } | null;
      }
    | undefined;
  const expected = conflict?.expected as
    { baseSha?: unknown; treeSha?: unknown; baseBranch?: unknown } | undefined;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  // ADR-0137: a run ended for repeating one refused workspace call: which tool, why, and where.
  // ADR-0149: each cited call links to the page holding it; one never recorded says so.
  const repeated = evidence.refusal;
  // ADR-0169: the run publishes only if its final tests pass, and they did not: the report it
  // ended with (worker-written, read defensively) and where to continue from its files.
  const withheld = evidence.withheld;
  const held = withheld ? withheld.event.payload : null;
  const heldReport = held
    ? (held.report as { command?: unknown; exitCode?: unknown; logSha256?: unknown } | undefined)
    : undefined;
  const heldResult = held ? report(held) : null;
  const digest12 = (v: unknown) =>
    str(v)
      .replace(/^sha256:/, '')
      .slice(0, 12) || '—';
  const repeatedRead = evidence.repeatedRead;
  return (
    <>
      <LiveRefresh active={live} />
      {company?.ok && (
        <RailPlace
          companyId={company.data.id}
          label={project.ok ? project.data.name : run.taskTitle}
        />
      )}
      <nav aria-label="Breadcrumb" className="crumbs">
        {company?.ok && (
          <>
            <Link href={`/t/${tenantId}/c/${company.data.id}`}>{company.data.name}</Link> ›{' '}
          </>
        )}
        {objective?.ok && (
          <>
            <Link href={`/t/${tenantId}/o/${objective.data.objective.id}`}>
              {objective.data.objective.title}
            </Link>{' '}
            ›{' '}
          </>
        )}
        {project.ok && (
          <>
            <Link href={`/t/${tenantId}/p/${project.data.id}`}>{project.data.name}</Link> ›{' '}
          </>
        )}
        <Link href={`/t/${tenantId}/task/${run.taskId}`}>{run.taskTitle}</Link> ›{' '}
        <span>Run by {run.agentName}</span>
      </nav>
      <div className="pane-split">
        <div className="pane-record">
          <PageHead
            title={`Run by ${run.agentName}`}
            meta={
              <>
                <span aria-live="polite">
                  {run.outcome
                    ? `Outcome: ${run.outcome.replace('_', ' ')}. `
                    : live
                      ? 'In progress; this page updates by itself. '
                      : ''}
                  {/* Queued time is in the strip below. */}
                  {run.endedAt && (
                    <>
                      Ended <span className="tabular-nums">{when(run.endedAt)}</span>.
                    </>
                  )}
                  {live && run.deadlineAt && (
                    <>
                      {' '}
                      Time limit ends <span className="tabular-nums">{when(run.deadlineAt)}</span>.
                    </>
                  )}
                </span>
              </>
            }
            readOnly={
              write || !live ? undefined : 'Read-only: owners, admins and members can cancel a run.'
            }
            actions={
              live &&
              write &&
              !run.cancelRequestedAt && (
                <ActionForm
                  id="cancel"
                  confirm={{
                    title: 'Cancel this run?',
                    description:
                      'Nothing new starts: no further model call, tool or pull request. Work already under way may finish and keeps its cost. A cancelled run cannot be resumed.',
                    action: 'Cancel run',
                  }}
                  destructive
                  action={cancelRunAction.bind(null, tenantId, runId)}
                  submit="Cancel run"
                  pending="Cancelling…"
                  fields={[]}
                />
              )
            }
          />
          <div className="record-doc">
            <aside className="record-props" aria-label="Run facts">
              <Strip
                label="Run summary"
                bays={[
                  { label: 'State', value: <StatusBadge status={run.state} /> },
                  { label: 'Agent', value: <span className="text-agent">{run.agentName}</span> },
                  { label: 'Model', value: `${run.modelProvider}:${run.modelId}`, mono: true },
                  {
                    label: 'Spent',
                    value:
                      run.limits.maxCostMicros === null
                        ? usd(run.usage.costMicros)
                        : `${usd(run.usage.costMicros)} of ${usd(run.limits.maxCostMicros)}`,
                    mono: true,
                  },
                  { label: 'Queued', value: when(run.createdAt) },
                ]}
              />
              <RunAdmissionSection tenantId={tenantId} runId={runId} />
              <Section id="usage-h" title="Limits">
                <div className="grid gap-3 px-4 py-3">
                  <Budget name="Model steps" used={run.usage.steps} limit={run.limits.maxSteps} />
                  <Budget
                    name="Tool calls"
                    used={run.usage.toolCalls}
                    limit={run.limits.maxToolCalls}
                  />
                  <Budget
                    name="Tokens"
                    used={run.usage.promptTokens + run.usage.completionTokens}
                    limit={run.limits.maxTotalTokens}
                  />
                  {run.limits.maxCostMicros !== null && (
                    <div className={BUDGET}>
                      <span>Cost</span>
                      <progress
                        className={METER}
                        max={Math.max(run.limits.maxCostMicros, 1)}
                        value={Math.min(run.usage.costMicros, run.limits.maxCostMicros)}
                        aria-label={`Cost: ${usd(run.usage.costMicros)} of ${usd(run.limits.maxCostMicros)}`}
                      />
                      <span className="text-right text-muted-foreground tabular-nums max-sm:col-start-2">
                        {usd(run.usage.costMicros)} / {usd(run.limits.maxCostMicros)}
                      </span>
                    </div>
                  )}
                  <p className="m-0 text-muted-foreground">
                    Time limit: {run.limits.maxDurationSeconds} seconds.
                  </p>
                </div>
              </Section>
            </aside>

            <div className="grid min-w-0 content-start">
              {run.cancelRequestedAt && live && (
                <p className="notice ok" role="status">
                  Cancellation requested{' '}
                  <span className="tabular-nums">{when(run.cancelRequestedAt)}</span>. Nothing new
                  starts: no further model call, tool or pull request.{' '}
                  {run.cancelDelivery === 'pending'
                    ? 'The execution service has not confirmed it yet; it is retried until the run stops.'
                    : 'Work already under way may finish; its result and cost are kept.'}
                </p>
              )}

              {outcomeCheck && <RunOutcomeCheckNote check={outcomeCheck} />}
              {abandonReview && (
                <RunAbandonPanel tenantId={tenantId} review={abandonReview} people={people} />
              )}
              {abandonRes && !abandonRes.ok && (
                <p className="m-0 mb-5 text-muted-foreground">
                  What this run recorded before its outcome became unknown could not be loaded.
                </p>
              )}
              {outcomeUnread && live && (
                <p className="m-0 mb-5 text-muted-foreground">
                  The platform&apos;s last check of this run&apos;s workflow could not be loaded.
                </p>
              )}

              {(feedback.given || feedback.rejectedWith) && (
                <div className="mb-5">
                  <Section id="fix-h" title="What to fix">
                    {feedback.rejectedWith &&
                      whatToFix(feedback.rejectedWith, 'This run was sent back for rework by')}
                    {feedback.given && (
                      <>
                        {feedback.rejectedWith && <div className="border-t" />}
                        {whatToFix(
                          feedback.given,
                          'This run was given the feedback from the rework requested by',
                        )}
                        {continuation && (
                          <p className="m-0 px-4 pb-3 text-muted-foreground">
                            It continued from pull request #{continuation.number} at{' '}
                            <Mono>{continuation.headSha.slice(0, 12)}</Mono>, the head the reviewer
                            saw
                            {continuation.replacement ? (
                              <>
                                , and opened{' '}
                                <a href={continuation.replacement.url} rel="noreferrer noopener">
                                  pull request #{continuation.replacement.number}
                                </a>{' '}
                                to replace it for <Mono>{continuation.baseBranch}</Mono>.
                              </>
                            ) : (
                              '.'
                            )}
                          </p>
                        )}
                      </>
                    )}
                  </Section>
                </div>
              )}

              {conflict && (
                <div className="mb-5">
                  <Section id="conflict-h" title="Publication conflict">
                    <p className="m-0 border-b px-4 py-2">
                      A retried publication found {str(conflict.message)}. Nothing was recorded as
                      published and nothing was overwritten. Inspect the branch and the pull request
                      on GitHub, then start the task again.
                      {evidence.conflict && (
                        <> Recorded as {eventLink(evidence.conflict.place)} in What happened.</>
                      )}
                    </p>
                    <dl className="kv px-4 py-3">
                      <dt>Branch</dt>
                      <dd>
                        <Mono>{str(conflict.branch)}</Mono>
                        {str(observed?.branchSha) && (
                          <span className="block text-muted-foreground">
                            at <Mono>{str(observed?.branchSha).slice(0, 12)}</Mono>
                            {str(observed?.treeSha) && (
                              <>
                                , tree <Mono>{str(observed?.treeSha).slice(0, 12)}</Mono>
                              </>
                            )}
                          </span>
                        )}
                      </dd>
                      {observed?.pullRequest && (
                        <>
                          <dt>Pull request</dt>
                          <dd>
                            {str(observed.pullRequest.url).startsWith('https://') ? (
                              <a href={str(observed.pullRequest.url)} rel="noreferrer noopener">
                                #{String(observed.pullRequest.number)}
                              </a>
                            ) : (
                              `#${String(observed.pullRequest.number)}`
                            )}{' '}
                            ({str(observed.pullRequest.state)}), head{' '}
                            <Mono>{str(observed.pullRequest.headSha).slice(0, 12)}</Mono> into{' '}
                            <Mono>{str(observed.pullRequest.baseBranch)}</Mono>
                          </dd>
                        </>
                      )}
                      <dt>Tested</dt>
                      <dd>
                        base <Mono>{str(expected?.baseSha).slice(0, 12)}</Mono>, tree{' '}
                        <Mono>{str(expected?.treeSha).slice(0, 12)}</Mono> into{' '}
                        <Mono>{str(expected?.baseBranch)}</Mono>
                      </dd>
                    </dl>
                  </Section>
                </div>
              )}

              {withheld && held && (
                <div className="mb-5">
                  <Section id="withheld-h" title="Publication withheld">
                    <p className="m-0 border-b px-4 py-2">
                      This run publishes only if its final tests pass. They did not, so nothing was
                      written to the repository: no branch, no commit and no pull request. Recorded
                      as {eventLink(withheld.place)} in What happened.
                    </p>
                    <dl className="kv px-4 py-3">
                      <dt>Result</dt>
                      <dd>
                        {heldResult
                          ? `${label(TEST_NOT_PASSED[heldResult.outcome] ?? 'tests failed')}, ${countText(heldResult)}`
                          : 'No report recorded'}
                        {held.afterRepair === true ? ' (after the repair)' : ''}
                      </dd>
                      <dt>Command</dt>
                      <dd>
                        <Mono>{str(heldReport?.command) || '—'}</Mono>, exit{' '}
                        {typeof heldReport?.exitCode === 'number' ? heldReport.exitCode : 'none'}
                      </dd>
                      <dt>Workspace revision</dt>
                      <dd>
                        <Mono>{digest12(held.revision)}</Mono>
                      </dd>
                      <dt>Log digest</dt>
                      <dd>
                        <Mono>{digest12(held.logSha256)}</Mono>
                      </dd>
                    </dl>
                    <p className="m-0 border-t px-4 py-2">
                      <Link href={`/t/${tenantId}/task/${run.taskId}#start-from-files`}>
                        Start a run from these files
                      </Link>{' '}
                      <span className="text-muted-foreground">
                        on the task (once it is ready again): it inherits every edited and deleted
                        path.
                      </span>
                    </p>
                  </Section>
                </div>
              )}

              {/* Why it stopped (or what it wrote) comes first: it is what the reader came for. */}
              <div className="mb-5">
                {(run.output || run.failureReason) && (
                  <Section
                    id="output-h"
                    title={run.output ? 'Agent output (unverified)' : 'Why it stopped'}
                  >
                    {run.output && (
                      <p className="m-0 border-b px-4 py-2 text-muted-foreground">
                        Written by the agent. It has no authority until a person reviews the task
                        and accepts it.
                      </p>
                    )}
                    {run.output ? (
                      <p className="m-0 px-4 py-3 whitespace-pre-wrap">{run.output}</p>
                    ) : (
                      <div className="grid gap-2 px-4 py-3">
                        <p className="m-0">
                          {runFailureText(run.failureReason ?? '')}{' '}
                          {/model endpoint/.test(run.failureReason ?? '') && company?.ok && (
                            <Link href={`/t/${tenantId}/c/${company.data.id}/agents`}>
                              Check the model endpoints on AI employees
                            </Link>
                          )}
                        </p>
                        {repeated && (
                          <dl className="kv m-0">
                            <dt>Tool</dt>
                            <dd>
                              <Mono>{str(repeated.tool)}</Mono>
                            </dd>
                            <dt>Refused because</dt>
                            <dd>{REFUSAL_TEXT[str(repeated.code)] ?? str(repeated.code)}</dd>
                            <dt>Refused calls</dt>
                            <dd>
                              {repeated.cited.map((x, i) => (
                                <Fragment key={x.seq}>
                                  {i > 0 && ', '}
                                  {x.place ? (
                                    eventLink(x.place)
                                  ) : (
                                    <span className="text-muted-foreground">
                                      sequence {x.seq} (not recorded for this run)
                                    </span>
                                  )}
                                </Fragment>
                              ))}
                              {repeated.cited.length ? ' in What happened' : 'none recorded'}
                            </dd>
                          </dl>
                        )}
                        {repeatedRead && (
                          <dl className="kv m-0">
                            <dt>File read</dt>
                            <dd>
                              <Mono>{repeatedRead.path ?? '—'}</Mono>, unchanged between the reads
                            </dd>
                            <dt>Repeated reads</dt>
                            <dd>
                              {repeatedRead.cited.map((x, i) => (
                                <Fragment key={x.seq}>
                                  {i > 0 && ', '}
                                  {x.place ? (
                                    eventLink(x.place)
                                  ) : (
                                    <span className="text-muted-foreground">
                                      sequence {x.seq} (not recorded for this run)
                                    </span>
                                  )}
                                </Fragment>
                              ))}
                              {repeatedRead.cited.length ? ' in What happened' : 'none recorded'}
                            </dd>
                          </dl>
                        )}
                        {evidence.terminal && (
                          <p className="m-0 text-muted-foreground">
                            Recorded as {eventLink(evidence.terminal.place)} of{' '}
                            {evidence.eventCount.toLocaleString('en')} in What happened.
                          </p>
                        )}
                        <p className="m-0">
                          <Link
                            href={`/t/${tenantId}/task/${run.taskId}`}
                            className={buttonVariants({ variant: 'default' })}
                          >
                            Retry from the task
                          </Link>
                        </p>
                        <details>
                          <summary className="cursor-pointer text-muted-foreground">
                            Technical details
                          </summary>
                          <pre className="m-0 mt-1.5 text-xs whitespace-pre-wrap break-all">
                            {run.failureReason}
                          </pre>
                        </details>
                      </div>
                    )}
                  </Section>
                )}
              </div>
              <div className="mb-5">
                {briefRes.ok ? (
                  <RunBriefSection tenantId={tenantId} brief={briefRes.data} />
                ) : (
                  <p className="m-0 text-muted-foreground">
                    The brief this run was queued with could not be loaded.
                  </p>
                )}
              </div>
            </div>
          </div>
          <div className="grid items-start gap-5 md:grid-cols-2">
            <Section id="config-h" title="Configuration" className="md:col-span-2">
              <dl className="kv px-4 py-3">
                <dt>Model</dt>
                <dd>
                  <Mono>
                    {run.modelProvider}:{run.modelId}
                  </Mono>
                </dd>
                <dt>Routes</dt>
                <dd>
                  {run.modelRoutes.length ? <Mono>{run.modelRoutes.join(' → ')}</Mono> : '—'} (
                  {run.routing})
                </dd>
                <dt>Adapter</dt>
                <dd>
                  {run.adapterId === 'pending' ? (
                    'Not started yet'
                  ) : (
                    <Mono>
                      {run.adapterId}, {run.adapterVersion}
                    </Mono>
                  )}
                </dd>
                <dt>Authorization context</dt>
                <dd>
                  <p className="m-0 text-muted-foreground">
                    Fixed when the run was queued
                    {run.authzCtx.policyVersion === null
                      ? ' (not recorded: the run predates it)'
                      : `, execution policy version ${run.authzCtx.policyVersion}`}
                    .
                  </p>
                  Connections: {ids(run.authzCtx.connectionIds)}
                  <br />
                  Access grants: {ids(run.authzCtx.grantIds)}
                </dd>
                <dt>Tools allowed</dt>
                <dd>{run.authzCtx.tools.length ? run.authzCtx.tools.join(', ') : 'None'}</dd>
                <dt>Agent version</dt>
                <dd>
                  <Mono>{run.agentVersion}</Mono> (
                  <span className="digest">{run.instructionsDigest.slice(0, 19)}…</span>)
                  <p className="m-0 text-muted-foreground">
                    {run.instructionsPinned
                      ? 'Name, role and instructions fixed when the run was queued; later edits apply to later runs.'
                      : 'Queued before instructions were fixed per run: it runs only if the employee is still this version.'}
                  </p>
                </dd>
                <dt>Final test repair</dt>
                <dd>
                  {run.testRepair
                    ? 'On: a failing final test goes back to the agent once (chosen at start)'
                    : 'Off'}
                </dd>
                {run.effectiveTools.includes('workspace_write') && (
                  <>
                    <dt>Publication</dt>
                    <dd>
                      {run.publishOnlyIfGreen
                        ? 'Only if the final tests pass (chosen at start)'
                        : 'A draft pull request when the final tests do not pass'}
                    </dd>
                    <dt>Repository change</dt>
                    <dd>
                      {run.repositoryChangeRequired
                        ? 'Required: an empty finish gets one correction, then fails (chosen at start)'
                        : 'Not required'}
                    </dd>
                  </>
                )}
                <dt>Cost</dt>
                <dd>
                  {usd(run.usage.costMicros)} for{' '}
                  {(run.usage.promptTokens + run.usage.completionTokens).toLocaleString('en')}{' '}
                  tokens
                  {run.usage.costMicros === 0 &&
                  run.modelRoutes.every((r) => r.startsWith('ollama:'))
                    ? ' (local inference is free)'
                    : ''}
                </dd>
              </dl>
            </Section>

            {/* ADR-0161: the files this run inherited from another attempt, if it started from them. */}
            <RunFileStartSection tenantId={tenantId} runId={runId} />

            {filesRes.ok ? (
              (filesRes.data.files.length > 0 ||
                run.authzCtx.tools.some(
                  (x) => x === 'workspace_write' || x === 'workspace_edit',
                )) && (
                <FilesWrittenSection
                  tenantId={tenantId}
                  runId={runId}
                  files={filesRes.data}
                  eventLink={eventLink}
                />
              )
            ) : (
              <p className="m-0 text-muted-foreground md:col-span-2">
                The files this run wrote could not be loaded.
              </p>
            )}

            {/* ADR-0160: the knowledge versions this run's searches returned. */}
            <KnowledgeReceivedSection
              tenantId={tenantId}
              runId={runId}
              cursor={receiptCursor(sp.kr)}
              granted={run.authzCtx.tools.includes('knowledge_search')}
              eventLink={eventLink}
            />

            {/* ADR-0227: the run's bounded, sourced web searches. */}
            <WebRetrievalSection
              tenantId={tenantId}
              runId={runId}
              granted={run.authzCtx.tools.includes('web_search')}
              canOpen={write}
            />

            {leasesRes &&
              (leasesRes.ok ? (
                leasesRes.data.jobs.length > 0 && (
                  <LeaseAttemptsSection leases={leasesRes.data} eventLink={eventLink} />
                )
              ) : (
                <p className="m-0 text-muted-foreground md:col-span-2">
                  The private worker lease history could not be loaded.
                </p>
              ))}

            {/* ADR-0167: what a terminal publication left on GitHub (read-only checks). */}
            <RunPublicationCheckSection
              tenantId={tenantId}
              runId={runId}
              canCheck={write}
              people={people}
            />

            {testReports.length > 0 && (
              <Section id="tests-h" title="Tests before publishing" className="md:col-span-2">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Report</TableHead>
                      <TableHead>Result</TableHead>
                      <TableHead className="max-sm:hidden">Tests</TableHead>
                      <TableHead className="pr-4 max-sm:hidden">Workspace revision</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {testReports.map(({ event: e, place }) => {
                      const r = report(e.payload);
                      const rev = str(e.payload.revision)
                        .replace(/^sha256:/, '')
                        .slice(0, 12);
                      const name =
                        e.payload.repair === 'offered'
                          ? 'First run, returned for repair'
                          : e.payload.repair === 'after_repair'
                            ? 'After the repair'
                            : 'Before publishing';
                      const shown =
                        e.payload.publication === 'withheld' ? `${name} (withheld)` : name;
                      return (
                        <TableRow key={e.seq}>
                          <TableCell className="pl-4 whitespace-normal">
                            {eventLink(place, shown)}
                            <span className="block text-[13px] text-muted-foreground sm:hidden">
                              {r ? countText(r) : 'no report'}
                              {rev ? `, revision ${rev}` : ''}
                            </span>
                          </TableCell>
                          <TableCell>
                            {r?.outcome === 'passed' ? (
                              <StatusBadge status="succeeded" text="Passed" />
                            ) : (
                              <StatusBadge
                                status="failed"
                                text={label(TEST_NOT_PASSED[r?.outcome ?? ''] ?? 'tests failed')}
                              />
                            )}
                          </TableCell>
                          <TableCell className="max-sm:hidden">{r ? countText(r) : '—'}</TableCell>
                          <TableCell className="pr-4 max-sm:hidden">
                            {rev ? <Mono>{rev}</Mono> : '—'}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </Section>
            )}

            {run.mandateId && (
              <RunMandatePanel
                tenantId={tenantId}
                runId={run.id}
                mandateId={run.mandateId}
                write={write}
              />
            )}
            <RunReviews
              tenantId={tenantId}
              run={run}
              companyId={project.ok ? project.data.companyId : null}
              write={write}
            />
            <RunSkills tenantId={tenantId} runId={run.id} />

            {/* ADR-0199: a person proposes a summary citing what this run received. */}
            {write && run.state !== 'queued' && run.state !== 'running' && (
              <Section
                id="reflection-h"
                title="Summary for shared knowledge"
                className="md:col-span-2"
              >
                <div className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <p className="m-0 flex-1 text-muted-foreground">
                    Propose what this run learned. The proposal cites the knowledge the run received
                    and becomes shared knowledge only when someone promotes it.
                  </p>
                  <ProposeReflection
                    tenantId={tenantId}
                    runId={run.id}
                    idempotencyKey={randomUUID()}
                  />
                </div>
              </Section>
            )}

            <Section id="events-h" title="What happened" className="md:col-span-2">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4 max-sm:hidden">#</TableHead>
                    <TableHead className="max-sm:hidden">Time (UTC)</TableHead>
                    <TableHead className="max-sm:px-4">Event</TableHead>
                    <TableHead className="pr-4 max-sm:hidden">Detail</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {ev.items.map((e, i) => {
                    const alert =
                      e.type === 'TOOL_REJECTED' ||
                      e.type === 'PUBLICATION_CONFLICT' ||
                      e.type === 'MODEL_FALLBACK' ||
                      e.type.endsWith('FAILED') ||
                      e.type === 'BUDGET_EXHAUSTED';
                    return (
                      <TableRow key={e.seq} id={`event-${e.seq}`}>
                        <TableCell className="pl-4 max-sm:hidden" title={`Event sequence ${e.seq}`}>
                          <Mono>{ev.position + i + 1}</Mono>
                        </TableCell>
                        <TableCell className="max-sm:hidden">
                          <Mono>{new Date(e.createdAt).toISOString().slice(11, 19)}</Mono>
                        </TableCell>
                        <TableCell className="font-medium max-sm:px-4 max-sm:whitespace-normal">
                          {alert ? (
                            <span className="inline-flex items-center gap-1.5 text-destructive">
                              <TriangleAlert aria-hidden="true" className="size-4" />
                              {EVENT_TEXT[e.type] ?? e.type}
                            </span>
                          ) : (
                            (EVENT_TEXT[e.type] ?? e.type)
                          )}
                          <span className="block text-[13px] font-normal break-words whitespace-normal text-muted-foreground sm:hidden">
                            <span className="tabular-nums">
                              {new Date(e.createdAt).toISOString().slice(11, 19)} UTC
                            </span>
                            {detail(e.type, e.payload) ? `, ` : ''}
                            {detail(e.type, e.payload)}
                          </span>
                        </TableCell>
                        <TableCell className="min-w-60 max-sm:hidden pr-4 break-words whitespace-normal">
                          {detail(e.type, e.payload)}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              {/* ADR-0149: the timeline in pages; a live run's new events appear after the last one. */}
              <nav
                aria-label="Event pages"
                className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t px-4 py-2 text-muted-foreground"
              >
                <span className="tabular-nums">
                  {ev.items.length
                    ? `Events ${(ev.position + 1).toLocaleString('en')}–${(ev.position + ev.items.length).toLocaleString('en')} of ${evidence.eventCount.toLocaleString('en')}`
                    : evidence.eventCount
                      ? `No events after this point (${evidence.eventCount.toLocaleString('en')} recorded)`
                      : 'No events recorded yet'}
                </span>
                {ev.previous !== null && <Link href={pageHref(ev.previous)}>Earlier events</Link>}
                {ev.hasMore && <Link href={pageHref(ev.next)}>Later events</Link>}
                {!ev.items.length && after >= 0 && <Link href={pageHref(-1)}>First events</Link>}
              </nav>
            </Section>
          </div>
        </div>
        {paneRuns.length > 0 && (
          <ListPane
            label={`Runs on ${run.taskTitle}`}
            title="Runs on this task"
            href={`/t/${tenantId}/task/${run.taskId}?tab=runs`}
            count={paneRuns.length}
            currentId={run.id}
            groups={[
              {
                name: run.taskTitle,
                items: paneRuns.map((r) => ({
                  id: r.id,
                  href: `/t/${tenantId}/run/${r.id}`,
                  title: `${r.agentName}, ${when(r.createdAt)}`,
                  state: r.state,
                  right: elapsed(r.createdAt),
                })),
              },
            ]}
          />
        )}
      </div>
    </>
  );
}
