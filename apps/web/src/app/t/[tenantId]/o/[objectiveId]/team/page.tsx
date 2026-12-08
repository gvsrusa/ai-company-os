import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { Company, ObjectiveDetail, TeamBoard } from '@aicos/contracts';
import { PageHead, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { FocusOnHash } from '@/components/keep-in-view';
import { ListPane } from '@/components/list-pane';
import { LiveRefresh } from '@/components/live-refresh';
import { RailPlace } from '@/components/rail';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import { attempt, type Read } from '@/app/t/[tenantId]/c/[companyId]/cowork/work/read';
import { ObjectiveTabs } from '../objective-tabs';
import { AssignmentDetail } from './assignment';
import {
  STAGE_TEXT,
  anyLive,
  boardParams,
  dependencyHref,
  groupBoard,
  implementerText,
  selectHref,
  type Board,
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
  return { title: r.ok ? `Team · ${r.data.objective.title}` : 'Team' };
}

/** What a failed, denied or unknown-plan read says; an empty board is said by the board itself. */
function BoardState({
  read,
  asked,
  latest,
}: {
  read: Read<Board>;
  asked: boolean;
  latest: string;
}) {
  if (read.kind === 'denied')
    return asked ? (
      <p className="notice" role="status">
        That plan is not an applied plan of this objective, or you can’t see it.{' '}
        <Link href={latest}>Open the latest applied plan</Link>.
      </p>
    ) : (
      <p className="notice" role="status">
        You can’t see this objective’s team board. Your access may have changed; ask an owner.
      </p>
    );
  return (
    <p className="notice error" role="alert">
      The team board couldn’t be read just now. Nothing was changed; try again in a moment.
    </p>
  );
}

/**
 * The objective's Team tab (Cowork 16, direction C): an applied plan as a board. Assignments are
 * grouped by where they stand, each with its dependencies as links; the open assignment sits
 * beside the list from 1280 px and under its row when narrower. Plan and selection live in the
 * URL (`draft`, `task`), so Back, refresh and keyboard keep the reader's place. Actions are taken
 * on the existing plan, task, run and approval records, which check authority and versions.
 */
export default async function ObjectiveTeam({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
  searchParams: Promise<{ draft?: string | string[]; task?: string | string[] }>;
}) {
  const { tenantId, objectiveId } = await params;
  const { draft, task } = boardParams(await searchParams);
  const t = { tenantId };
  const [d, people] = await Promise.all([
    api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(objectiveId)}`, t).then(must),
    loadPeople(tenantId),
  ]);
  const o = d.objective;
  const company = must(await api(Company, `/v1/companies/${encodeURIComponent(o.companyId)}`, t));
  const read = await attempt(
    () =>
      api(
        TeamBoard,
        `/v1/objectives/${encodeURIComponent(objectiveId)}/team-board${draft ? `?${new URLSearchParams({ draftId: draft })}` : ''}`,
        t,
      ),
    unstable_rethrow,
  );
  const base = `/t/${tenantId}/o/${objectiveId}/team`;
  const board = read.kind === 'ok' ? read.data : null;
  const plan = board?.plan ?? null;
  const groups = board ? groupBoard(board.tasks) : [];
  const ordered = groups.flatMap((g) => g.items);
  const chosen = board?.tasks.find((x) => x.taskId === task);
  const open = chosen ?? ordered[0];

  return (
    <>
      <RailPlace companyId={company.id} label={o.title} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/o/${objectiveId}`}>{o.title}</Link> › <span>Team</span>
      </nav>
      <PageHead
        title={o.title}
        meta={
          plan ? (
            <>
              <span className="text-foreground">
                <span className="text-muted-foreground">Plan for</span> {plan.project.name}
              </span>
              <span className="text-foreground">
                <span className="text-muted-foreground">Applied</span>{' '}
                <span className="tabular-nums">{when(plan.appliedAt)}</span>
              </span>
            </>
          ) : undefined
        }
        readOnly={
          board && !board.viewer.canStart && !board.viewer.canReview
            ? 'Read-only: owners, admins and members launch and review work.'
            : undefined
        }
      />
      <ObjectiveTabs
        tenantId={tenantId}
        objectiveId={objectiveId}
        current="team"
        draftId={plan?.draftId ?? draft}
      />

      {!board ? (
        <BoardState read={read} asked={Boolean(draft)} latest={base} />
      ) : !plan ? (
        <p className="m-0 py-3 text-muted-foreground">
          No plan of this objective has been applied yet. Draft and apply one on the{' '}
          <Link href={`/t/${tenantId}/o/${objectiveId}`}>Overview</Link> tab; its tasks then appear
          here.
        </p>
      ) : (
        <div className="pane-split">
          <div className="pane-record">
            {board.plans.length > 1 && (
              <nav
                aria-label="Applied plans"
                className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-sm"
              >
                {board.plans.map((x) => (
                  <Link
                    key={x.draftId}
                    href={`${base}?${new URLSearchParams({ draft: x.draftId })}`}
                    aria-current={x.draftId === plan.draftId ? 'page' : undefined}
                    className="text-muted-foreground no-underline hover:text-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground"
                  >
                    Applied {when(x.appliedAt)} · {x.taskCount}{' '}
                    {x.taskCount === 1 ? 'task' : 'tasks'}
                  </Link>
                ))}
              </nav>
            )}
            <section className="sec" aria-labelledby="team-board-h">
              <div className="sec-head">
                <h2 id="team-board-h">Assignments</h2>
                <span className="text-[13px] text-muted-foreground tabular-nums">
                  {board.tasks.length} from this plan · read {when(board.observedAt)} ·{' '}
                  <Link href={`${base}/mail?${new URLSearchParams({ draft: plan.draftId })}`}>
                    Mail
                  </Link>{' '}
                  ·{' '}
                  <Link href={`${base}/delegation?${new URLSearchParams({ draft: plan.draftId })}`}>
                    Delegation
                  </Link>{' '}
                  ·{' '}
                  <Link href={`${base}/seats?${new URLSearchParams({ draft: plan.draftId })}`}>
                    Seats
                  </Link>
                </span>
              </div>
              <div className="sec-body">
                {board.tasks.length === 0 ? (
                  <p className="m-0 px-4 py-3 text-muted-foreground">
                    This plan created no tasks you can see.
                  </p>
                ) : (
                  <div className="inbox">
                    {groups.map((g) => (
                      <div key={g.name} className="list-group">
                        <p className="list-group-head">
                          {g.name} <span className="tabular-nums">{g.items.length}</span>
                        </p>
                        <ul>
                          {g.items.map((x) => {
                            const isOpen = x.taskId === open?.taskId;
                            const blocking = x.dependencies.filter(
                              (dep) => dep.status === 'blocking',
                            );
                            return (
                              <li
                                key={x.taskId}
                                id={`assignment-${x.taskId}`}
                                className="inbox-row scroll-mt-24"
                                data-open={isOpen || undefined}
                              >
                                <div className="min-w-0">
                                  <Link
                                    className="inbox-title [overflow-wrap:anywhere]"
                                    href={selectHref(base, plan.draftId, x.taskId)}
                                    aria-current={isOpen && chosen ? 'true' : undefined}
                                  >
                                    {x.title}
                                  </Link>
                                  <span className="block text-[13px] text-muted-foreground">
                                    {[implementerText(x), STAGE_TEXT[x.stage]].join(' · ')}
                                  </span>
                                  {blocking.length > 0 && (
                                    <span className="block text-[13px] text-muted-foreground">
                                      Waits for{' '}
                                      {blocking.map((dep, i) => (
                                        <span key={dep.taskId}>
                                          {i > 0 && ', '}
                                          <Link
                                            href={dependencyHref(tenantId, base, plan.draftId, dep)}
                                          >
                                            {dep.title}
                                          </Link>
                                        </span>
                                      ))}
                                    </span>
                                  )}
                                  {x.readiness.status !== 'waiting' && x.readiness.message && (
                                    <span className="block text-[13px] text-muted-foreground">
                                      {x.readiness.message}
                                    </span>
                                  )}
                                  {isOpen && (
                                    <div className={chosen ? undefined : 'max-xl:hidden'}>
                                      <AssignmentDetail
                                        tenantId={tenantId}
                                        objectiveId={objectiveId}
                                        draftId={plan.draftId}
                                        base={base}
                                        a={x}
                                        people={people}
                                        canStart={board.viewer.canStart}
                                        admission={x.run ? board.admission?.[x.run.id] : undefined}
                                      />
                                    </div>
                                  )}
                                </div>
                                <StatusBadge status={x.state} />
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>
          {board.tasks.length > 0 && (
            <ListPane
              label="Assignments in this plan"
              title="Assignments"
              href={`${base}?${new URLSearchParams({ draft: plan.draftId })}`}
              count={board.tasks.length}
              currentId={open?.taskId}
              groups={groups.map((g) => ({
                name: g.name,
                items: g.items.map((x) => ({
                  id: x.taskId,
                  href: selectHref(base, plan.draftId, x.taskId),
                  title: x.title,
                  state: x.state,
                })),
              }))}
            />
          )}
          {chosen && <FocusOnHash id={`assignment-${chosen.taskId}`} />}
          <LiveRefresh active={anyLive(board)} intervalMs={5000} />
        </div>
      )}
    </>
  );
}
