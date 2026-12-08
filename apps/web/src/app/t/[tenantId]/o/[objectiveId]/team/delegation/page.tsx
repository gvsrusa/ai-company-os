import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import {
  Company,
  ObjectiveDetail,
  TeamAssignmentBoard,
  type TeamAssignment,
  type TeamAssignmentLeader,
} from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, PageHead, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { personLabel, type People } from '@/components/person';
import { RailPlace } from '@/components/rail';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import { attempt } from '@/app/t/[tenantId]/c/[companyId]/cowork/work/read';
import { ObjectiveTabs } from '../../objective-tabs';
import {
  admitDelegationAction,
  aggregateReviewAction,
  bindDelegationRunAction,
  proposeDelegationAction,
  reconcileDelegationsAction,
  removeDelegationAction,
  resolveConflictAction,
  reviewDelegationAction,
  stageResultAction,
} from './actions';
import { OUTCOME_TEXT, OUTCOME_TONE, delegationParams, usd } from './model';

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
  return { title: r.ok ? `Delegation · ${r.data.objective.title}` : 'Delegation' };
}

const quiet = 'm-0 text-[13px] text-muted-foreground';
const short = (digest: string) => `${digest.slice(0, 19)}…`;

interface Ctx {
  tenantId: string;
  objectiveId: string;
  draftId: string;
  people: People;
  /** When the board was read; the clock the form's bounds are computed from. */
  observedAt: string;
}

function Delegation({ a, ctx }: { a: TeamAssignment; ctx: Ctx }) {
  const { tenantId, objectiveId, people } = ctx;
  const bound = (fn: typeof admitDelegationAction) =>
    fn.bind(null, tenantId, objectiveId, a.id, a.generation);
  return (
    <li className="inbox-row" id={`delegation-${a.id}`}>
      <article className="grid min-w-0 gap-2" aria-labelledby={`delegation-${a.id}-h`}>
        <h4
          id={`delegation-${a.id}-h`}
          className="m-0 text-sm font-medium [overflow-wrap:anywhere]"
        >
          To {a.child.title ?? a.child.key}
          {a.child.employee ? ` (${a.child.employee.name})` : ''}
        </h4>
        <p className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {a.scope.summary}
        </p>
        <p className={quiet}>
          Cap <span className="tabular-nums">{usd(a.capMicros)}</span> · charged{' '}
          <span className="tabular-nums">{usd(a.spend.chargedMicros)}</span> · expires{' '}
          <span className="tabular-nums">{when(a.expiresAt)}</span>
          {a.scope.paths.length > 0 && (
            <>
              {' '}
              · paths{' '}
              {a.scope.paths.map((p, i) => (
                <span key={p}>
                  {i > 0 && ', '}
                  <Mono>{p}</Mono>
                </span>
              ))}
            </>
          )}
        </p>
        <p className={quiet}>
          Proposed by {a.proposedBy.kind === 'agent' ? 'the leader’s run for ' : ''}
          {personLabel(a.proposedBy.userId, people)}
          {a.review &&
            ` · ${a.status === 'rejected' ? 'rejected' : 'approved'} by ${personLabel(a.review.by, people)}`}
          {a.admission && ` · admitted by ${personLabel(a.admission.by, people)}`}
          {a.end && ` · ended (${a.end.reason.replace('_', ' ')}) ${when(a.end.at)}`}
        </p>
        {a.run && (
          <p className={quiet}>
            Run <Link href={`/t/${tenantId}/run/${a.run.id}`}>{a.run.id.slice(0, 8)}</Link> · last
            heartbeat{' '}
            <span className="tabular-nums">
              {a.run.lastHeartbeatAt ? when(a.run.lastHeartbeatAt) : 'none yet'}
            </span>
          </p>
        )}
        {a.settlement && (
          <p className={quiet}>
            Settled <span className="tabular-nums">{usd(a.settlement.settledMicros)}</span>
            {a.settlement.ambiguousMicros > 0 && (
              <>
                {' '}
                · <span className="tabular-nums">{usd(a.settlement.ambiguousMicros)}</span> of
                unknown outcome still charged
              </>
            )}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {a.viewer.canReview && (
            <ActionForm
              id={`review-${a.id}`}
              action={bound(reviewDelegationAction)}
              fields={[
                {
                  kind: 'select',
                  name: 'decision',
                  label: 'Decision',
                  options: [
                    { value: 'approve', label: 'Approve' },
                    { value: 'reject', label: 'Reject' },
                  ],
                },
                { kind: 'text', name: 'note', label: 'Note (optional)', maxLength: 1000 },
              ]}
              submit="Record decision"
              pending="Recording…"
              compact
            />
          )}
          {a.viewer.canAdmit && (
            <ActionForm
              id={`admit-${a.id}`}
              action={bound(admitDelegationAction)}
              fields={[]}
              submit={`Admit and reserve ${usd(a.capMicros)}`}
              pending="Admitting…"
              compact
            />
          )}
          {a.viewer.canBind && (
            <ActionForm
              id={`bind-${a.id}`}
              action={bound(bindDelegationRunAction)}
              fields={[
                {
                  kind: 'text',
                  name: 'runId',
                  label: 'Child run id',
                  required: true,
                  help: 'A run of this assignment started after admission.',
                },
              ]}
              submit="Bind run"
              pending="Binding…"
              secondary
              compact
            />
          )}
          {a.viewer.canStage && (
            <ActionForm
              id={`stage-${a.id}`}
              action={stageResultAction.bind(null, tenantId, objectiveId, a.id)}
              fields={[
                { kind: 'text', name: 'path', label: 'File path', required: true, maxLength: 1000 },
                {
                  kind: 'text',
                  name: 'baseDigest',
                  label: 'Base digest',
                  help: 'The exact revision this replaces (sha256:…); empty for a new file.',
                },
                {
                  kind: 'text',
                  name: 'artifactId',
                  label: 'Artifact id',
                  required: true,
                  help: 'A file the bound run wrote.',
                },
              ]}
              submit="Stage result"
              pending="Staging…"
              secondary
              compact
            />
          )}
          {a.viewer.canRemove && (
            <ActionForm
              id={`remove-${a.id}`}
              action={bound(removeDelegationAction)}
              fields={[
                { kind: 'text', name: 'reason', label: 'Reason', required: true, maxLength: 1000 },
              ]}
              submit="Remove"
              pending="Removing…"
              destructive
              compact
              confirm={{
                title: 'Remove this delegation?',
                description:
                  'Its run can make no further effects. What it already spent stays charged to the parent.',
                action: 'Remove',
              }}
            />
          )}
        </div>
      </article>
      <StatusBadge status={OUTCOME_TONE[a.outcome]} text={OUTCOME_TEXT[a.outcome]} />
    </li>
  );
}

function Leader({
  l,
  ctx,
  targets,
}: {
  l: TeamAssignmentLeader;
  ctx: Ctx;
  targets: { value: string; label: string }[];
}) {
  const { tenantId, objectiveId, draftId, people } = ctx;
  const p = l.parent;
  const open = (id: string) => `/t/${tenantId}/o/${objectiveId}/team/delegation/results/${id}`;
  const childOf = (assignmentId: string) => l.delegations.find((d) => d.id === assignmentId)?.child;
  // A child may not outlive the parent mandate: offer only whole hours that end before it does.
  const maxHours = p?.expiresAt
    ? Math.min(720, Math.floor((Date.parse(p.expiresAt) - Date.parse(ctx.observedAt)) / 3_600_000))
    : 720;
  return (
    <section className="sec" aria-labelledby={`leader-${l.key}-h`}>
      <div className="sec-head">
        <h2 id={`leader-${l.key}-h`}>{l.title}</h2>
        <span className="text-[13px] text-muted-foreground">
          Leader{l.actsFor ? ' · you act for it' : ''}
        </span>
      </div>
      <div className="sec-body grid gap-4 px-4 py-3">
        {p ? (
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
            <dt className="text-muted-foreground">Parent mandate</dt>
            <dd className="m-0">
              {p.status === 'active' ? 'Active' : p.status === 'revoked' ? 'Revoked' : 'Expired'}
              {p.sponsorId && ` · sponsored by ${personLabel(p.sponsorId, people)}`}
              {p.expiresAt && ` · until ${when(p.expiresAt)}`}
            </dd>
            <dt className="text-muted-foreground">Envelope</dt>
            <dd className="m-0 tabular-nums">
              {usd(p.envelopeMicros)} (budget {usd(p.budgetMicros)} less review share{' '}
              {usd(p.reviewShareMicros)})
            </dd>
            <dt className="text-muted-foreground">Spent by the leader</dt>
            <dd className="m-0 tabular-nums">{usd(p.parentSpentMicros)}</dd>
            <dt className="text-muted-foreground">Charged by children</dt>
            <dd className="m-0 tabular-nums">{usd(p.childrenChargedMicros)}</dd>
            <dt className="font-medium">Remaining</dt>
            <dd className="m-0 font-medium tabular-nums">{usd(p.remainingMicros)}</dd>
          </dl>
        ) : (
          <p className={quiet}>
            No active mandate for this assignment, so it can’t delegate work. Its sponsor starts one
            from the task.
          </p>
        )}

        {l.delegations.length === 0 ? (
          <p className={quiet}>No work delegated from this assignment yet.</p>
        ) : (
          // Not `.inbox`: inside a pane split that hides every row but the open one from 1280 px,
          // which would hide every delegation and its decisions.
          <ul className="m-0 list-none p-0" aria-label={`Delegations from ${l.title}`}>
            {l.delegations.map((a) => (
              <Delegation key={a.id} a={a} ctx={ctx} />
            ))}
          </ul>
        )}

        {p?.status !== 'active' &&
          l.viewer.canDecide &&
          l.delegations.some((d) => !d.settlement && d.admission) && (
            <ActionForm
              id={`reconcile-${l.key}`}
              action={reconcileDelegationsAction.bind(null, tenantId, objectiveId, draftId, l.key)}
              fields={[]}
              submit="Close and settle delegations"
              pending="Reconciling…"
              secondary
              compact
            />
          )}

        {l.viewer.canPropose && p?.status === 'active' && targets.length > 0 && maxHours < 1 && (
          <p className={quiet}>
            The parent mandate ends within the hour, so no work can be delegated under it.
          </p>
        )}
        {l.viewer.canPropose && p?.status === 'active' && targets.length > 0 && maxHours >= 1 && (
          <details>
            <summary className="cursor-pointer text-sm">Delegate bounded work</summary>
            <div className="pt-3">
              <ActionForm
                id={`propose-${l.key}`}
                action={proposeDelegationAction.bind(
                  null,
                  tenantId,
                  objectiveId,
                  draftId,
                  l.key,
                  `web-${randomUUID()}`,
                )}
                fields={[
                  { kind: 'select', name: 'childKey', label: 'To assignment', options: targets },
                  {
                    kind: 'textarea',
                    name: 'summary',
                    label: 'Scope',
                    required: true,
                    maxLength: 2000,
                  },
                  {
                    kind: 'textarea',
                    name: 'paths',
                    label: 'Permitted paths (optional)',
                    help: 'One per line. Results outside them are refused.',
                  },
                  {
                    kind: 'text',
                    name: 'cap',
                    label: 'Cap (USD)',
                    required: true,
                    help: `At most the remaining ${usd(Math.max(p.remainingMicros, 0))}; reserved only when admitted.`,
                  },
                  {
                    kind: 'number',
                    name: 'hours',
                    label: 'Expires in (hours)',
                    min: 1,
                    max: maxHours,
                    defaultValue: Math.min(4, maxHours),
                    ...(p.expiresAt
                      ? { help: `No later than the parent mandate, until ${when(p.expiresAt)}.` }
                      : {}),
                  },
                ]}
                submit="Propose"
                pending="Proposing…"
              />
              <p className={`${quiet} mt-2`}>
                A proposal starts nothing. The sponsor reviews it, then admits it separately.
              </p>
            </div>
          </details>
        )}

        {l.results.length > 0 && (
          <div className="grid gap-2">
            <h3 className="m-0 text-sm font-medium">Staged results</h3>
            <ul className="m-0 grid list-none gap-2 p-0 text-[13px]">
              {l.results.map((r) => (
                <li key={r.id} className="grid gap-0.5">
                  <span className="[overflow-wrap:anywhere]">
                    <a href={open(r.id)} target="_blank" rel="noopener">
                      {r.path}
                    </a>{' '}
                    <span className="text-muted-foreground">
                      from {childOf(r.assignmentId)?.title ?? r.childKey} ·{' '}
                      {r.intact
                        ? r.openedByViewer
                          ? 'opened by you'
                          : 'not opened by you'
                        : 'bytes changed'}
                    </span>
                  </span>
                  <span className="text-muted-foreground">
                    <Mono>{short(r.digest)}</Mono> on base{' '}
                    {r.baseDigest ? <Mono>{short(r.baseDigest)}</Mono> : 'none (new file)'} ·{' '}
                    {r.sizeBytes} bytes · {personLabel(r.submittedBy, people)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {l.conflicts.map((c) => (
          <div
            key={`${c.path}:${c.baseDigest ?? ''}`}
            className="grid gap-2"
            role="group"
            aria-label={`Conflict on ${c.path}`}
          >
            <h3 className="m-0 text-sm font-medium">
              Conflict: <Mono>{c.path}</Mono>
            </h3>
            <p className={quiet}>
              {c.resultIds.length} results edit the same base{' '}
              {c.baseDigest ? <Mono>{short(c.baseDigest)}</Mono> : '(new file)'}.{' '}
              {c.resolution
                ? `Resolved by ${personLabel(c.resolution.by, people)} ${when(c.resolution.at)}.`
                : 'Choose one before an aggregate review can select it.'}
            </p>
            {!c.resolution && l.viewer.canDecide && (
              <ActionForm
                id={`resolve-${l.key}-${c.path}`}
                action={resolveConflictAction.bind(
                  null,
                  tenantId,
                  objectiveId,
                  draftId,
                  l.key,
                  c.path,
                  c.baseDigest,
                )}
                fields={[
                  {
                    kind: 'select',
                    name: 'resultId',
                    label: 'Keep',
                    options: c.resultIds.map((id) => {
                      const r = l.results.find((x) => x.id === id);
                      return { value: id, label: r ? `${short(r.digest)} from ${r.childKey}` : id };
                    }),
                  },
                  { kind: 'text', name: 'note', label: 'Note (optional)', maxLength: 1000 },
                ]}
                submit="Resolve"
                pending="Resolving…"
                compact
                confirm={{
                  title: 'Resolve this conflict?',
                  description:
                    'The choice is final; the other results stay recorded but can’t be selected.',
                  action: 'Resolve',
                }}
              />
            )}
          </div>
        ))}

        {l.reviews.length > 0 && (
          <div className="grid gap-2">
            <h3 className="m-0 text-sm font-medium">Aggregate reviews</h3>
            <ul className="m-0 grid list-none gap-2 p-0 text-[13px]">
              {l.reviews.map((r) => (
                <li key={r.id}>
                  <StatusBadge
                    status={r.decision}
                    text={r.decision === 'accepted' ? 'Accepted' : 'Returned'}
                  />{' '}
                  by {personLabel(r.reviewerId, people)} {when(r.createdAt)} · {r.selection.length}{' '}
                  {r.selection.length === 1 ? 'result' : 'results'} ·{' '}
                  <Mono>{short(r.selectionDigest)}</Mono>
                  <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{r.note}</p>
                </li>
              ))}
            </ul>
          </div>
        )}

        {l.results.length > 0 &&
          (l.viewer.canReview ? (
            <div className="grid gap-2">
              <h3 className="m-0 text-sm font-medium">Review the aggregate</h3>
              <p className={quiet}>
                Open each result you select before deciding; the decision pins their exact digests.
              </p>
              <ActionForm
                id={`aggregate-${l.key}`}
                action={aggregateReviewAction.bind(
                  null,
                  tenantId,
                  objectiveId,
                  draftId,
                  l.key,
                  l.criteria,
                )}
                fields={[
                  {
                    kind: 'checkboxes',
                    name: 'resultIds',
                    label: 'Results',
                    options: l.results
                      .filter((r) => r.intact)
                      .map((r) => ({
                        value: r.id,
                        label: `${r.path} · ${short(r.digest)}${r.openedByViewer ? '' : ' (not opened yet)'}`,
                      })),
                  },
                  ...(l.criteria.length > 0
                    ? [
                        {
                          kind: 'checkboxes' as const,
                          name: 'met',
                          label: 'Criteria met',
                          options: l.criteria.map((c, i) => ({ value: String(i), label: c })),
                        },
                      ]
                    : []),
                  {
                    kind: 'select',
                    name: 'decision',
                    label: 'Decision',
                    options: [
                      { value: 'accepted', label: 'Accept (every criterion met)' },
                      { value: 'returned', label: 'Return for more work' },
                    ],
                  },
                  {
                    kind: 'textarea',
                    name: 'note',
                    label: 'Note',
                    required: true,
                    maxLength: 2000,
                  },
                ]}
                submit="Record review"
                pending="Recording…"
              />
            </div>
          ) : (
            l.viewer.reviewBlockedBy && (
              <p className={quiet}>
                {l.viewer.reviewBlockedBy === 'role'
                  ? 'Your role reads this work but can’t review it.'
                  : 'You can’t review this aggregate because you took part in it; an independent owner, admin or member reviews it.'}
              </p>
            )
          ))}
      </div>
    </section>
  );
}

/**
 * Cowork 17b (ADR-0230 addendum): the delegation leaf of the objective's Team view. Per leader
 * assignment: its parent mandate's remaining bound, proposals with review and separate admission,
 * each delegation's status and last heartbeat, staged results and their conflicts, and the
 * independent aggregate review, which pins the results the reviewer opened.
 */
export default async function TeamDelegation({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, objectiveId } = await params;
  const { draft } = delegationParams(await searchParams);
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
        TeamAssignmentBoard,
        `/v1/objectives/${encodeURIComponent(objectiveId)}/team-assignments${
          draft ? `?${new URLSearchParams({ draftId: draft })}` : ''
        }`,
        t,
      ),
    unstable_rethrow,
  );
  const base = `/t/${tenantId}/o/${objectiveId}/team/delegation`;
  const board = read.kind === 'ok' ? read.data : null;
  const shown = board?.leaders.filter(
    (l) => l.delegations.length > 0 || (l.viewer.canPropose && l.parent?.status === 'active'),
  );

  return (
    <>
      <RailPlace companyId={company.id} label={o.title} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/o/${objectiveId}`}>{o.title}</Link> ›{' '}
        <Link href={`/t/${tenantId}/o/${objectiveId}/team${draft ? `?draft=${draft}` : ''}`}>
          Team
        </Link>{' '}
        › <span>Delegation</span>
      </nav>
      <PageHead
        title={o.title}
        lede="Bounded work a leader assignment hands to another assignment of the plan, inside the leader’s mandate. Each step — proposal, review, admission, binding a run, staging results and the aggregate review — is its own decision."
      />
      <ObjectiveTabs
        tenantId={tenantId}
        objectiveId={objectiveId}
        current="team"
        draftId={board?.draftId ?? draft}
      />
      {read.kind === 'denied' ? (
        <p className="notice" role="status">
          You can’t see this objective’s delegations. Your access may have changed; ask an owner.{' '}
          <Link href={`/t/${tenantId}/o/${objectiveId}`}>Back to the objective</Link>.
        </p>
      ) : read.kind !== 'ok' || !board ? (
        <p className="notice error" role="alert">
          Delegations couldn’t be read just now. Nothing was changed; try again in a moment.{' '}
          <Link href={base}>Reload</Link>
        </p>
      ) : !board.draftId ? (
        <p className="m-0 py-3 text-muted-foreground">
          No plan of this objective has been applied yet, so there are no assignments to delegate
          between.
        </p>
      ) : (
        <div className="pane-split">
          <div className="pane-record grid gap-6">
            <p className={quiet}>
              Read <span className="tabular-nums">{when(board.observedAt)}</span>.{' '}
              <Link href={`${base}?${new URLSearchParams({ draft: board.draftId })}`}>Refresh</Link>
            </p>
            {!shown || shown.length === 0 ? (
              <p className="m-0 py-3 text-muted-foreground">
                No work has been delegated in this plan
                {board.viewer.writer
                  ? ', and you don’t act for an assignment with an active mandate that could delegate.'
                  : '.'}
              </p>
            ) : (
              shown.map((l) => (
                <Leader
                  key={l.key}
                  l={l}
                  ctx={{
                    tenantId,
                    objectiveId,
                    draftId: board.draftId ?? '',
                    people,
                    observedAt: board.observedAt,
                  }}
                  targets={board.assignments.flatMap((a) =>
                    a.key !== l.key && a.employee && !['accepted', 'cancelled'].includes(a.state)
                      ? [{ value: a.key, label: `${a.title} (${a.employee.name})` }]
                      : [],
                  )}
                />
              ))
            )}
          </div>
        </div>
      )}
    </>
  );
}
