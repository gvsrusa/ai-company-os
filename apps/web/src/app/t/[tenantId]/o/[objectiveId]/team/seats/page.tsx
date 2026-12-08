import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import {
  Company,
  ObjectiveDetail,
  TeamAssignmentBoard,
  TeamList,
  type Team,
  type TeamSeat,
} from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, PageHead, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { ListPane } from '@/components/list-pane';
import { personLabel, type People } from '@/components/person';
import { RailPlace } from '@/components/rail';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import { attempt } from '@/app/t/[tenantId]/c/[companyId]/cowork/work/read';
import { ObjectiveTabs } from '../../objective-tabs';
import {
  addSeatAction,
  closeTeamAction,
  controlSeatAction,
  createTeamAction,
  editSeatAction,
} from './actions';
import {
  CONTROL_TEXT,
  EXECUTION_TEXT,
  EXECUTION_TONE,
  STATE_FILTERS,
  VIEWS,
  boardColumns,
  filterSeats,
  retainedHistory,
  seatHref,
  seatParams,
  type SeatParams,
} from './model';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
}): Promise<Metadata> {
  const { tenantId, objectiveId } = await params;
  const r = await api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(objectiveId)}`, {
    tenantId,
  });
  return { title: r.ok ? `Team seats · ${r.data.objective.title}` : 'Team seats' };
}

const quiet = 'm-0 text-[13px] text-muted-foreground';
const filterLink =
  'text-muted-foreground no-underline hover:text-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground';

interface Ctx {
  tenantId: string;
  objectiveId: string;
  base: string;
  p: SeatParams;
  team: Team;
  people: People;
  employees: { value: string; label: string }[];
}

/** One seat in full: what its run is doing, its generation, mail, approvals and controls. */
function SeatDetail({ s, ctx }: { s: TeamSeat; ctx: Ctx }) {
  const { tenantId, objectiveId, base, p, team, people } = ctx;
  const draft = team.draftId;
  const edit = (kind: 'promote' | 'employee' | 'remove') =>
    editSeatAction.bind(null, tenantId, objectiveId, team.id, s.id, team.rosterRevision, kind);
  const roster = team.viewer.canEditRoster && s.state !== 'removed';
  return (
    <article className="grid gap-3" aria-labelledby={`seat-${s.id}-h`} id={`seat-${s.id}`}>
      <h2 id={`seat-${s.id}-h`} className="m-0 text-base font-medium [overflow-wrap:anywhere]">
        {s.assignment.title ?? s.assignment.key} · {s.employee.name ?? 'Unknown employee'}
        {s.role === 'leader' ? ' · leader' : ''}
      </h2>
      <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <StatusBadge status={EXECUTION_TONE[s.execution]} text={EXECUTION_TEXT[s.execution]} />
        {s.state !== 'active' && (
          <StatusBadge status="revoked" text={s.state === 'paused' ? 'Paused' : 'Removed'} />
        )}
        <span className="tabular-nums text-muted-foreground">
          Generation {s.reasoningGeneration} since {when(s.generationStartedAt)}
        </span>
      </p>
      <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-muted-foreground">Assignment</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          <Link href={`/t/${tenantId}/task/${s.assignment.taskId}`}>
            {s.assignment.title ?? s.assignment.key}
          </Link>{' '}
          <Mono>{s.assignment.key}</Mono>
        </dd>
        <dt className="text-muted-foreground">Run</dt>
        <dd className="m-0">
          {s.run ? (
            <>
              <Link href={`/t/${tenantId}/run/${s.run.id}`}>{s.run.id.slice(0, 8)}</Link> · last
              heartbeat{' '}
              <span className="tabular-nums">
                {s.heartbeatAt ? when(s.heartbeatAt) : 'none yet'}
              </span>
            </>
          ) : (
            'None in this generation'
          )}
        </dd>
        <dt className="text-muted-foreground">Mailbox</dt>
        <dd className="m-0">
          {s.mailbox ? (
            <Link
              href={`${base.replace(/\/seats$/, '/mail')}?${new URLSearchParams({ draft, assignment: s.assignment.key })}`}
            >
              {s.mailbox.unacknowledged} unacknowledged
            </Link>
          ) : (
            'Only stewards of this assignment read its mail'
          )}
        </dd>
        <dt className="text-muted-foreground">Approvals</dt>
        <dd className="m-0">
          {s.approvals.eligible > 0 ? (
            <Link href={`/t/${tenantId}/approvals`}>{s.approvals.eligible} you may decide</Link>
          ) : (
            'None you may decide'
          )}
        </dd>
        <dt className="text-muted-foreground">Delegation</dt>
        <dd className="m-0">
          {s.delegation.asChild ? (
            <Link
              href={`${base.replace(/\/seats$/, '/delegation')}?${new URLSearchParams({ draft })}#delegation-${s.delegation.asChild.id}`}
            >
              From {s.delegation.asChild.leaderKey} · {s.delegation.asChild.status}
            </Link>
          ) : (
            'Not delegated work'
          )}
          {s.delegation.leading > 0 && ` · leads ${s.delegation.leading}`}
        </dd>
        {s.pause && (
          <>
            <dt className="text-muted-foreground">Paused</dt>
            <dd className="m-0">
              by {personLabel(s.pause.by, people)} {when(s.pause.at)} · no new run or delegation is
              admitted
            </dd>
          </>
        )}
        {s.removal && (
          <>
            <dt className="text-muted-foreground">Removed</dt>
            <dd className="m-0">
              by {personLabel(s.removal.by, people)} {when(s.removal.at)}
            </dd>
          </>
        )}
        {s.lastControl && (
          <>
            <dt className="text-muted-foreground">Last control</dt>
            <dd className="m-0">
              {CONTROL_TEXT[s.lastControl.kind]} by {personLabel(s.lastControl.by, people)}{' '}
              {when(s.lastControl.at)}
            </dd>
          </>
        )}
      </dl>
      {s.execution === 'dormant' && (
        <p className={quiet}>
          The run has recorded nothing for 10 minutes. That is not a failure: reset starts a new
          generation, after which wake starts a fresh run.
        </p>
      )}
      {s.allowedControls.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {s.allowedControls.map((k) => (
            <ActionForm
              key={k}
              id={`control-${s.id}-${k}`}
              action={controlSeatAction.bind(
                null,
                tenantId,
                objectiveId,
                team.id,
                s.id,
                s.version,
                k,
              )}
              idempotencyKey={randomUUID()}
              fields={[]}
              submit={CONTROL_TEXT[k]}
              pending="Recording…"
              compact
              secondary={k !== 'wake' && k !== 'retry'}
              destructive={k === 'reset'}
              {...(k === 'reset'
                ? {
                    confirm: {
                      title: `Reset this seat to generation ${s.reasoningGeneration + 1}?`,
                      description: retainedHistory(s),
                      action: 'Reset seat',
                    },
                  }
                : {})}
            />
          ))}
        </div>
      )}
      {roster && (
        <details>
          <summary className="cursor-pointer text-[13px]">Edit this seat</summary>
          <div className="grid gap-3 pt-2">
            <ActionForm
              id={`employee-${s.id}`}
              action={edit('employee')}
              fields={[
                {
                  kind: 'select',
                  name: 'agentId',
                  label: 'Employee',
                  options: ctx.employees,
                  defaultValue: s.employee.id,
                },
              ]}
              submit="Change employee"
              pending="Saving…"
              compact
              secondary
            />
            {s.role === 'member' && (
              <div className="flex flex-wrap gap-2">
                <ActionForm
                  id={`promote-${s.id}`}
                  action={edit('promote')}
                  fields={[]}
                  submit="Make leader"
                  pending="Saving…"
                  compact
                  secondary
                />
                <ActionForm
                  id={`remove-${s.id}`}
                  action={edit('remove')}
                  fields={[]}
                  submit="Remove seat"
                  pending="Removing…"
                  compact
                  destructive
                  confirm={{
                    title: 'Remove this seat?',
                    description:
                      'Its runs, mail and receipts stay. Further work from its runs is refused; outstanding reservations still settle.',
                    action: 'Remove seat',
                  }}
                />
              </div>
            )}
          </div>
        </details>
      )}
      <p className={quiet}>
        <Link href={seatHref(base, p, { seat: s.id, view: 'single' })}>Open on its own</Link>
      </p>
    </article>
  );
}

/** A seat in a list or board column: the selection key is the seat, not the employee. */
function SeatRow({ s, ctx }: { s: TeamSeat; ctx: Ctx }) {
  return (
    <li className="inbox-row">
      <Link
        href={seatHref(ctx.base, ctx.p, { seat: s.id })}
        aria-current={ctx.p.seat === s.id ? 'true' : undefined}
        className="grid min-w-0 gap-0.5 no-underline"
      >
        <span className="text-sm font-medium [overflow-wrap:anywhere]">
          {s.assignment.title ?? s.assignment.key}
          {s.role === 'leader' ? ' · leader' : ''}
        </span>
        <span className={quiet}>
          {s.employee.name ?? 'Unknown employee'} ·{' '}
          {s.state === 'active' ? EXECUTION_TEXT[s.execution] : s.state} · gen{' '}
          <span className="tabular-nums">{s.reasoningGeneration}</span>
          {s.approvals.eligible > 0 && ` · ${s.approvals.eligible} to decide`}
          {s.mailbox && s.mailbox.unacknowledged > 0 && ` · ${s.mailbox.unacknowledged} unread`}
        </span>
      </Link>
    </li>
  );
}

function SetupForm({
  tenantId,
  objectiveId,
  draftId,
  assignments,
}: {
  tenantId: string;
  objectiveId: string;
  draftId: string;
  assignments: { key: string; title: string; employee: { id: string; name: string } | null }[];
}) {
  const staffed = assignments.flatMap((a) => (a.employee ? [{ ...a, employee: a.employee }] : []));
  if (staffed.length === 0)
    return (
      <p className="m-0 py-3 text-muted-foreground">
        No assignment of this plan has an employee yet, so there is no seat to set up.
      </p>
    );
  const label = (a: (typeof staffed)[number]) => `${a.title} (${a.employee.name})`;
  return (
    <section className="sec" aria-labelledby="team-setup-h">
      <div className="sec-head">
        <h2 id="team-setup-h">Set up the team</h2>
      </div>
      <div className="sec-body px-4 py-3">
        <ActionForm
          id="team-setup"
          action={createTeamAction.bind(
            null,
            tenantId,
            objectiveId,
            draftId,
            `team-${randomUUID()}`,
            Object.fromEntries(staffed.map((a) => [a.key, a.employee.id])),
          )}
          fields={[
            { kind: 'text', name: 'name', label: 'Team name', required: true, maxLength: 120 },
            {
              kind: 'select',
              name: 'leader',
              label: 'Leader seat',
              options: staffed.map((a) => ({ value: a.key, label: label(a) })),
            },
            {
              kind: 'checkboxes',
              name: 'members',
              label: 'Member seats (one employee may hold several)',
              options: staffed.map((a) => ({ value: a.key, label: label(a) })),
              defaultValues: staffed.map((a) => a.key),
            },
          ]}
          submit="Set up team"
          pending="Setting up…"
        />
        <p className={quiet}>
          Workspace: the plan’s task records. Each seat is held by its assignment’s employee.
        </p>
      </div>
    </section>
  );
}

/**
 * Cowork 17c (ADR-0230 addendum): the seats leaf of the objective's Team view. A team over one
 * applied plan, its leader and member seats (one employee may hold several), per-seat recovery
 * and the aggregate decisions with their pinned results. The seat id selects across views.
 */
export default async function TeamSeats({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, objectiveId } = await params;
  const p = seatParams(await searchParams);
  const t = { tenantId };
  const [d, people] = await Promise.all([
    api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(objectiveId)}`, t).then(must),
    loadPeople(tenantId),
  ]);
  const o = d.objective;
  const company = must(await api(Company, `/v1/companies/${encodeURIComponent(o.companyId)}`, t));
  const q = p.draft ? `?${new URLSearchParams({ draftId: p.draft })}` : '';
  const [read, plan] = await Promise.all([
    attempt(
      () => api(TeamList, `/v1/objectives/${encodeURIComponent(objectiveId)}/teams${q}`, t),
      unstable_rethrow,
    ),
    attempt(
      () =>
        api(
          TeamAssignmentBoard,
          `/v1/objectives/${encodeURIComponent(objectiveId)}/team-assignments${q}`,
          t,
        ),
      unstable_rethrow,
    ),
  ]);
  const base = `/t/${tenantId}/o/${objectiveId}/team/seats`;
  const list = read.kind === 'ok' ? read.data : null;
  const team = list?.teams.find((x) => x.status === 'active') ?? list?.teams[0] ?? null;
  const assignments = plan.kind === 'ok' ? plan.data.assignments : [];
  const employees = [
    ...new Map(
      assignments.flatMap((a) => (a.employee ? [[a.employee.id, a.employee.name] as const] : [])),
    ),
  ].map(([value, label]) => ({ value, label }));
  const ctx: Ctx | null = team
    ? { tenantId, objectiveId, base, p: { ...p, draft: team.draftId }, team, people, employees }
    : null;
  const shown = team ? filterSeats(team.seats, p) : [];
  const selected =
    team?.seats.find((s) => s.id === p.seat) ?? (p.view === 'single' ? shown[0] : undefined);
  const members = team
    ? [...new Map(team.seats.map((s) => [s.employee.id, s.employee.name ?? 'Unknown'])).entries()]
    : [];

  return (
    <>
      <RailPlace companyId={company.id} label={o.title} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/o/${objectiveId}`}>{o.title}</Link> ›{' '}
        <Link
          href={`/t/${tenantId}/o/${objectiveId}/team${list?.draftId ? `?draft=${list.draftId}` : ''}`}
        >
          Team
        </Link>{' '}
        › <span>Seats</span>
      </nav>
      <PageHead
        title={o.title}
        lede="The team over the applied plan: one leader seat and member seats, each tied to one assignment. One employee may hold several seats; each seat recovers on its own without touching its siblings."
      />
      <ObjectiveTabs
        tenantId={tenantId}
        objectiveId={objectiveId}
        current="team"
        draftId={list?.draftId ?? p.draft}
      />
      {read.kind === 'denied' ? (
        <p className="notice" role="status">
          You can’t see this objective’s team. Your access may have changed; ask an owner.{' '}
          <Link href={`/t/${tenantId}/o/${objectiveId}`}>Back to the objective</Link>.
        </p>
      ) : !list ? (
        <p className="notice error" role="alert">
          The team couldn’t be read just now. Nothing was changed; try again in a moment.{' '}
          <Link href={base}>Reload</Link>
        </p>
      ) : !list.draftId ? (
        <p className="m-0 py-3 text-muted-foreground">
          No plan of this objective has been applied yet, so there are no assignments to seat.
        </p>
      ) : !team || team.status === 'closed' ? (
        <div className="grid gap-4">
          {team && (
            <p className={quiet}>
              {team.name} was closed
              {team.closed
                ? ` by ${personLabel(team.closed.by, people)} ${when(team.closed.at)}`
                : ''}
              ; its records stay.
            </p>
          )}
          {list.viewer.canCreate ? (
            plan.kind === 'ok' ? (
              <SetupForm
                tenantId={tenantId}
                objectiveId={objectiveId}
                draftId={list.draftId}
                assignments={assignments}
              />
            ) : (
              <p className="notice error" role="alert">
                The plan’s assignments couldn’t be read, so a team can’t be set up just now.
              </p>
            )
          ) : (
            <p className="m-0 py-3 text-muted-foreground">
              No team has been set up for this plan. An owner, an admin or a steward of an
              assignment sets one up.
            </p>
          )}
        </div>
      ) : (
        ctx && (
          <div className="pane-split">
            <div className="pane-record grid gap-5">
              <section className="grid gap-2" aria-labelledby="team-h">
                <h2 id="team-h" className="m-0 text-base font-medium [overflow-wrap:anywhere]">
                  {team.name}
                </h2>
                <p className={quiet}>
                  {team.seats.filter((s) => s.state !== 'removed').length} seats · workspace: task
                  records · roster revision{' '}
                  <span className="tabular-nums">{team.rosterRevision}</span> · set up by{' '}
                  {personLabel(team.createdBy, people)} {when(team.createdAt)}
                </p>
                {team.viewer.canClose && (
                  <ActionForm
                    id="team-close"
                    action={closeTeamAction.bind(
                      null,
                      tenantId,
                      objectiveId,
                      team.id,
                      team.rosterRevision,
                    )}
                    fields={[]}
                    submit="Close team"
                    pending="Closing…"
                    compact
                    secondary
                    confirm={{
                      title: 'Close this team?',
                      description:
                        'Roster edits and seat controls stop. Runs, mail, receipts and reviews stay; a new team may then be set up for this plan.',
                      action: 'Close team',
                    }}
                  />
                )}
              </section>
              <nav aria-label="Seat views and filters" className="grid gap-1 text-[13px]">
                <p className="m-0 flex flex-wrap gap-x-3">
                  <span className="text-muted-foreground">View</span>
                  {VIEWS.map((v) => (
                    <Link
                      key={v}
                      href={seatHref(base, ctx.p, { view: v })}
                      aria-current={p.view === v ? 'page' : undefined}
                      className={filterLink}
                    >
                      {v === 'parallel' ? 'Parallel' : v === 'single' ? 'Single' : 'Board'}
                    </Link>
                  ))}
                </p>
                <p className="m-0 flex flex-wrap gap-x-3">
                  <span className="text-muted-foreground">Member</span>
                  <Link
                    href={seatHref(base, ctx.p, { member: undefined })}
                    aria-current={!p.member ? 'page' : undefined}
                    className={filterLink}
                  >
                    Everyone
                  </Link>
                  {members.map(([id, name]) => (
                    <Link
                      key={id}
                      href={seatHref(base, ctx.p, { member: id })}
                      aria-current={p.member === id ? 'page' : undefined}
                      className={`${filterLink} [overflow-wrap:anywhere]`}
                    >
                      {name}
                    </Link>
                  ))}
                </p>
                <p className="m-0 flex flex-wrap gap-x-3">
                  <span className="text-muted-foreground">State</span>
                  <Link
                    href={seatHref(base, ctx.p, { state: undefined })}
                    aria-current={!p.state ? 'page' : undefined}
                    className={filterLink}
                  >
                    Any
                  </Link>
                  {STATE_FILTERS.map((s) => (
                    <Link
                      key={s}
                      href={seatHref(base, ctx.p, { state: s })}
                      aria-current={p.state === s ? 'page' : undefined}
                      className={filterLink}
                    >
                      {s.charAt(0).toUpperCase() + s.slice(1)}
                    </Link>
                  ))}
                </p>
              </nav>
              {shown.length === 0 && (
                <p className="m-0 py-3 text-muted-foreground">
                  No seat matches these filters.{' '}
                  <Link href={seatHref(base, { view: p.view, draft: team.draftId })}>
                    Clear filters
                  </Link>
                </p>
              )}
              {selected && <SeatDetail s={selected} ctx={ctx} />}
              {p.view === 'parallel' && shown.length > 0 && (
                // Not `.inbox`: inside a pane split that hides every row but the open one from
                // 1280 px, which would empty the seat list and board columns on desktop.
                <ul className="m-0 list-none p-0" aria-label="Seats">
                  {shown.map((s) => (
                    <SeatRow key={s.id} s={s} ctx={ctx} />
                  ))}
                </ul>
              )}
              {p.view === 'board' && shown.length > 0 && (
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {boardColumns(shown)
                    .filter((c) => c.seats.length > 0)
                    .map((c) => (
                      <section key={c.name} aria-label={c.name}>
                        <h3 className="list-group-head m-0">
                          {c.name} <span className="tabular-nums">{c.seats.length}</span>
                        </h3>
                        <ul className="m-0 list-none p-0">
                          {c.seats.map((s) => (
                            <SeatRow key={s.id} s={s} ctx={ctx} />
                          ))}
                        </ul>
                      </section>
                    ))}
                </div>
              )}
              {team.viewer.canEditRoster && (
                <details>
                  <summary className="cursor-pointer text-[13px]">Add a member seat</summary>
                  <div className="pt-2">
                    <ActionForm
                      id="seat-add"
                      action={addSeatAction.bind(
                        null,
                        tenantId,
                        objectiveId,
                        team.id,
                        team.rosterRevision,
                      )}
                      fields={[
                        {
                          kind: 'select',
                          name: 'assignmentKey',
                          label: 'Assignment',
                          options: assignments.map((a) => ({ value: a.key, label: a.title })),
                        },
                        { kind: 'select', name: 'agentId', label: 'Employee', options: employees },
                      ]}
                      submit="Add seat"
                      pending="Adding…"
                      compact
                      secondary
                    />
                  </div>
                </details>
              )}
              <section className="grid gap-2" aria-labelledby="aggregates-h">
                <h2 id="aggregates-h" className="m-0 text-base font-medium">
                  Aggregate decisions
                </h2>
                {team.aggregates.length === 0 ? (
                  <p className={quiet}>No aggregate review has been recorded for this plan yet.</p>
                ) : (
                  <ul className="m-0 grid list-none gap-3 p-0">
                    {team.aggregates.map((a) => (
                      <li key={a.id} className="grid gap-1">
                        <p className="m-0 text-sm">
                          <StatusBadge
                            status={a.decision === 'accepted' ? 'accepted' : 'rejected'}
                            text={a.decision === 'accepted' ? 'Accepted' : 'Returned'}
                          />{' '}
                          <Mono>{a.leaderKey}</Mono> by {personLabel(a.reviewerId, people)}{' '}
                          {when(a.createdAt)}
                        </p>
                        <ul className="m-0 list-none p-0 text-[13px]">
                          {a.selection.map((r) => (
                            <li key={r.resultId} className="[overflow-wrap:anywhere]">
                              <Link
                                href={`/t/${tenantId}/o/${objectiveId}/team/delegation/results/${r.resultId}`}
                              >
                                <Mono>{r.path}</Mono>
                              </Link>{' '}
                              from {r.childKey} · <Mono>{r.digest.slice(0, 19)}…</Mono>
                            </li>
                          ))}
                        </ul>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
            <ListPane
              label="Seats in this team"
              title="Seats"
              href={seatHref(base, { view: p.view, draft: team.draftId })}
              count={shown.length}
              currentId={selected?.id}
              groups={boardColumns(shown).map((c) => ({
                name: c.name,
                items: c.seats.map((s) => ({
                  id: s.id,
                  href: seatHref(base, ctx.p, { seat: s.id }),
                  title: `${s.assignment.title ?? s.assignment.key} · ${s.employee.name ?? ''}`,
                  state: s.state === 'active' ? EXECUTION_TONE[s.execution] : 'blocked',
                })),
              }))}
            />
          </div>
        )
      )}
    </>
  );
}
