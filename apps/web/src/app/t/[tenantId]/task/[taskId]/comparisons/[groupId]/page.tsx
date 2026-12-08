import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import {
  ComparisonAttemptEvidence,
  ComparisonGroup,
  publicationPin,
  type ComparisonAttempt,
} from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, PageHead, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { personLabel, type People } from '@/components/person';
import { api } from '@/server/api';
import { loadPeople } from '@/server/data';
import { attempt } from '@/app/t/[tenantId]/c/[companyId]/cowork/work/read';
import { publishAction, selectAction, stopAction } from '../actions';
import {
  GROUP_TEXT,
  RUN_TEXT,
  dollars,
  loser,
  openParam,
  selectBlocker,
  sortedDifferences,
} from '../model';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Comparison' };

const quiet = 'm-0 text-[13px] text-muted-foreground';
const RUN_TONE: Record<ComparisonAttempt['run']['state'], string> = {
  queued: 'queued',
  running: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
};

interface Ctx {
  tenantId: string;
  taskId: string;
  base: string;
  g: ComparisonGroup;
  people: People;
}

/** One attempt's column: who, what route, what it may spend, where it works, what it made. */
function AttemptColumn({ a, ctx }: { a: ComparisonAttempt; ctx: Ctx }) {
  const { tenantId, taskId, base, g } = ctx;
  const blocker = selectBlocker(g, a);
  const chosen = g.selection?.attemptId === a.id;
  const o = a.output;
  const pick =
    o.terminal && o.manifestDigest
      ? { attemptId: a.id, terminalSeq: o.terminal.seq, outputDigest: o.manifestDigest }
      : null;
  return (
    <section className="grid content-start gap-2" aria-labelledby={`att-${a.label}-h`}>
      <h2 id={`att-${a.label}-h`} className="m-0 text-base font-medium">
        Attempt {a.label}
        {chosen ? ' · selected' : ''}
      </h2>
      <p className="m-0 text-sm">
        <StatusBadge status={RUN_TONE[a.run.state]} text={RUN_TEXT[a.run.state]} />
      </p>
      <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-muted-foreground">Employee</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">{a.employee.name ?? 'Unknown employee'}</dd>
        <dt className="text-muted-foreground">Model route</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">{a.modelRoutes.join(', ') || 'Default'}</dd>
        <dt className="text-muted-foreground">Reservation</dt>
        <dd className="m-0 tabular-nums">{dollars(a.spend.reservedMicros)}</dd>
        <dt className="text-muted-foreground">Spent</dt>
        <dd className="m-0 tabular-nums">
          {dollars(a.spend.settledMicros)} settled
          {a.spend.heldMicros > 0 && ` · ${dollars(a.spend.heldMicros)} held`}
          {a.spend.ambiguousMicros > 0 &&
            ` · ${dollars(a.spend.ambiguousMicros)} unresolved`} · {a.spend.calls} calls
        </dd>
        <dt className="text-muted-foreground">Workspace</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          <Mono>{a.stagingNamespace}</Mono>
        </dd>
        <dt className="text-muted-foreground">Run</dt>
        <dd className="m-0">
          <Link href={`/t/${tenantId}/run/${a.run.id}`}>{a.run.id.slice(0, 8)}</Link>
          {a.run.endedAt
            ? ` · ended ${when(a.run.endedAt)}`
            : ` · started ${when(a.run.createdAt)}`}
        </dd>
        <dt className="text-muted-foreground">Result</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          {o.eligible ? (
            <>
              {o.fileCount} files · <span className="tabular-nums">{o.totalBytes}</span> bytes ·{' '}
              <Mono>{o.manifestDigest?.slice(0, 19)}…</Mono>
              {o.lastTest && ' · last test recorded'}
            </>
          ) : (
            (o.refusal?.message ?? 'Result preview appears here when the attempt completes.')
          )}
        </dd>
      </dl>
      {o.eligible && (
        <p className="m-0 text-[13px]">
          <Link
            href={`${base}?open=${a.label}#evidence`}
            aria-current={a.openedByViewer ? 'true' : undefined}
          >
            {a.openedByViewer ? 'Evidence opened · view again' : 'Open evidence'}
          </Link>
        </p>
      )}
      {!g.selection &&
        g.status === 'running' &&
        (blocker || !pick ? (
          <p className={quiet}>{blocker ?? 'This attempt has no selectable result yet.'}</p>
        ) : (
          <ActionForm
            id={`select-${a.label}`}
            action={selectAction.bind(null, tenantId, taskId, g.id, g.revision, pick)}
            fields={[
              {
                kind: 'textarea',
                name: 'rationale',
                label: 'Why this result (optional)',
                maxLength: 2000,
              },
            ]}
            submit="Select this result"
            pending="Selecting…"
            idempotencyKey={randomUUID()}
            confirm={{
              title: `Select Attempt ${a.label}?`,
              description:
                'Only this attempt’s exact files can then be published. The other attempt keeps its evidence and spend, is cancelled if still running, and can never publish.',
              action: 'Select this result',
            }}
          />
        ))}
    </section>
  );
}

/**
 * Cowork 18 (ADR-0246): one comparison group side by side. Both attempts stay inspectable
 * (evidence and spend), the selector picks reviewed evidence, and publication of the selected
 * result goes through the task's ordinary start with its destination shown.
 */
export default async function ComparisonView({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; taskId: string; groupId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, taskId, groupId } = await params;
  const open = openParam((await searchParams).open);
  const t = { tenantId };
  const path = `/v1/comparison-groups/${encodeURIComponent(groupId)}`;
  const base = `/t/${tenantId}/task/${taskId}/comparisons/${groupId}`;
  const first = await attempt(() => api(ComparisonGroup, path, t), unstable_rethrow);
  // Opening an attempt's evidence records the open (the selection requires it). The evidence
  // answer carries the attempt as re-read after recording the open; a second GET of the group
  // here would be memoized by Next.js to the first answer and still say "not opened".
  const target =
    first.kind === 'ok' ? first.data.attempts.find((a) => a.label === open) : undefined;
  const evidence =
    first.kind === 'ok' && target
      ? await attempt(
          () =>
            api(
              ComparisonAttemptEvidence,
              `${path}/attempts/${encodeURIComponent(target.id)}/evidence`,
              t,
            ),
          unstable_rethrow,
        )
      : null;
  const read =
    evidence?.kind === 'ok' && first.kind === 'ok'
      ? {
          ...first,
          data: {
            ...first.data,
            attempts: first.data.attempts.map((a) =>
              a.id === evidence.data.attempt.id ? evidence.data.attempt : a,
            ),
          },
        }
      : first;
  const people = await loadPeople(tenantId);
  const g = read.kind === 'ok' ? read.data : null;
  if (!g || g.taskId !== taskId)
    return (
      <>
        <PageHead title="Comparison" />
        {read.kind === 'unavailable' ? (
          <p className="notice error" role="alert">
            This comparison couldn’t be read just now. Nothing was changed.{' '}
            <Link href={base}>Reload</Link>
          </p>
        ) : (
          <p className="notice" role="status">
            This comparison doesn’t exist or you can’t see it.{' '}
            <Link href={`/t/${tenantId}/task/${taskId}/comparisons`}>Back to comparisons</Link>.
          </p>
        )}
      </>
    );
  const ctx: Ctx = { tenantId, taskId, base, g, people };
  const lost = loser(g);
  const selected = g.selection
    ? g.attempts.find((a) => a.id === g.selection?.attemptId)
    : undefined;
  const diffs = sortedDifferences(g.differences);
  const opened = evidence?.kind === 'ok' ? evidence.data : null;

  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/task/${taskId}`}>{g.brief.title}</Link> ›{' '}
        <Link href={`/t/${tenantId}/task/${taskId}/comparisons`}>Compare attempts</Link> ›{' '}
        <span>{g.id.slice(0, 8)}</span>
      </nav>
      <PageHead
        title={g.brief.title}
        lede={`Two attempts on one pinned brief · ${GROUP_TEXT[g.status]} · ${dollars(g.capMicros)} reserved in all · started by ${personLabel(g.createdBy, people)} ${when(g.createdAt)}`}
      />
      <div className="grid gap-6">
        <section className="grid gap-1" aria-labelledby="brief-h">
          <h2 id="brief-h" className="m-0 text-base font-medium">
            Common brief
          </h2>
          <p className={quiet}>
            Revision <span className="tabular-nums">{g.brief.revision}</span> ·{' '}
            <Mono>{g.brief.digest.slice(0, 19)}…</Mono> · inputs{' '}
            <Mono>{g.inputDigest.slice(0, 19)}…</Mono>
          </p>
          {g.brief.currentRevision !== g.brief.revision && (
            <p className="notice m-0" role="status">
              The task changed after this comparison started (now revision {g.brief.currentRevision}
              ). Both attempts worked on the pinned revision above.
            </p>
          )}
          {g.brief.criteria.length > 0 && (
            <ul className="m-0 pl-5 text-[13px]">
              {g.brief.criteria.map((c) => (
                <li key={c} className="[overflow-wrap:anywhere]">
                  {c}
                </li>
              ))}
            </ul>
          )}
        </section>

        {evidence && evidence.kind !== 'ok' && (
          <p className="notice error" role="alert">
            Attempt {open}’s evidence couldn’t be opened. Nothing was recorded; try again.
          </p>
        )}

        <div className="grid gap-6 md:grid-cols-2">
          {g.attempts.map((a) => (
            <AttemptColumn key={a.id} a={a} ctx={ctx} />
          ))}
        </div>

        {g.status === 'stopped' && (
          <p className="notice" role="status">
            Stopped by {g.stoppedBy ? personLabel(g.stoppedBy, people) : 'someone'}{' '}
            {g.stoppedAt ? when(g.stoppedAt) : ''}
            {g.stopReason ? `: ${g.stopReason}` : ''}. No further selection or effect is admitted;
            both attempts stay inspectable.
          </p>
        )}

        {opened && (
          <section id="evidence" className="grid gap-2" aria-labelledby="evidence-h" tabIndex={-1}>
            <h2 id="evidence-h" className="m-0 text-base font-medium">
              Attempt {opened.attempt.label} evidence
            </h2>
            <p className={quiet}>
              Final files at <Mono>{opened.attempt.output.manifestDigest?.slice(0, 19)}…</Mono>.
              Your open is recorded; selection requires it.
            </p>
            {opened.files.length === 0 ? (
              <p className={quiet}>This attempt wrote no file.</p>
            ) : (
              <ul className="m-0 grid list-none gap-1 p-0 text-[13px]">
                {opened.files.map((f) => (
                  <li key={f.path} className="[overflow-wrap:anywhere]">
                    {f.lastSeq !== null && !f.deleted ? (
                      <Link
                        href={`/t/${tenantId}/run/${opened.attempt.run.id}/compare?${new URLSearchParams({ path: f.path, seq: String(f.lastSeq) })}`}
                      >
                        <Mono>{f.path}</Mono>
                      </Link>
                    ) : (
                      <Mono>{f.path}</Mono>
                    )}{' '}
                    · {f.deleted ? 'deleted' : `${f.bytes} bytes`} · {f.writes} writes
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <section className="grid gap-2" aria-labelledby="diff-h">
          <h2 id="diff-h" className="m-0 text-base font-medium">
            Differences
          </h2>
          {diffs.length === 0 ? (
            <p className={quiet}>Neither attempt has final files to compare yet.</p>
          ) : (
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th scope="col" className="font-normal">
                    Path
                  </th>
                  <th scope="col" className="font-normal">
                    Attempt A
                  </th>
                  <th scope="col" className="font-normal">
                    Attempt B
                  </th>
                </tr>
              </thead>
              <tbody>
                {diffs.map((x) => (
                  <tr key={x.path}>
                    <th
                      scope="row"
                      className="py-0.5 pr-3 text-left font-normal [overflow-wrap:anywhere]"
                    >
                      <Mono>{x.path}</Mono>
                    </th>
                    <td className="pr-3">
                      {x.a ? (x.a.deleted ? 'deleted' : `${x.a.bytes} bytes`) : 'absent'}
                    </td>
                    <td>
                      {x.b ? (x.b.deleted ? 'deleted' : `${x.b.bytes} bytes`) : 'absent'}
                      {x.status === 'same' ? ' · same' : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        {g.selection && selected && (
          <section className="grid gap-2" aria-labelledby="sel-h">
            <h2 id="sel-h" className="m-0 text-base font-medium">
              Selection receipt
            </h2>
            <p className="m-0 text-sm">
              Attempt {g.selection.label} selected by {personLabel(g.selection.selectedBy, people)}{' '}
              {when(g.selection.selectedAt)} at revision {g.selection.groupRevision} ·{' '}
              <Mono>{g.selection.outputDigest.slice(0, 19)}…</Mono>
            </p>
            {g.selection.rationale && (
              <p className="m-0 text-[13px] [overflow-wrap:anywhere]">{g.selection.rationale}</p>
            )}
            {lost && (
              <p className={quiet}>
                Attempt {lost.label} keeps its evidence and its {dollars(lost.spend.settledMicros)}{' '}
                spend, and can never publish.
              </p>
            )}
            {g.publications.length > 0 ? (
              <ul className="m-0 list-none p-0 text-[13px]">
                {g.publications.map((p) => (
                  <li key={p.id}>
                    Publication run{' '}
                    <Link href={`/t/${tenantId}/run/${p.runId}`}>{p.runId.slice(0, 8)}</Link> ·{' '}
                    {RUN_TEXT[p.runState]} · started by {personLabel(p.createdBy, people)}{' '}
                    {when(p.createdAt)}
                  </li>
                ))}
              </ul>
            ) : g.viewer.canPublish ? (
              <ActionForm
                id="publish"
                action={publishAction.bind(
                  null,
                  tenantId,
                  taskId,
                  g.id,
                  selected.employee.id,
                  publicationPin(g.selection),
                )}
                fields={[]}
                submit="Publish selected result"
                pending="Starting…"
                idempotencyKey={randomUUID()}
                confirm={{
                  title: 'Publish the selected result?',
                  description: `A new run of “${g.brief.title}” starts from Attempt ${g.selection.label}’s exact files, held by ${selected.employee.name ?? 'its employee'}, and opens its change on the task’s repository through the normal review.`,
                  action: 'Publish',
                }}
              />
            ) : (
              <p className={quiet}>Publishing needs a role that starts runs.</p>
            )}
          </section>
        )}

        {g.status === 'running' && g.viewer.canStop && (
          <details>
            <summary className="cursor-pointer text-[13px]">Stop this comparison</summary>
            <div className="pt-2">
              <ActionForm
                id="stop"
                action={stopAction.bind(null, tenantId, taskId, g.id, g.revision)}
                fields={[
                  { kind: 'text', name: 'reason', label: 'Reason (optional)', maxLength: 1000 },
                ]}
                submit="Stop comparison"
                pending="Stopping…"
                destructive
                secondary
                confirm={{
                  title: 'Stop this comparison?',
                  description:
                    'Running attempts are cancelled and nothing from either attempt can be selected or published. Their evidence and spend stay visible.',
                  action: 'Stop',
                }}
              />
            </div>
          </details>
        )}
      </div>
    </>
  );
}
