import Link from 'next/link';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import {
  KnowledgeAcceptedWork,
  KnowledgeVersionReceipts,
  type KnowledgeAcceptedWorkCorrectionRef,
  RunKnowledgeReceived,
  type KnowledgeFreshnessAtRetrieval,
  type RunEventPlace,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { personLabel, type People } from '@/components/person';
import { reviewFollowUpAction, reviewNoChangeAction } from '@/app/knowledge-review-actions';
import { KindBadge } from '@/components/knowledge-bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';

type Place = z.infer<typeof RunEventPlace>;
type AtRetrieval = z.infer<typeof KnowledgeFreshnessAtRetrieval>;

/** ADR-0160: what a receipt does and does not establish, said wherever receipts are shown. */
const MEANING =
  'A receipt records that a knowledge search returned this entry version to the run. It does not show whether the AI employee read or relied on it.';

const CURSOR = /^[0-9a-f.-]{1,200}$/;
/** A continuation from the page address, passed on only when it has the cursor's shape. */
export const receiptCursor = (v: string | string[] | undefined) =>
  typeof v === 'string' && CURSOR.test(v) ? v : undefined;

function Retrieved({ f }: { f: AtRetrieval }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <StatusBadge status={f.status} text={f.status === 'stale' ? 'Stale' : 'Current'} />
      {f.expired && <span className="text-[13px]">past its valid-until date</span>}
      <span className="text-[13px] text-muted-foreground tabular-nums">
        {f.ageDays === 0 ? 'captured that day' : `${f.ageDays} d old`}
      </span>
    </span>
  );
}

const NOW: Record<string, string> = {
  current: 'Current',
  stale: 'Stale',
  superseded: 'Superseded',
  invalidated: 'Invalidated',
};

function Pager({ first, next }: { first: string | null; next: string | null }) {
  if (!first && !next) return null;
  return (
    <p className="m-0 flex flex-wrap gap-x-4 gap-y-1 border-t px-4 py-2.5 text-[13px]">
      {first && <Link href={first}>First page</Link>}
      {next && <Link href={next}>Next page</Link>}
    </p>
  );
}

/**
 * ADR-0160: "Knowledge received" in the run inspector: every item version this run's
 * knowledge_search calls returned, in call order, with its freshness when retrieved and its
 * status now. Calls recorded before receipts existed say their result is unavailable; a
 * recorded call with no visible result is said apart from them. Titles are untrusted text.
 */
export async function KnowledgeReceivedSection({
  tenantId,
  runId,
  cursor,
  granted,
  eventLink,
}: {
  tenantId: string;
  runId: string;
  cursor: string | undefined;
  /** The run was granted knowledge_search. */
  granted: boolean;
  eventLink: (place: Place, text?: string) => ReactNode;
}) {
  const res = await api(
    RunKnowledgeReceived,
    `/v1/agent-runs/${encodeURIComponent(runId)}/knowledge-received${
      cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
    }`,
    { tenantId },
  );
  if (!res.ok)
    return granted ? (
      <p className="m-0 text-muted-foreground md:col-span-2">
        The knowledge this run received could not be loaded.
      </p>
    ) : null;
  const d = res.data;
  if (!granted && d.calls.length === 0) return null;
  const base = `/t/${tenantId}/run/${runId}`;
  const unrecorded = d.calls.filter((c) => !c.recorded);
  const recorded = d.calls.filter((c) => c.recorded);
  const place = new Map(d.calls.map((c) => [c.eventSeq, c.place]));
  const call = (seq: number, text: string) => {
    const p = place.get(seq);
    return p ? eventLink(p, text) : text;
  };
  const entry = (id: string) => `/t/${tenantId}/c/${d.companyId}/knowledge/${id}`;
  return (
    <Section id="knowledge-h" title="Knowledge received" count={d.total} className="md:col-span-2">
      <p className="m-0 max-w-[80ch] px-4 pt-3 text-[13px] text-muted-foreground">{MEANING}</p>
      {unrecorded.length > 0 && (
        <p className="m-0 max-w-[80ch] px-4 pt-2 text-[13px]">
          {unrecorded.length === 1
            ? 'One knowledge search'
            : `${unrecorded.length} knowledge searches`}{' '}
          (
          {unrecorded.map((c, i) => (
            <span key={c.eventSeq}>
              {i > 0 && ', '}
              {eventLink(c.place)}
            </span>
          ))}
          ) ran before receipts were recorded; what {unrecorded.length === 1 ? 'it' : 'they'}{' '}
          returned is unavailable.
        </p>
      )}
      {d.callsTruncated && (
        <p className="m-0 px-4 pt-2 text-[13px] text-muted-foreground">
          Only the first {d.calls.length} knowledge searches are listed.
        </p>
      )}
      {d.calls.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">This run made no knowledge search.</p>
      ) : d.total === 0 ? (
        recorded.length > 0 && (
          <p className="m-0 px-4 py-3 text-muted-foreground">
            {recorded.length === 1
              ? 'Its recorded knowledge search'
              : 'Its recorded knowledge searches'}{' '}
            returned no entries visible to you.
          </p>
        )
      ) : (
        <>
          <Table className="mt-2">
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Entry version</TableHead>
                <TableHead className="max-sm:hidden">Returned by</TableHead>
                <TableHead className="max-sm:hidden">When retrieved</TableHead>
                <TableHead className="pr-4 max-sm:hidden">Now</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.items.map((r) => (
                <TableRow key={`${r.eventSeq}-${r.position}`}>
                  <TableCell className="pl-4 align-top break-words whitespace-normal">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <Link href={entry(r.item.id)}>{r.item.title}</Link>
                      <KindBadge kind={r.item.kind} />
                    </span>
                    <span className="block text-[13px] text-muted-foreground sm:hidden">
                      {call(r.eventSeq, 'search')}, result {r.position} ·{' '}
                      {r.atRetrieval.status === 'stale' ? 'stale' : 'current'} when retrieved
                      {r.atRetrieval.expired && ', past valid-until'} · now{' '}
                      {(NOW[r.item.status] ?? r.item.status).toLowerCase()}
                    </span>
                  </TableCell>
                  <TableCell className="align-top whitespace-normal max-sm:hidden">
                    {call(r.eventSeq, 'search')}, result {r.position}
                    <span className="block text-[13px] text-muted-foreground tabular-nums">
                      {when(r.receivedAt)}
                    </span>
                  </TableCell>
                  <TableCell className="align-top whitespace-normal max-sm:hidden">
                    <Retrieved f={r.atRetrieval} />
                  </TableCell>
                  <TableCell className="pr-4 align-top whitespace-normal max-sm:hidden">
                    {r.item.status === 'superseded' && r.item.supersededBy ? (
                      <Link href={entry(r.item.supersededBy)}>Superseded; open newer version</Link>
                    ) : (
                      (NOW[r.item.status] ?? r.item.status)
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager
            first={cursor ? `${base}#knowledge-h` : null}
            next={d.next ? `${base}?kr=${encodeURIComponent(d.next)}#knowledge-h` : null}
          />
        </>
      )}
    </Section>
  );
}

/**
 * ADR-0160: "Runs that received this version" on a knowledge entry: one row per run (active
 * or finished) whose knowledge_search returned exactly this version, latest first. Searches
 * recorded before receipts existed are counted, since whether they returned it is unavailable.
 */
export async function KnowledgeRunsSection({
  tenantId,
  knowledgeId,
  cursor,
  base,
}: {
  tenantId: string;
  knowledgeId: string;
  cursor: string | undefined;
  /** This entry page's address. */
  base: string;
}) {
  const res = await api(
    KnowledgeVersionReceipts,
    `/v1/knowledge/${encodeURIComponent(knowledgeId)}/receipts${
      cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
    }`,
    { tenantId },
  );
  if (!res.ok)
    return (
      <p className="m-0 text-muted-foreground">
        The runs that received this version could not be loaded.
      </p>
    );
  const d = res.data;
  return (
    <Section id="runs-h" title="Runs that received this version" count={d.total}>
      <p className="m-0 max-w-[80ch] px-4 pt-3 text-[13px] text-muted-foreground">{MEANING}</p>
      {d.unrecordedSearches > 0 && (
        <p className="m-0 max-w-[80ch] px-4 pt-2 text-[13px]">
          {d.unrecordedSearches === 1
            ? 'One knowledge search in this company ran'
            : `${d.unrecordedSearches.toLocaleString('en')} knowledge searches in this company ran`}{' '}
          before receipts were recorded; whether {d.unrecordedSearches === 1 ? 'it' : 'they'}{' '}
          returned this version is unavailable.
        </p>
      )}
      {d.total === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          No recorded run received this version.
        </p>
      ) : (
        <>
          <Table className="mt-2">
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Run</TableHead>
                <TableHead className="max-sm:hidden">State</TableHead>
                <TableHead className="max-sm:hidden">Received</TableHead>
                <TableHead className="pr-4 max-sm:hidden">When last retrieved</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.items.map((r) => (
                <TableRow key={r.runId}>
                  <TableCell className="pl-4 align-top break-words whitespace-normal">
                    <Link href={`/t/${tenantId}/run/${r.runId}#knowledge-h`}>{r.taskTitle}</Link>
                    <span className="block text-[13px] text-muted-foreground">
                      by {r.agentName}
                      <span className="sm:hidden">
                        {' '}
                        · {r.state} · {r.receipts === 1 ? 'once' : `${r.receipts} times`}, last{' '}
                        {when(r.lastReceivedAt)}
                      </span>
                    </span>
                  </TableCell>
                  <TableCell className="align-top max-sm:hidden">
                    <StatusBadge status={r.state} />
                  </TableCell>
                  <TableCell className="align-top whitespace-normal max-sm:hidden">
                    {r.receipts === 1 ? 'Once' : `${r.receipts} times`}
                    <span className="block text-[13px] text-muted-foreground tabular-nums">
                      last {when(r.lastReceivedAt)}
                    </span>
                  </TableCell>
                  <TableCell className="pr-4 align-top whitespace-normal max-sm:hidden">
                    <Retrieved f={r.atRetrieval} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager
            first={cursor ? `${base}#runs-h` : null}
            next={d.next ? `${base}?runs=${encodeURIComponent(d.next)}#runs-h` : null}
          />
        </>
      )}
    </Section>
  );
}

/**
 * ADR-0173: "Accepted work to revisit" on a superseded or invalidated version: each acceptance
 * whose reviewed run received exactly this version (a committed receipt) and that was recorded
 * before the correction, latest acceptance first. Links open the acceptance receipt and the
 * reviewed run's latest call that returned the version, so the founder can judge whether the
 * change matters. A receipt does not show that the material influenced the work.
 */
export async function AcceptedWorkSection({
  tenantId,
  knowledgeId,
  cursor,
  undecided = false,
  project,
  base,
  people,
  canDecide,
}: {
  tenantId: string;
  knowledgeId: string;
  cursor: string | undefined;
  /** ADR-0181: only rows nobody has reviewed for the current correction (from My Work). */
  undecided?: boolean;
  /** ADR-0181: only acceptances in this project (My Work filtered by it). */
  project?: string | undefined;
  /** This entry page's address. */
  base: string;
  /** For naming who decided (ADR-0176). */
  people: People;
  /** UI hint only (the API decides): the reader's role may record decisions. */
  canDecide: boolean;
}) {
  const filter = new URLSearchParams();
  if (undecided) filter.set('review', 'undecided');
  if (undecided && project) filter.set('project', project);
  const query = new URLSearchParams(filter);
  if (cursor) query.set('cursor', cursor);
  const res = await api(
    KnowledgeAcceptedWork,
    `/v1/knowledge/${encodeURIComponent(knowledgeId)}/accepted-work${
      query.size ? `?${query.toString()}` : ''
    }`,
    { tenantId },
  );
  // The page's own address with the filter, so paging keeps it.
  const here = filter.size ? `${base}?${filter.toString()}` : base;
  const join = filter.size ? '&' : '?';
  if (!res.ok)
    return (
      <p className="m-0 text-muted-foreground">The accepted work to revisit could not be loaded.</p>
    );
  const d = res.data;
  const c = d.correction;
  if (!c) return null;
  const corrected =
    c.kind === 'superseded'
      ? `superseded ${when(c.at)}`
      : c.at
        ? `invalidated ${when(c.at)}`
        : 'invalidated';
  const shown: CorrectionRef =
    c.kind === 'superseded'
      ? {
          kind: 'superseded',
          successorId: c.successor.id,
          currentId: c.current.id,
          currentInvalidated: c.current.status === 'invalidated',
        }
      : { kind: 'invalidated' };
  const runHref = (runId: string, place: Place) =>
    `/t/${tenantId}/run/${runId}${place.pageAfter < 0 ? '' : `?after=${place.pageAfter}`}#event-${place.seq}`;
  return (
    <Section id="revisit-h" title="Accepted work to revisit" count={d.total}>
      <p className="m-0 max-w-[80ch] px-4 pt-3 text-[13px] text-muted-foreground">
        Tasks accepted before this version was {corrected}, whose reviewed run received this
        version. Receiving it does not show that it influenced the work; open the receipt to judge
        whether the change matters. The acceptances are unchanged. Record what you found on each row
        so teammates know it was looked at; a later correction asks again.
      </p>
      {undecided && (
        <p className="m-0 px-4 pt-2 text-[13px]" role="status">
          Showing only rows nobody has reviewed for this correction
          {project ? ' in the project you filtered My Work by' : ''}.{' '}
          <Link href={`${base}#revisit-h`}>Show all accepted work</Link>
        </p>
      )}
      {c.kind === 'invalidated' && !c.at ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          The invalidation has no recorded time, so no acceptance can be shown to predate it.
        </p>
      ) : d.total === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          {undecided
            ? 'Every row has been reviewed for this correction.'
            : 'No task accepted before the correction had a reviewed run that received this version.'}
        </p>
      ) : (
        <>
          <Table className="mt-2">
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Accepted task</TableHead>
                <TableHead className="max-sm:hidden">Reviewed run</TableHead>
                <TableHead className="max-sm:hidden">Received by the reviewed run</TableHead>
                <TableHead className="pr-4">Review</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.items.map((r) => (
                <TableRow key={r.acceptance.transitionId}>
                  <TableCell className="pl-4 align-top break-words whitespace-normal">
                    <Link href={`/t/${tenantId}/task/${r.task.id}#receipt-h`}>
                      {r.acceptance.taskTitle}
                    </Link>
                    <span className="block text-[13px] text-muted-foreground">
                      accepted <span className="tabular-nums">{when(r.acceptance.acceptedAt)}</span>{' '}
                      (version {r.acceptance.taskVersion}) · now {r.task.state.replace(/_/g, ' ')}
                      <span className="sm:hidden">
                        {' '}
                        ·{' '}
                        <Link href={runHref(r.run.id, r.lastRetrieval.place)}>
                          reviewed run by {r.run.agentName}
                        </Link>{' '}
                        received it {r.receipts === 1 ? 'once' : `${r.receipts} times`}
                      </span>
                    </span>
                  </TableCell>
                  <TableCell className="align-top break-words whitespace-normal max-sm:hidden">
                    <Link href={runHref(r.run.id, r.lastRetrieval.place)}>
                      Run by {r.run.agentName}
                    </Link>
                    <span className="block text-[13px] text-muted-foreground">
                      event {r.lastRetrieval.place.position}
                    </span>
                  </TableCell>
                  <TableCell className="align-top whitespace-normal max-sm:hidden">
                    {r.receipts === 1 ? 'Once' : `${r.receipts} times`}
                    <span className="block text-[13px] text-muted-foreground tabular-nums">
                      last {when(r.lastReceivedAt)}
                    </span>
                  </TableCell>
                  <TableCell className="pr-4 align-top break-words whitespace-normal">
                    <Decision
                      tenantId={tenantId}
                      knowledgeId={knowledgeId}
                      row={r}
                      correction={shown}
                      people={people}
                      canDecide={canDecide}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager
            first={cursor ? `${here}#revisit-h` : null}
            next={d.next ? `${here}${join}aw=${encodeURIComponent(d.next)}#revisit-h` : null}
          />
        </>
      )}
    </Section>
  );
}

type CorrectionRef = z.infer<typeof KnowledgeAcceptedWorkCorrectionRef>;
type AcceptedRow = z.infer<typeof KnowledgeAcceptedWork>['items'][number];

/**
 * ADR-0176: one row's review: the team's decision for the correction shown (who, when, why, or
 * the follow-up task), or the two ways to record one. The follow-up form starts empty: nothing
 * from the knowledge entry is copied into a task every teammate can read. Reasons and titles are
 * untrusted text, rendered as text.
 */
function Decision({
  tenantId,
  knowledgeId,
  row,
  correction,
  people,
  canDecide,
}: {
  tenantId: string;
  knowledgeId: string;
  row: AcceptedRow;
  correction: CorrectionRef;
  people: People;
  canDecide: boolean;
}) {
  const v = row.review;
  if (v) {
    const by = (
      <span className="block text-[13px] text-muted-foreground">
        by {personLabel(v.decidedBy, people)},{' '}
        <span className="tabular-nums">{when(v.decidedAt)}</span>
      </span>
    );
    return v.outcome === 'follow_up' ? (
      <>
        <span className="block font-medium">Follow-up task</span>
        {v.followUp ? (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link href={`/t/${tenantId}/task/${v.followUp.taskId}`}>{v.followUp.title}</Link>
            <StatusBadge status={v.followUp.state} />
          </span>
        ) : (
          <span className="block text-muted-foreground">The task is not available to you.</span>
        )}
        {by}
      </>
    ) : (
      <>
        <span className="block font-medium">Reviewed — no change needed</span>
        <span className="block max-w-[48ch] whitespace-pre-wrap">{v.reason}</span>
        {by}
      </>
    );
  }
  if (!canDecide) return <span className="text-muted-foreground">Not reviewed yet</span>;
  const id = row.acceptance.transitionId;
  const task = row.acceptance.taskTitle;
  return (
    <span className="flex flex-wrap gap-2">
      <FormOverlay
        trigger={
          <>
            Reviewed — no change needed<span className="sr-only">: “{task}”</span>
          </>
        }
        size="sm"
        variant="outline"
        title={`No change needed for “${task}”`}
        description="Say why this correction does not affect the accepted work. Teammates who can read this entry see your reason and name; the acceptance is unchanged."
      >
        <ActionForm
          id={`no-change-${id}`}
          action={reviewNoChangeAction.bind(null, tenantId, knowledgeId, id, correction)}
          submit="Record review"
          pending="Recording…"
          fields={[
            {
              kind: 'textarea',
              name: 'reason',
              label: 'Why no change is needed',
              required: true,
              maxLength: 2000,
            },
          ]}
        />
      </FormOverlay>
      <FormOverlay
        trigger={
          <>
            Create follow-up task<span className="sr-only">: “{task}”</span>
          </>
        }
        size="sm"
        variant="outline"
        title={`Follow up “${task}”`}
        description="A new backlog task in the accepted task's project, linked to this review. Every teammate who can read the project sees the task, so write it without restricted details. The acceptance and its runs stay as they are."
      >
        <ActionForm
          id={`follow-up-${id}`}
          action={reviewFollowUpAction.bind(null, tenantId, knowledgeId, id, correction)}
          submit="Create task"
          pending="Creating…"
          fields={[
            { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 300 },
            {
              kind: 'textarea',
              name: 'acceptanceCriteria',
              label: 'Acceptance criteria',
              help: 'One per line, up to 20.',
              required: true,
            },
          ]}
        />
      </FormOverlay>
    </span>
  );
}
