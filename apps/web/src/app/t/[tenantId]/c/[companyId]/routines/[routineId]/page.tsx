import Link from 'next/link';
import type { Metadata } from 'next';
import { OneShotRoutine } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { personLabel } from '@/components/person';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import { cancelRoutineAction } from '../actions';
import {
  AUTHORITY_TEXT,
  AUTHORITY_TONE,
  DISPOSITION_TEXT,
  DISPOSITION_TONE,
  HISTORY_TEXT,
  dollars,
  offset,
  utc,
  wall,
} from '../model';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; routineId: string }>;
}): Promise<Metadata> {
  const { tenantId, routineId } = await params;
  const r = await api(OneShotRoutine, `/v1/routines/${encodeURIComponent(routineId)}`, {
    tenantId,
  });
  return { title: r.ok ? `Routine · ${r.data.title}` : 'Routine' };
}

const quiet = 'm-0 text-[13px] text-muted-foreground';
const dl = 'm-0 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]';

/**
 * Cowork 19a (ADR-0231): one routine as approved, its authority apart from its occurrence's
 * disposition, the real task, run and admission record it produced, and every decision in order.
 */
export default async function RoutineRecord({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string; routineId: string }>;
}) {
  const { tenantId, companyId, routineId } = await params;
  const [r, people] = await Promise.all([
    api(OneShotRoutine, `/v1/routines/${encodeURIComponent(routineId)}`, { tenantId }).then(must),
    loadPeople(tenantId),
  ]);
  const o = r.occurrence;
  const a = r.approvedPreview;
  const s = r.schedule;
  return (
    <>
      <p className={quiet}>
        <Link href={`/t/${tenantId}/c/${companyId}/routines`}>Routines</Link>
      </p>
      <PageHead
        title={r.title}
        reading={`One-shot · version ${r.version}`}
        meta={
          <>
            <StatusBadge status={AUTHORITY_TONE[r.authority]} text={AUTHORITY_TEXT[r.authority]} />
            <StatusBadge
              status={DISPOSITION_TONE[r.disposition]}
              text={DISPOSITION_TEXT[r.disposition]}
            />
          </>
        }
        actions={
          r.viewer.canCancel ? (
            <ActionForm
              id="routine-cancel"
              action={cancelRoutineAction.bind(null, tenantId, companyId, r.id, r.version)}
              fields={[]}
              submit="Cancel routine"
              pending="Cancelling…"
              destructive
              secondary
              confirm={{
                title: 'Cancel this routine?',
                description:
                  'Its occurrence will not fire. Cancelling cannot be undone; approve a new routine to schedule it again.',
                action: 'Cancel routine',
              }}
            />
          ) : undefined
        }
      />

      <Section id="routine-terms" title="Approved terms">
        <dl className={dl}>
          <dt className="text-muted-foreground">Sponsor</dt>
          <dd className="m-0">
            {personLabel(r.sponsor.userId, people)} ({r.sponsor.role}) · approved{' '}
            {when(r.createdAt)}
          </dd>
          <dt className="text-muted-foreground">Local time</dt>
          <dd className="m-0">
            {wall(s.localTime)} {s.timeZone}
            {s.fold ? ` (the ${s.fold} of two)` : ''}
          </dd>
          <dt className="text-muted-foreground">UTC</dt>
          <dd className="m-0 tabular-nums">
            {utc(s.dueAt)} ({offset(s.utcOffsetSeconds)})
          </dd>
          <dt className="text-muted-foreground">Expires</dt>
          <dd className="m-0 tabular-nums">{utc(r.expiresAt)}</dd>
          <dt className="text-muted-foreground">If noticed late</dt>
          <dd className="m-0">{r.missedTrigger === 'skip' ? 'Skip it' : 'Run it once, late'}</dd>
          <dt className="text-muted-foreground">Employee and route</dt>
          <dd className="m-0 [overflow-wrap:anywhere]">
            {r.employee.name} · {a.route.modelRoutes.join(', ')} ·{' '}
            {a.route.location === 'private' ? 'private worker pool' : 'hosted'}
          </dd>
          <dt className="text-muted-foreground">Project</dt>
          <dd className="m-0 [overflow-wrap:anywhere]">{r.project.name}</dd>
          <dt className="text-muted-foreground">Maximum spend</dt>
          <dd className="m-0">
            {dollars(a.spend.maximumMicros)} (limit {dollars(r.spendLimitMicros)})
          </dd>
          <dt className="text-muted-foreground">Preview</dt>
          <dd className="m-0">
            <Mono>{r.previewBasis.slice(0, 19)}…</Mono>
          </dd>
        </dl>
        <p className="mt-3 mb-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {r.instruction}
        </p>
        {r.cancelledAt && r.cancelledBy && (
          <p className={quiet}>
            Cancelled by {personLabel(r.cancelledBy, people)} {when(r.cancelledAt)}.
          </p>
        )}
      </Section>

      <Section id="routine-occurrence" title="Occurrence">
        {!o ? (
          <p className={quiet}>No occurrence recorded.</p>
        ) : (
          <dl className={dl}>
            <dt className="text-muted-foreground">State</dt>
            <dd className="m-0">
              <StatusBadge
                status={DISPOSITION_TONE[o.disposition]}
                text={DISPOSITION_TEXT[o.disposition]}
              />
              {o.late ? ' · ran late as the one catch-up' : ''}
              {o.attempts > 1 ? ` · recovered after ${o.attempts - 1} lost lease(s)` : ''}
            </dd>
            {o.reason && (
              <>
                <dt className="text-muted-foreground">Reason</dt>
                <dd className="m-0 [overflow-wrap:anywhere]">
                  {o.reason} {o.reasonCode && <Mono>({o.reasonCode})</Mono>}
                </dd>
              </>
            )}
            {o.decidedAt && (
              <>
                <dt className="text-muted-foreground">Decided</dt>
                <dd className="m-0">
                  {when(o.decidedAt)}
                  {o.decidedBy ? ` by ${personLabel(o.decidedBy, people)}` : ' by the scheduler'}
                </dd>
              </>
            )}
            {o.taskId && (
              <>
                <dt className="text-muted-foreground">Task</dt>
                <dd className="m-0">
                  <Link href={`/t/${tenantId}/task/${o.taskId}`}>Open the task</Link>
                </dd>
              </>
            )}
            {o.runId && (
              <>
                <dt className="text-muted-foreground">Run</dt>
                <dd className="m-0">
                  <Link href={`/t/${tenantId}/run/${o.runId}`}>Open the run</Link>
                  {o.run ? ` · ${o.run.state}${o.run.outcome ? `, ${o.run.outcome}` : ''}` : ''}
                </dd>
              </>
            )}
            {o.admission && (
              <>
                <dt className="text-muted-foreground">Admission</dt>
                <dd className="m-0">
                  <Link
                    href={`/t/${tenantId}/operations/admission/${companyId}/${o.admission.requestId}`}
                  >
                    Open the admission record
                  </Link>
                  {o.admission.state ? ` · ${o.admission.state}` : ''}
                  {o.admission.reason ? ` (${o.admission.reason})` : ''} · reserved{' '}
                  {dollars(o.admission.reservedMicros)}, settled{' '}
                  {dollars(o.admission.settledMicros)}
                </dd>
              </>
            )}
          </dl>
        )}
      </Section>

      <Section id="routine-history" title="History" count={r.history.length}>
        <ol className="m-0 grid list-none gap-2 p-0 text-sm">
          {r.history.map((h) => (
            <li key={h.id} className="grid gap-0.5">
              <span className="font-medium">{HISTORY_TEXT[h.kind]}</span>
              <span className={quiet}>
                <span className="tabular-nums">{when(h.at)}</span> ·{' '}
                {h.actorType === 'human' ? personLabel(h.actorId, people) : 'scheduler'}
                {h.reason ? ` · ${h.reason}` : ''}
              </span>
            </li>
          ))}
        </ol>
      </Section>
    </>
  );
}
