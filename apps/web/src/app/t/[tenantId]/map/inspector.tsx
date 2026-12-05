import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import {
  AgentRun,
  AgentRunHistory,
  RunEventList,
  TaskDetail,
  TaskEvidence,
  TimelinePage,
  type Agent,
  type ApplicationPage,
  type ApprovalRequest,
  type Company,
  type ExecutionPolicy,
  type Member,
  type Me,
  type Objective,
  type Project,
  type ProjectDashboard,
  type ProjectSpendLimit,
  type Task,
  type WorkQueueItem,
} from '@aicos/contracts';
import {
  AppWindow,
  Bot,
  Building2,
  CirclePlay,
  Folder,
  Frame,
  Stamp,
  SquareCheck,
  Target,
  User,
  X,
  type LucideIcon,
} from 'lucide-react';
import { ago, label, usd, when } from '@/components/chrome';
import { elapsed } from '@/components/time';
import { approvalDetail, approvalHref, approvalKind, type Approval } from '@/components/approvals';
import { queueHref, queueKindLabel } from '@/components/attention';
import { runFailureText } from '@/components/messages';
import { TOOLS } from '@/components/tool-labels';
import { buttonVariants } from '@/components/ui/button';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { giveTaskAction } from '@/app/map-actions';
import { StatusWord } from '@/components/map/status-word';
import type { Status } from '@/components/map/layout';
import {
  clockTime,
  eventWords,
  limitLow,
  limitUsedUp,
  monthWords,
  plural,
  runSeconds,
  runStatus,
  shortTime,
  statNumber,
  statUsd,
} from '@/components/map/format';
import { api } from '@/server/api';

type Dashboard = z.infer<typeof ProjectDashboard>;
type AgentT = z.infer<typeof Agent>;
type TaskT = z.infer<typeof Task>;

/** What the map page read, handed to the inspector so it only reads what the node adds. */
export interface MapData {
  tenantId: string;
  base: string;
  /** `/t/…/map?…&node=` */
  prefix: string;
  me: Pick<z.infer<typeof Me>, 'id' | 'displayName'>;
  members: z.infer<typeof Member>[];
  reviewers: string[] | null;
  company: z.infer<typeof Company>;
  companies: z.infer<typeof Company>[];
  project: z.infer<typeof Project> | null;
  objective: z.infer<typeof Objective> | null;
  dash: Dashboard | null;
  tasks: TaskT[];
  agents: AgentT[];
  policy: z.infer<typeof ExecutionPolicy>;
  queue: z.infer<typeof WorkQueueItem>[];
  approvals: Approval[];
  apps: z.infer<typeof ApplicationPage>['items'];
  /** Work-queue items for a deployment, with the application the deployment belongs to. */
  appItems: { item: z.infer<typeof WorkQueueItem>; applicationId: string }[];
  spend: z.infer<typeof ProjectSpendLimit> | null;
  /** Executed gated actions of the company, newest request first; null when unread. */
  executed: z.infer<typeof ApprovalRequest>[] | null;
  /** True when the read hit its page size, so there may be more. */
  executedCapped: boolean;
  /** The viewer's role in the tenant (a UI hint; the API enforces). */
  role: string;
  cannotRun: (a: AgentT) => string | null;
  /** The agent's policy-allowed model routes that cost money (the spend limit applies to them). */
  paidAllowed: (a: AgentT) => string[];
  /** `?runs=`: the run-history cursor of the selected AI employee (older runs), when asked. */
  runsCursor: string | null;
  agentStatus: (a: AgentT) => Status;
}

/**
 * Month-to-date spend against the hard limit (ADR-0216), from the spend-limit read: the ledger's
 * settled plus held amounts of the current UTC month, the figures the limit is enforced on.
 */
export function monthSpend(s: z.infer<typeof ProjectSpendLimit>) {
  const used = s.settledMicros + s.heldMicros;
  const parts = `${usd(s.settledMicros)} settled and ${usd(s.heldMicros)} held`;
  const month = `${monthWords(s.month)} (UTC)`;
  if (s.limitMicros !== null && s.enforcedThisMonth && s.availableMicros !== null)
    return {
      short: `${usd(used)} of ${usd(s.limitMicros)} this month, ${usd(s.availableMicros)} left`,
      long: `${usd(used)} of the ${usd(s.limitMicros)} monthly limit used in ${month}: ${parts}. ${usd(s.availableMicros)} left.`,
    };
  if (s.limitMicros !== null)
    return {
      short: `${usd(used)} this month, limit ${usd(s.limitMicros)} from ${s.effectiveMonth ? monthWords(s.effectiveMonth) : 'a later month'}`,
      long: `${usd(used)} used in ${month}: ${parts}. The ${usd(s.limitMicros)} monthly limit applies from ${s.effectiveMonth ? monthWords(s.effectiveMonth) : 'a later month'}.`,
    };
  return {
    short: `${usd(used)} this month, no monthly limit`,
    long: `${usd(used)} used in ${month}: ${parts}. No monthly limit is set.`,
  };
}

const toolLabel = new Map(TOOLS.map((x) => [x.value, x.label]));
const outline = buttonVariants({ variant: 'outline' });
const primary = buttonVariants({ variant: 'default' });

/** Sticky head: what the node is, its name, a one-line summary and the actions near the top. */
function Head({
  icon: Icon,
  kind,
  title,
  summary,
  actions,
  close,
}: {
  icon: LucideIcon;
  kind: string;
  title: string;
  summary: ReactNode;
  actions: ReactNode;
  /** Where Close goes (the company); none on the company itself. */
  close: string | null;
}) {
  return (
    <header className="cmap-ins-head">
      <div className="cmap-ins-top">
        <p className="cmap-ins-kind">
          <Icon aria-hidden="true" />
          {kind}
        </p>
        {close && (
          <Link href={close} scroll={false} className="cmap-close" aria-label="Close details">
            <X aria-hidden="true" />
          </Link>
        )}
      </div>
      <h1 id="cmap-title">{title}</h1>
      <p className="cmap-ins-sub">{summary}</p>
      <div className="cmap-ins-actions">{actions}</div>
    </header>
  );
}

const slug = (s: string) =>
  `cmap-${s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`;
function Sec({
  title,
  count,
  more,
  children,
}: {
  title: ReactNode;
  count?: number | undefined;
  more?: ReactNode | undefined;
  children: ReactNode;
}) {
  const id = slug(typeof title === 'string' ? title : 'section');
  return (
    <section className="cmap-sec" aria-labelledby={id}>
      <div className="cmap-sec-head">
        <h2 id={id}>
          {title}
          {count !== undefined && (
            <span className="cmap-count">
              <span className="sr-only">, </span>
              {count}
            </span>
          )}
        </h2>
        {more}
      </div>
      {children}
    </section>
  );
}

/** A real empty state: what is (not) there, in words. */
const Note = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div className="cmap-note">
    <b>{title}</b>
    {children && <span>{children}</span>}
  </div>
);

function Row({
  href,
  title,
  sub,
  right,
  soft = true,
}: {
  href?: string | null;
  title: ReactNode;
  sub?: ReactNode;
  right?: ReactNode;
  /** A map link (keeps the canvas); false for links to other pages. */
  soft?: boolean;
}) {
  const body = (
    <>
      <b>{title}</b>
      {sub && <span>{sub}</span>}
    </>
  );
  return (
    <li>
      {href ? (
        <Link className="cmap-row-l" href={href} {...(soft ? { scroll: false } : {})}>
          {body}
        </Link>
      ) : (
        <span className="cmap-row-l">{body}</span>
      )}
      {right && <span className="cmap-row-r">{right}</span>}
    </li>
  );
}

const Full = ({ href, text = 'Open full page' }: { href: string; text?: string }) => (
  <Link href={href} className={outline}>
    {text}
  </Link>
);

/** The selected node's details (server-rendered; `node` is a validated `?node=` key). */
export async function Inspector({ data, node }: { data: MapData; node: string }) {
  const [kind, id = ''] = node.split(':');
  switch (kind) {
    case 'team':
      return <TeamInspector data={data} />;
    case 'agent':
      return <AgentInspector data={data} id={id} />;
    case 'work':
      return <WorkInspector data={data} />;
    case 'task':
      return <TaskInspector data={data} id={id} />;
    case 'run':
      return <RunInspector data={data} id={id} />;
    case 'approvals':
      return <ApprovalsInspector data={data} />;
    case 'app':
      return <AppInspector data={data} id={id} />;
    case 'person':
      return <PersonInspector data={data} id={id} />;
    case 'project':
      return <ProjectInspector data={data} />;
    case 'objective':
      return <ObjectiveInspector data={data} />;
    default:
      return <CompanyInspector data={data} />;
  }
}

const close = (d: MapData) => `${d.prefix}company`;
const taskStateWord = (s: string) => label(s.replace(/_/g, ' '));
/** Timeline summaries carry raw state names ("running → in_review"); say them in words. */
const activityWords = (s: string) =>
  s.replace(/ → /g, ' to ').replace(/\b([a-z]+)_([a-z_]+)\b/g, (m) => m.replace(/_/g, ' '));

function Gone({ data, what }: { data: MapData; what: string }) {
  return (
    <>
      <Head
        icon={SquareCheck}
        kind={label(what)}
        title={`This ${what} is not available`}
        summary={`It does not exist, was removed, or you may not see it.`}
        actions={<Full href={`${data.base}/c/${data.company.id}`} text="Open the company" />}
        close={close(data)}
      />
    </>
  );
}

// ---------------------------------------------------------------- company
async function CompanyInspector({ data }: { data: MapData }) {
  const d = data;
  const timeline = d.project
    ? await api(TimelinePage, `/v1/projects/${encodeURIComponent(d.project.id)}/timeline?limit=5`, {
        tenantId: d.tenantId,
      }).then((r) => (r.ok ? r.data.items : null))
    : null;
  const flight = d.tasks.filter((t) =>
    ['in_review', 'running', 'ready', 'failed'].includes(t.state),
  );
  const running = d.tasks.filter((t) => t.state === 'running' || t.state === 'ready').length;
  const counts = d.dash?.counts.tasksByState ?? {};
  const live = d.agents.filter((a) => a.status !== 'retired');
  return (
    <>
      <Head
        icon={Building2}
        kind="Company"
        title={d.company.name}
        summary={[
          `${label(d.company.status)}.`,
          d.objective
            ? `Objective ${d.objective.title}: ${d.objective.status}${d.objective.targetDate ? `, target ${d.objective.targetDate}` : ', no target date'}.`
            : null,
          d.project ? `Project ${d.project.name}: ${d.project.status}.` : 'No project yet.',
        ]
          .filter(Boolean)
          .join(' ')}
        actions={<Full href={`${d.base}/c/${d.company.id}`} />}
        close={null}
      />
      <Sec title="Needs you" count={d.queue.length}>
        {d.queue.length === 0 ? (
          <Note title="Nothing needs you here.">No item in {d.company.name} waits for you.</Note>
        ) : (
          <ul className="cmap-needs">
            {d.queue.slice(0, 5).map((i) => (
              <li
                key={`${i.kind}-${i.record.id}`}
                data-tone={
                  i.kind === 'verification_due' || i.kind === 'failed_run' ? 'fail' : 'wait'
                }
              >
                <b>
                  {queueKindLabel(i)}: {i.record.title.replace(/ · /g, ', ')}
                </b>
                <p>{i.detail}</p>
                <p className="cmap-faint">
                  {[d.company.name, i.project?.name].filter(Boolean).join(' › ')}, waiting{' '}
                  {elapsed(i.waitingSince)}
                </p>
                <Link href={queueHref(d.tenantId, i)} className={outline}>
                  Open<span className="sr-only"> {i.record.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Sec>
      <Sec
        title="AI team"
        count={live.length}
        more={
          <Link href={`${d.prefix}team`} scroll={false}>
            Open team frame
          </Link>
        }
      >
        {live.length === 0 ? (
          <Note title="No AI employees yet.">
            <Link href={`${d.base}/c/${d.company.id}/agents`}>
              Hire one on the AI employees page
            </Link>
            .
          </Note>
        ) : (
          <ul className="cmap-rows">
            {live.map((a) => (
              <Row
                key={a.id}
                href={`${d.prefix}agent:${a.id}`}
                title={a.name}
                sub={[a.roleTitle, d.cannotRun(a)?.toLowerCase() ?? a.modelRoute].join(', ')}
                right={<StatusWord status={d.agentStatus(a)} />}
              />
            ))}
          </ul>
        )}
      </Sec>
      <Sec
        title="Work in flight"
        more={
          d.project ? (
            <Link href={`${d.prefix}work`} scroll={false}>
              Open work frame
            </Link>
          ) : undefined
        }
      >
        {running === 0 && (
          <Note title="Nobody is running a task, and nothing is ready.">
            {d.project
              ? `${plural(counts.in_review ?? 0, 'task')} in review and ${counts.proposed ?? 0} proposed in ${d.project.name}.`
              : 'This company has no project yet.'}
          </Note>
        )}
        {flight.length > 0 && (
          <ul className="cmap-rows">
            {flight.slice(0, 6).map((t) => (
              <Row
                key={t.id}
                href={`${d.prefix}task:${t.id}`}
                title={t.title}
                sub={`Version ${t.version}`}
                right={<StatusWord status={taskTone(t)} />}
              />
            ))}
          </ul>
        )}
      </Sec>
      {d.project && (
        <Sec title="Recent activity">
          {timeline === null ? (
            <Note title="Activity could not be read." />
          ) : timeline.length === 0 ? (
            <Note title="No activity yet." />
          ) : (
            <ul className="cmap-rows">
              {timeline.map((x) => (
                <Row key={x.id} title={activityWords(x.summary)} sub={ago(x.at)} />
              ))}
            </ul>
          )}
        </Sec>
      )}
      {d.dash && (
        <Sec title="Spend">
          <dl className="cmap-kv">
            <dt>Runs in {d.project?.name}</dt>
            <dd>{d.dash.counts.runs.toLocaleString('en')}</dd>
            <dt>Tokens</dt>
            <dd>
              {(d.dash.usage.promptTokens + d.dash.usage.completionTokens).toLocaleString('en')}
            </dd>
            <dt>Cost since the project started</dt>
            <dd>{usd(d.dash.usage.costMicros)}</dd>
          </dl>
          <SpendMonth data={d} />
        </Sec>
      )}
    </>
  );
}

/** "$X of $Y this month, $Z left", or why it cannot be said. */
function SpendMonth({ data: d }: { data: MapData }) {
  if (!d.spend) return <p className="cmap-faint">This month's spend could not be read.</p>;
  const warn = limitWarning(d);
  return (
    <>
      <p>{monthSpend(d.spend).long}</p>
      {warn && (
        <p>
          <StatusWord status={warn.status} /> {warn.text}
        </p>
      )}
    </>
  );
}

/** The monthly limit is used up, or less than one run's cost budget is left (ADR-0216). */
function limitWarning(d: MapData): { status: Status; text: string } | null {
  if (limitUsedUp(d.spend))
    return {
      status: { tone: 'fail', word: 'Monthly limit used up' },
      text: 'Runs on paid models are refused until next month or until an owner or admin raises the limit on the Usage page. Free local models still run.',
    };
  if (limitLow(d.spend, d.policy.maxCostMicros))
    return {
      status: { tone: 'wait', word: 'Monthly limit nearly used' },
      text: `Less than one run's cost budget (${usd(d.policy.maxCostMicros)}) is left; paid calls that do not fit are refused.`,
    };
  return null;
}

/** Why this AI employee cannot run now, in one sentence; null when it can. */
function cantRun(d: MapData, a: AgentT): string | null {
  if (a.status === 'paused') return `${a.name} is paused and cannot run.`;
  if (d.cannotRun(a) === 'Model not allowed')
    return `${a.name} cannot run: none of their models (${a.modelRoutes.join(', ')}) is allowed by the execution policy.`;
  const paid = d.paidAllowed(a);
  if (limitUsedUp(d.spend) && paid.length > 0)
    return `${a.name} cannot run: the monthly spend limit of ${d.project?.name ?? 'this project'} is used up and their ${paid.length > 1 ? `models ${paid.join(', ')} cost` : `model ${paid[0]} costs`} money.`;
  return null;
}

function taskTone(t: Pick<TaskT, 'state'>): Status {
  switch (t.state) {
    case 'in_review':
      return { tone: 'wait', word: 'In review' };
    case 'failed':
      return { tone: 'fail', word: 'Failed' };
    case 'accepted':
      return { tone: 'ok', word: 'Accepted' };
    default:
      return { tone: 'none', word: taskStateWord(t.state) };
  }
}

// ---------------------------------------------------------------- team
function TeamInspector({ data: d }: { data: MapData }) {
  const live = d.agents.filter((a) => a.status !== 'retired');
  const people = d.members.filter((m) => m.state === 'active');
  const runs = d.dash?.recentRuns ?? [];
  const allowed = new Set(d.policy.allowedModelRoutes);
  return (
    <>
      <Head
        icon={Frame}
        kind="Frame"
        title="Team"
        summary={`${plural(people.length, 'person', 'people')} and ${plural(live.length, 'AI employee')} in ${d.company.name}.`}
        actions={<Full href={`${d.base}/c/${d.company.id}/agents`} />}
        close={close(d)}
      />
      <Sec title="AI employees" count={live.length}>
        {live.length === 0 ? (
          <Note title="No AI employees yet." />
        ) : (
          <ul className="cmap-cards">
            {live.map((a) => {
              const why = d.cannotRun(a);
              const n = runs.filter((r) => r.agentId === a.id).length;
              return (
                <li key={a.id}>
                  <div className="cmap-card-top">
                    <Link href={`${d.prefix}agent:${a.id}`} scroll={false}>
                      {a.name}
                    </Link>
                    <StatusWord status={d.agentStatus(a)} />
                  </div>
                  <dl className="cmap-kv">
                    <dt>Role</dt>
                    <dd>{a.roleTitle}</dd>
                    <dt>Model</dt>
                    <dd>
                      <span className="font-mono">{a.modelRoute}</span>,{' '}
                      {a.modelRoutes.some((r) => allowed.has(r)) ? 'allowed' : 'not allowed'}
                    </dd>
                    <dt>Tools</dt>
                    <dd>{a.allowedTools.map((x) => toolLabel.get(x) ?? x).join('; ') || 'None'}</dd>
                    <dt>Recent runs</dt>
                    <dd>
                      {n} of the last 20 in {d.project?.name ?? 'this project'}
                    </dd>
                    {why && (
                      <>
                        <dt>Why it can't run</dt>
                        <dd>
                          {why === 'Paused'
                            ? 'It is paused.'
                            : `None of its models (${a.modelRoutes.join(', ')}) is allowed by the execution policy.`}
                        </dd>
                      </>
                    )}
                  </dl>
                </li>
              );
            })}
          </ul>
        )}
      </Sec>
      <Sec title="People" count={people.length}>
        <ul className="cmap-rows">
          {people.map((m) => (
            <Row
              key={m.userId}
              href={`${d.prefix}person:${m.userId}`}
              title={m.userId === d.me.id ? `${m.displayName} (you)` : m.displayName}
              sub={[label(m.role), d.reviewers?.includes(m.userId) ? 'may review work' : null]
                .filter(Boolean)
                .join(', ')}
            />
          ))}
        </ul>
      </Sec>
    </>
  );
}

// ---------------------------------------------------------------- agent
async function AgentInspector({ data: d, id }: { data: MapData; id: string }) {
  const a = d.agents.find((x) => x.id === id);
  if (!a) return <Gone data={d} what="AI employee" />;
  // ADR-0216: every run of this AI employee across the company's projects, newest first.
  const read = (cursor: string | null) =>
    api(
      AgentRunHistory,
      `/v1/agents/${encodeURIComponent(a.id)}/runs?limit=${HISTORY_PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      { tenantId: d.tenantId },
    ).then((r) => (r.ok ? r.data : null));
  // The newest page gives the latest run and the totals; `?runs=` pages back from there.
  const [history, older] = await Promise.all([
    read(null),
    d.runsCursor ? read(d.runsCursor) : null,
  ]);
  const page = d.runsCursor ? older : history;
  const runs = page?.items ?? [];
  const totals = history?.totals ?? null;
  const latest = history?.items[0] ?? null;
  const agentHref = `${d.prefix}agent:${a.id}`;
  const events = latest
    ? await api(
        RunEventList,
        `/v1/agent-runs/${encodeURIComponent(latest.id)}/events?after=-1&limit=20`,
        { tenantId: d.tenantId },
      ).then((r) => (r.ok ? r.data : null))
    : null;
  const allowed = a.modelRoutes.some((r) => d.policy.allowedModelRoutes.includes(r));
  const status = d.agentStatus(a);
  const held = d.tasks.filter((t) => t.assigneeAgentId === a.id && t.state !== 'accepted');
  const why = cantRun(d, a);
  return (
    <>
      <Head
        icon={Bot}
        kind="AI employee"
        title={a.name}
        summary={`${a.roleTitle} on ${a.modelRoute}, model ${allowed ? 'allowed' : 'not allowed'}. Hired ${shortTime(a.createdAt)}.`}
        actions={
          <>
            {latest && (
              <Link href={`${d.prefix}run:${latest.id}`} scroll={false} className={outline}>
                Open latest run
              </Link>
            )}
            <Full href={`${d.base}/c/${d.company.id}/agents`} />
          </>
        }
        close={close(d)}
      />
      <Sec title="Status now" more={<StatusWord status={status} />}>
        <p>
          {why
            ? why
            : status.word === 'Running'
              ? `${a.name} is working on a run now.`
              : 'Not working.'}{' '}
          {held.length > 0 && (
            <>
              Holds{' '}
              {held.map((t, i) => (
                <span key={t.id}>
                  {i > 0 && ', '}
                  <Link href={`${d.prefix}task:${t.id}`} scroll={false}>
                    {t.title}
                  </Link>{' '}
                  ({taskStateWord(t.state).toLowerCase()})
                </span>
              ))}
              .
            </>
          )}
        </p>
      </Sec>
      <GiveTask data={d} agent={a} />
      <Sec title="Stats">
        {totals === null ? (
          <Note title="The run history could not be read." />
        ) : totals.runs === 0 ? (
          <p>{a.name} has not run yet.</p>
        ) : (
          <>
            <div className="cmap-stats">
              <div>
                <b>{statNumber(totals.runs)}</b>
                <span>runs</span>
              </div>
              <div>
                <b>{statNumber(totals.succeeded)}</b>
                <span>succeeded</span>
              </div>
              <div>
                <b>{statNumber(totals.failed)}</b>
                <span>failed</span>
              </div>
              <div>
                <b>
                  {totals.averageSeconds === null
                    ? 'None'
                    : `${statNumber(totals.averageSeconds)} s`}
                </b>
                <span>average run</span>
              </div>
              <div>
                <b>{statNumber(totals.promptTokens + totals.completionTokens)}</b>
                <span>tokens</span>
              </div>
              <div>
                <b>{statUsd(totals.costMicros, usd)}</b>
                <span>spend</span>
              </div>
            </div>
            <p className="cmap-faint">
              Every run of {a.name} in {plural(totals.projects, 'project')} of {d.company.name}.
              Succeeded means the run finished; a person still reviews its work. The average covers{' '}
              {plural(totals.ended, 'ended run')}, from queueing to the end.
            </p>
          </>
        )}
      </Sec>
      {latest && (
        <Sec
          title="Latest run's steps"
          more={
            <Link href={`${d.prefix}run:${latest.id}`} scroll={false}>
              Open run
            </Link>
          }
        >
          {events === null ? (
            <Note title="The steps could not be read." />
          ) : (
            <ol className="cmap-steps">
              {events.items.map((e) => (
                <li key={e.seq}>
                  <span className="font-mono">{clockTime(e.createdAt)}</span>
                  {eventWords(e.type)}
                </li>
              ))}
              {events.hasMore && (
                <li>
                  <Link href={`${d.base}/run/${latest.id}`}>All steps on the run page</Link>
                </li>
              )}
            </ol>
          )}
        </Sec>
      )}
      {(totals === null || totals.runs > 0) && (
        <Sec title="Run history" count={totals?.runs}>
          {page === null ? (
            <Note title="The run history could not be read.">
              {d.runsCursor && (
                <Link href={agentHref} scroll={false}>
                  Show the newest runs
                </Link>
              )}
            </Note>
          ) : runs.length === 0 ? (
            <Note title="No older runs." />
          ) : (
            <ul className="cmap-rows">
              {runs.map((r) => (
                <Row
                  key={r.id}
                  href={`${d.prefix}run:${r.id}`}
                  title={r.taskTitle}
                  sub={[
                    r.projectId === d.project?.id ? null : r.projectName,
                    shortTime(r.createdAt),
                    runSeconds(r) !== null ? `${runSeconds(r)} s` : null,
                    r.failureReason ? runFailureText(r.failureReason) : null,
                  ]
                    .filter(Boolean)
                    .join(', ')}
                  right={<StatusWord status={runStatus(r, false)} />}
                />
              ))}
            </ul>
          )}
          {page && (page.nextCursor || d.runsCursor) && (
            <p className="cmap-faint">
              {d.runsCursor
                ? 'Older runs are listed.'
                : `The latest ${runs.length} runs are listed.`}{' '}
              {page.nextCursor && (
                <Link
                  href={`${agentHref}&runs=${encodeURIComponent(page.nextCursor)}`}
                  scroll={false}
                >
                  Show older runs
                </Link>
              )}
              {page.nextCursor && d.runsCursor && ' · '}
              {d.runsCursor && (
                <Link href={agentHref} scroll={false}>
                  Show the newest runs
                </Link>
              )}
            </p>
          )}
        </Sec>
      )}
      <Sec title="Tools" count={a.allowedTools.length}>
        {a.allowedTools.length === 0 ? (
          <Note title="No tools granted." />
        ) : (
          <ul className="cmap-plain">
            {a.allowedTools.map((x) => (
              <li key={x}>{toolLabel.get(x) ?? x}</li>
            ))}
          </ul>
        )}
      </Sec>
      <Sec title="Limits per run">
        <dl className="cmap-kv">
          <dt>Model steps</dt>
          <dd className="font-mono">{d.policy.maxSteps}</dd>
          <dt>Tool calls</dt>
          <dd className="font-mono">{d.policy.maxToolCalls}</dd>
          <dt>Tokens</dt>
          <dd className="font-mono">{d.policy.maxTotalTokens.toLocaleString('en')}</dd>
          <dt>Cost</dt>
          <dd className="font-mono">{usd(d.policy.maxCostMicros)}</dd>
          <dt>Time</dt>
          <dd className="font-mono">{d.policy.maxDurationSeconds} s</dd>
        </dl>
      </Sec>
    </>
  );
}

/** Runs listed in the agent inspector (the totals above cover all of them). */
const HISTORY_PAGE = 20;

/**
 * "Give <agent> a task" (ADR-0216): create a task in the project, make it ready and start a run
 * with this AI employee. Hidden with the real reason when the viewer may not, or the agent
 * cannot run; the API re-checks every step.
 */
function GiveTask({ data: d, agent: a }: { data: MapData; agent: AgentT }) {
  const why = !d.project
    ? `${d.company.name} has no project to give work in yet.`
    : d.role === 'auditor'
      ? 'Auditors read work; giving tasks and starting runs needs a member, admin or owner.'
      : cantRun(d, a)
        ? // The reason itself is the one sentence under "Status now".
          `A run cannot start now, so no task is created. Status now above says why.`
        : null;
  return (
    <Sec title={`Give ${a.name} a task`}>
      {why || !d.project ? (
        <Note title="You cannot give a task here.">{why}</Note>
      ) : (
        <>
          <p>
            Creates a task in {d.project.name}, makes it ready and starts {a.name}&apos;s run. The
            work stays unverified until a person reviews it.
          </p>
          <FormOverlay
            kind="sheet"
            variant="default"
            trigger={`Give ${a.name} a task`}
            title={`Give ${a.name} a task`}
            description={`A new task in ${d.project.name}. ${a.name} starts on it right away, within the execution policy's limits and the project's spend limit.`}
          >
            <ActionForm
              id="give-task"
              action={giveTaskAction.bind(null, d.tenantId, d.project.id, a.id, a.name, d.prefix)}
              idempotencyKey={randomUUID()}
              submit="Create and start"
              pending="Starting…"
              fields={[
                { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 300 },
                {
                  kind: 'textarea',
                  name: 'description',
                  label: 'Description (optional)',
                  maxLength: 10000,
                },
                {
                  kind: 'textarea',
                  name: 'acceptanceCriteria',
                  label: 'Acceptance criteria (optional)',
                  help: 'One per line. A reviewer checks the result against these before accepting.',
                  maxLength: 10000,
                },
              ]}
            />
          </FormOverlay>
        </>
      )}
    </Sec>
  );
}

// ---------------------------------------------------------------- work
function WorkInspector({ data: d }: { data: MapData }) {
  if (!d.project || !d.dash) return <Gone data={d} what="project" />;
  const counts = d.dash.counts.tasksByState;
  const states = [
    'proposed',
    'ready',
    'running',
    'blocked',
    'failed',
    'in_review',
    'accepted',
  ] as const;
  const max = Math.max(1, ...states.map((s) => counts[s] ?? 0));
  const total = Object.values(counts).reduce((s, n) => s + (n ?? 0), 0);
  const of = (...s: string[]) => d.tasks.filter((t) => s.includes(t.state));
  const waits = new Map<string, string[]>();
  for (const b of d.dash.blockers)
    for (const r of b.reasons)
      if (r.kind === 'dependency')
        waits.set(b.task.id, [...(waits.get(b.task.id) ?? []), r.task.title]);
  // Identical tasks (same title and state) are listed once, as on the map.
  const list = (tasks: TaskT[]) => {
    const groups: { t: TaskT; n: number }[] = [];
    for (const t of tasks) {
      const g = groups.find((x) => x.t.title === t.title && x.t.state === t.state);
      if (g) g.n += 1;
      else groups.push({ t, n: 1 });
    }
    return (
      <ul className="cmap-rows">
        {groups.map(({ t, n }) => (
          <Row
            key={t.id}
            href={`${d.prefix}task:${t.id}`}
            title={t.title}
            sub={[
              n > 1 ? `${n} copies` : `Version ${t.version}`,
              waits.has(t.id) ? `waits on ${(waits.get(t.id) ?? []).join(', ')}` : null,
            ]
              .filter(Boolean)
              .join(', ')}
            right={<StatusWord status={taskTone(t)} />}
          />
        ))}
      </ul>
    );
  };
  const moving = of('ready', 'running');
  return (
    <>
      <Head
        icon={Frame}
        kind="Frame"
        title={`Work in ${d.project.name}`}
        summary={`${plural(total, 'task')}: ${d.tasks.filter((t) => t.state !== 'accepted').length} active and ${counts.accepted ?? 0} accepted.${counts.cancelled ? ` ${plural(counts.cancelled, 'cancelled task')} ${counts.cancelled === 1 ? 'is' : 'are'} not on the map.` : ''}`}
        actions={<Full href={`${d.base}/p/${d.project.id}?tab=tasks`} />}
        close={close(d)}
      />
      {moving.length === 0 && (
        <Sec title="Ready and running">
          <Note title="Nothing ready, nothing running.">
            No task is ready to start and no AI employee is working.
          </Note>
        </Sec>
      )}
      <Sec title="By state">
        <div
          className="cmap-bars"
          role="img"
          aria-label={`Tasks by state: ${states.map((s) => `${counts[s] ?? 0} ${taskStateWord(s).toLowerCase()}`).join(', ')}`}
        >
          {states.map((s) => (
            <div key={s} className="cmap-bar" data-state={s}>
              <span>{taskStateWord(s)}</span>
              <span className="cmap-track">
                <i style={{ transform: `scaleX(${(counts[s] ?? 0) / max})` }} />
              </span>
              <b>{counts[s] ?? 0}</b>
            </div>
          ))}
        </div>
      </Sec>
      <Sec title="Spend this month">
        <SpendMonth data={d} />
      </Sec>
      {of('failed', 'blocked').length > 0 && (
        <Sec title="Failed or blocked" count={of('failed', 'blocked').length}>
          {list(of('failed', 'blocked'))}
        </Sec>
      )}
      <Sec title="In review" count={of('in_review').length}>
        {of('in_review').length ? (
          list(of('in_review'))
        ) : (
          <Note title="Nothing waits for review." />
        )}
      </Sec>
      {moving.length > 0 && (
        <Sec title="Ready and running" count={moving.length}>
          {list(moving)}
        </Sec>
      )}
      <Sec title="Proposed" count={of('proposed').length}>
        {of('proposed').length ? list(of('proposed')) : <Note title="Nothing proposed." />}
      </Sec>
      <Sec title="Accepted" count={counts.accepted ?? 0}>
        {of('accepted').length ? (
          <>
            {list(of('accepted'))}
            {(counts.accepted ?? 0) > of('accepted').length && (
              <p className="cmap-faint">The latest {of('accepted').length} are shown.</p>
            )}
          </>
        ) : (
          <Note title="Nothing accepted yet." />
        )}
      </Sec>
    </>
  );
}

// ---------------------------------------------------------------- task
async function TaskInspector({ data: d, id }: { data: MapData; id: string }) {
  const T = { tenantId: d.tenantId };
  const [detail, evidence] = await Promise.all([
    api(TaskDetail, `/v1/tasks/${encodeURIComponent(id)}`, T),
    api(TaskEvidence, `/v1/tasks/${encodeURIComponent(id)}/evidence`, T),
  ]);
  if (!detail.ok) return <Gone data={d} what="task" />;
  const { task, runs, dependsOn, blocks } = detail.data;
  const name = (uid: string) =>
    uid === d.me.id
      ? 'you'
      : (d.members.find((m) => m.userId === uid)?.displayName ?? 'a former member');
  const agent = task.assigneeAgentId ? d.agents.find((a) => a.id === task.assigneeAgentId) : null;
  const last = runs.reduce<(typeof runs)[number] | null>(
    (x, r) => (!x || r.createdAt > x.createdAt ? r : x),
    null,
  );
  const since = d.dash?.pendingReviews.find((r) => r.id === task.id)?.since ?? task.updatedAt;
  const inReview = task.state === 'in_review';
  // Only someone who may decide the review is offered "Review this task".
  const canDecide = d.approvals.some((a) => a.canDecide && a.subject.taskId === task.id);
  const items = evidence.ok ? evidence.data.evidence : null;
  const reviewers = (d.reviewers ?? []).filter((u) => u !== task.createdBy);
  const status: Status = inReview ? { tone: 'wait', word: 'Waiting for review' } : taskTone(task);
  return (
    <>
      <Head
        icon={SquareCheck}
        kind={`Task, version ${task.version}`}
        title={task.title}
        summary={[
          `Created by ${name(task.createdBy)}.`,
          agent ? `Done by ${agent.name}.` : null,
          inReview ? `In review for ${elapsed(since)}.` : `${taskStateWord(task.state)}.`,
        ]
          .filter(Boolean)
          .join(' ')}
        actions={
          <>
            {inReview && canDecide && (
              <Link href={`${d.base}/task/${task.id}`} className={primary}>
                Review this task
              </Link>
            )}
            <Full
              href={`${d.base}/task/${task.id}`}
              {...(inReview && !canDecide ? { text: 'Open the task' } : {})}
            />
          </>
        }
        close={close(d)}
      />
      <Sec title="Status" more={<StatusWord status={status} />}>
        <p>
          {inReview
            ? `${agent?.name ?? 'The AI employee'} says this is done. It stays unverified until a person accepts it.`
            : task.state === 'accepted'
              ? 'A person accepted this work.'
              : task.state === 'proposed'
                ? 'Proposed: a person makes it ready before anyone can run it.'
                : `${taskStateWord(task.state)}.`}
        </p>
      </Sec>
      <Sec title="Acceptance criteria" count={task.acceptanceCriteria.length}>
        {task.acceptanceCriteria.length ? (
          <ul className="cmap-plain">
            {task.acceptanceCriteria.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        ) : (
          <Note title="No acceptance criteria." />
        )}
        <p className="cmap-faint">Description: {task.description.trim() || 'none.'}</p>
      </Sec>
      <Sec
        title={`What ${agent?.name ?? 'the run'} produced`}
        more={
          last ? (
            <Link href={`${d.prefix}run:${last.id}`} scroll={false}>
              Open run
            </Link>
          ) : undefined
        }
      >
        {!last ? (
          <Note title="No run yet.">Nothing was produced for this task.</Note>
        ) : (
          <dl className="cmap-kv">
            <dt>Run</dt>
            <dd className="font-mono">
              {shortTime(last.createdAt)}
              {runSeconds(last) !== null ? `, ${runSeconds(last)} s` : ''}
            </dd>
            <dt>Usage</dt>
            <dd className="font-mono">
              {plural(last.usage.steps, 'step')}, {plural(last.usage.toolCalls, 'tool call')}
            </dd>
            <dt>Tokens</dt>
            <dd className="font-mono">
              {(last.usage.promptTokens + last.usage.completionTokens).toLocaleString('en')}
            </dd>
            <dt>Outcome</dt>
            <dd>
              <StatusWord status={runStatus(last, inReview)} />
            </dd>
          </dl>
        )}
      </Sec>
      <Sec title="Evidence" count={items?.length}>
        {items === null ? (
          <Note title="Evidence could not be read." />
        ) : items.length === 0 ? (
          <Note title="None recorded.">
            {last ? 'The run left no evidence to check against the criteria.' : 'No evidence yet.'}
          </Note>
        ) : (
          <ul className="cmap-rows">
            {items.slice(0, 8).map((e) => (
              <Row
                key={e.id}
                title={label(e.evidenceType.replace(/_/g, ' '))}
                sub={`${e.origin}, ${shortTime(e.observedAt)}`}
              />
            ))}
          </ul>
        )}
      </Sec>
      <Sec title="Who may review">
        <p>
          {task.reviewerUserId ? (
            <>
              <b>{name(task.reviewerUserId)}</b> is the named reviewer.
            </>
          ) : d.reviewers === null ? (
            'Any member who may review work, except the person who created it.'
          ) : reviewers.length ? (
            <>
              <b>{reviewers.map(name).join(', ')}</b>. {label(name(task.createdBy))} created the
              task, so
              {task.createdBy === d.me.id ? ' you' : ' they'} may review only while nobody else
              could.
            </>
          ) : (
            `Only ${name(task.createdBy)}, who created it, while nobody else may review.`
          )}
        </p>
      </Sec>
      {(dependsOn.length > 0 || blocks.length > 0) && (
        <Sec title="Waits on and waited on by">
          <ul className="cmap-rows">
            {dependsOn.map((x) => (
              <Row
                key={`d-${x.taskId}`}
                href={`${d.prefix}task:${x.taskId}`}
                title={x.title}
                sub={`This task waits on it (${taskStateWord(x.state).toLowerCase()})`}
              />
            ))}
            {blocks.map((x) => (
              <Row
                key={`b-${x.taskId}`}
                href={`${d.prefix}task:${x.taskId}`}
                title={x.title}
                sub={`Waits on this task (${taskStateWord(x.state).toLowerCase()})`}
              />
            ))}
          </ul>
        </Sec>
      )}
    </>
  );
}

// ---------------------------------------------------------------- run
async function RunInspector({ data: d, id }: { data: MapData; id: string }) {
  const T = { tenantId: d.tenantId };
  const run$ = `/v1/agent-runs/${encodeURIComponent(id)}`;
  const [run, events] = await Promise.all([
    api(AgentRun, run$, T),
    api(RunEventList, `${run$}/events?after=-1&limit=100`, T),
  ]);
  if (!run.ok) return <Gone data={d} what="run" />;
  const r = run.data;
  const inReview = d.tasks.some((t) => t.id === r.taskId && t.state === 'in_review');
  const secs = runSeconds(r);
  const meter = (
    used: number,
    limit: number | null,
    fmt: (n: number) => string = (n) => n.toLocaleString('en'),
  ) => (limit === null ? fmt(used) : `${fmt(used)} of ${fmt(limit)}`);
  return (
    <>
      <Head
        icon={CirclePlay}
        kind={`Run, ${shortTime(r.createdAt)}`}
        title={`${r.agentName}'s run`}
        summary={`On "${r.taskTitle}". Started by ${r.initiatedBy === d.me.id ? 'you' : (d.members.find((m) => m.userId === r.initiatedBy)?.displayName ?? 'a person')}.`}
        actions={
          <>
            <Link href={`${d.prefix}task:${r.taskId}`} scroll={false} className={outline}>
              Open its task
            </Link>
            <Full href={`${d.base}/run/${r.id}`} />
          </>
        }
        close={close(d)}
      />
      <Sec title="Outcome" more={<StatusWord status={runStatus(r, inReview)} />}>
        <p>
          {r.failureReason
            ? runFailureText(r.failureReason)
            : r.outcome === 'completed_unverified'
              ? 'The AI employee finished. Its output has no authority until a person accepts the task.'
              : r.state === 'running' || r.state === 'queued'
                ? 'The run has not ended yet.'
                : 'The run ended.'}
        </p>
      </Sec>
      <Sec title="Model">
        <dl className="cmap-kv">
          <dt>Model</dt>
          <dd className="font-mono">
            {r.modelProvider}:{r.modelId}
          </dd>
          <dt>Routes</dt>
          <dd className="font-mono">{r.modelRoutes.join(', ')}</dd>
        </dl>
      </Sec>
      <Sec title="Usage and limits">
        <dl className="cmap-kv">
          <dt>Model steps</dt>
          <dd className="font-mono">{meter(r.usage.steps, r.limits.maxSteps)}</dd>
          <dt>Tool calls</dt>
          <dd className="font-mono">{meter(r.usage.toolCalls, r.limits.maxToolCalls)}</dd>
          <dt>Tokens</dt>
          <dd className="font-mono">
            {meter(r.usage.promptTokens + r.usage.completionTokens, r.limits.maxTotalTokens)}
          </dd>
          <dt>Cost</dt>
          <dd className="font-mono">{meter(r.usage.costMicros, r.limits.maxCostMicros, usd)}</dd>
          <dt>Time</dt>
          <dd className="font-mono">
            {secs === null ? 'not ended' : `${secs} s`} of {r.limits.maxDurationSeconds} s
          </dd>
        </dl>
      </Sec>
      <Sec title="Events" count={events.ok ? events.data.items.length : undefined}>
        {!events.ok ? (
          <Note title="The events could not be read." />
        ) : events.data.items.length === 0 ? (
          <Note title="No events recorded yet." />
        ) : (
          <ol className="cmap-steps">
            {events.data.items.map((e) => (
              <li key={e.seq}>
                <span className="font-mono">{clockTime(e.createdAt)}</span>
                {eventWords(e.type)}
              </li>
            ))}
            {events.data.hasMore && (
              <li>
                <Link href={`${d.base}/run/${r.id}`}>More events on the run page</Link>
              </li>
            )}
          </ol>
        )}
        <p className="cmap-faint">Times are UTC, {when(r.createdAt).replace(/ UTC$/, '')}.</p>
      </Sec>
    </>
  );
}

// ---------------------------------------------------------------- approvals
function ApprovalsInspector({ data: d }: { data: MapData }) {
  const mine = d.approvals.filter((a) => a.canDecide);
  const others = d.approvals.filter((a) => !a.canDecide);
  const executed = d.executed;
  const who = (uid: string) =>
    uid === d.me.id
      ? 'you'
      : (d.members.find((m) => m.userId === uid)?.displayName ?? 'a former member');
  const requester = (r: z.infer<typeof ApprovalRequest>) =>
    r.requestedBy.type === 'human'
      ? who(r.requestedBy.id)
      : (d.agents.find((a) => a.id === r.requestedBy.id)?.name ?? 'an AI employee');
  const approvers = (r: z.infer<typeof ApprovalRequest>) => {
    const ids = [
      ...new Set(
        r.decisions
          .filter((x) => x.decision === 'approved' && x.policyVersion === r.policy.version)
          .map((x) => x.actorId),
      ),
    ];
    return ids.length ? ids.map(who).join(', ') : 'nobody recorded';
  };
  const rows = (list: Approval[]) => (
    <ul className="cmap-rows">
      {list.map((a) => (
        <Row
          key={`${a.kind}-${a.id}`}
          href={approvalHref(d.tenantId, a)}
          soft={false}
          title={a.title}
          sub={[approvalKind(a), approvalDetail(a, d.me.id), `Waiting ${elapsed(a.requestedAt)}`]
            .filter(Boolean)
            .map((x) => String(x).replace(/\.+$/, ''))
            .join('. ')}
          right={<StatusWord status={{ tone: 'wait', word: label(a.state.replace(/_/g, ' ')) }} />}
        />
      ))}
    </ul>
  );
  return (
    <>
      <Head
        icon={Stamp}
        kind="Frame"
        title="Approvals"
        summary={`${mine.length} waiting for you and ${others.length} waiting for others in ${d.company.name}.${executed ? ` ${d.executedCapped ? `${executed.length} or more` : executed.length} executed.` : ''}`}
        actions={<Full href={`${d.base}/approvals`} />}
        close={close(d)}
      />
      <Sec title="Waiting for you" count={mine.length}>
        {mine.length ? rows(mine) : <Note title="Nothing waits for you." />}
      </Sec>
      <Sec title="Waiting for others" count={others.length}>
        {others.length ? rows(others) : <Note title="Nothing waits for others." />}
      </Sec>
      <Sec title="Executed" count={executed?.length}>
        {executed === null ? (
          <Note title="Executed approvals could not be read." />
        ) : executed.length === 0 ? (
          <Note title="Nothing executed yet.">No approved action in {d.company.name} was run.</Note>
        ) : (
          <>
            <ul className="cmap-rows">
              {executed.map((r) => (
                <Row
                  key={r.id}
                  href={`${d.base}/approvals/${r.id}`}
                  soft={false}
                  // A promotion whose revision and digest prefix coincide reads "x (x)": say it once.
                  title={r.title.replace(/\b(\w{6,}) \(\1\)/g, '$1')}
                  sub={[
                    `Requested by ${requester(r)}`,
                    `approved by ${approvers(r)}`,
                    r.execution
                      ? `executed by ${who(r.execution.by)} ${shortTime(r.execution.at)}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(', ')}
                  right={<StatusWord status={{ tone: 'ok', word: 'Executed' }} />}
                />
              ))}
            </ul>
            {d.executedCapped && (
              <p className="cmap-faint">
                The latest {executed.length} requests are listed; older ones are on the approvals
                page.
              </p>
            )}
          </>
        )}
      </Sec>
    </>
  );
}

// ---------------------------------------------------------------- application
function AppInspector({ data: d, id }: { data: MapData; id: string }) {
  const a = d.apps.find((x) => x.id === id);
  if (!a) return <Gone data={d} what="application" />;
  const waiting = d.approvals.filter((x) => x.subject.applicationId === a.id);
  const items = d.appItems.filter((x) => x.applicationId === a.id).map((x) => x.item);
  return (
    <>
      <Head
        icon={AppWindow}
        kind="Application"
        title={a.name}
        summary={`${label(a.lifecycleState)}. ${a.description.trim() || 'No description.'}`}
        actions={<Full href={`${d.base}/a/${a.id}`} />}
        close={close(d)}
      />
      <Sec title="Needs you" count={items.length}>
        {items.length === 0 ? (
          <Note title="Nothing about this application waits for you." />
        ) : (
          <ul className="cmap-needs">
            {items.map((i) => (
              <li
                key={`${i.kind}-${i.record.id}`}
                data-tone={
                  i.kind === 'verification_due' || i.kind === 'failed_run' ? 'fail' : 'wait'
                }
              >
                <b>
                  {queueKindLabel(i)}: {i.record.title.replace(/ · /g, ', ')}
                </b>
                <p>{i.detail}</p>
                <p className="cmap-faint">Waiting {elapsed(i.waitingSince)}</p>
                <Link href={queueHref(d.tenantId, i)} className={outline}>
                  Open deployment<span className="sr-only"> {i.record.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Sec>
      <Sec title="Waiting for approval" count={waiting.length}>
        {waiting.length ? (
          <ul className="cmap-rows">
            {waiting.map((x) => (
              <Row
                key={x.id}
                href={approvalHref(d.tenantId, x)}
                soft={false}
                title={x.title}
                sub={`${approvalKind(x)}, waiting ${elapsed(x.requestedAt)}`}
              />
            ))}
          </ul>
        ) : (
          <Note title="Nothing waits for approval." />
        )}
      </Sec>
    </>
  );
}

// ---------------------------------------------------------------- person, project, objective
function PersonInspector({ data: d, id }: { data: MapData; id: string }) {
  const m = d.members.find((x) => x.userId === id);
  if (!m) return <Gone data={d} what="person" />;
  const reviews = d.tasks.filter((t) => t.state === 'in_review' && t.reviewerUserId === id);
  return (
    <>
      <Head
        icon={User}
        kind="Person"
        title={m.displayName}
        summary={[
          `${label(m.role)}${m.userId === d.me.id ? ', you' : ''}.`,
          d.reviewers?.includes(m.userId) ? 'May review work.' : null,
        ]
          .filter(Boolean)
          .join(' ')}
        actions={<Full href={`${d.base}/people/${m.userId}`} />}
        close={close(d)}
      />
      <Sec title="Named reviewer of" count={reviews.length}>
        {reviews.length ? (
          <ul className="cmap-rows">
            {reviews.map((t) => (
              <Row key={t.id} href={`${d.prefix}task:${t.id}`} title={t.title} />
            ))}
          </ul>
        ) : (
          <Note title="No task in review names this person." />
        )}
      </Sec>
    </>
  );
}

function ProjectInspector({ data: d }: { data: MapData }) {
  if (!d.project || !d.dash) return <Gone data={d} what="project" />;
  const c = d.dash.counts;
  return (
    <>
      <Head
        icon={Folder}
        kind="Project"
        title={d.project.name}
        summary={`${label(d.project.status)}. ${d.project.description.trim() || 'No description.'}`}
        actions={<Full href={`${d.base}/p/${d.project.id}`} />}
        close={close(d)}
      />
      <Sec title="At a glance">
        <dl className="cmap-kv">
          <dt>Waiting for review</dt>
          <dd>{c.pendingReviews}</dd>
          <dt>Blocked</dt>
          <dd>{c.blocked}</dd>
          <dt>Open capability requests</dt>
          <dd>{c.openCapabilityRequests}</dd>
          <dt>Runs</dt>
          <dd>{c.runs}</dd>
          <dt>Spend since the project started</dt>
          <dd>{usd(d.dash.usage.costMicros)}</dd>
        </dl>
      </Sec>
      <Sec title="This month">
        <SpendMonth data={d} />
      </Sec>
    </>
  );
}

function ObjectiveInspector({ data: d }: { data: MapData }) {
  const o = d.objective;
  if (!o) return <Gone data={d} what="objective" />;
  return (
    <>
      <Head
        icon={Target}
        kind="Objective"
        title={o.title}
        summary={`${label(o.status)}, ${o.targetDate ? `target ${o.targetDate}` : 'no target date'}.`}
        actions={<Full href={`${d.base}/o/${o.id}`} />}
        close={close(d)}
      />
      <Sec title="Description">
        <p>{o.description.trim() || 'No description.'}</p>
      </Sec>
    </>
  );
}
