import Link from 'next/link';
import type { Metadata } from 'next';
import {
  RecurringResumePreview,
  RecurringRoutine,
  RecurringRoutinePreview,
} from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { personLabel } from '@/components/person';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import { recurringAction } from '../../recurring-actions';
import {
  DISPOSITION_TEXT,
  DISPOSITION_TONE,
  RECURRING_HISTORY_TEXT,
  RECURRING_TEXT,
  RECURRING_TONE,
  dollars,
  draftTerms,
  offset,
  scheduleText,
  utc,
  wall,
} from '../../model';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; routineId: string }>;
}): Promise<Metadata> {
  const { tenantId, routineId } = await params;
  const r = await api(RecurringRoutine, `/v1/recurring-routines/${encodeURIComponent(routineId)}`, {
    tenantId,
  });
  return { title: r.ok ? `Schedule · ${r.data.title}` : 'Schedule' };
}

const quiet = 'm-0 text-[13px] text-muted-foreground';
const dl = 'm-0 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]';

/**
 * Cowork 19b (ADR-0231 addendum): one recurring schedule — its authority (draft, enabled, paused,
 * ended) beside the occurrence ledger with each occurrence's real task, run and spend, what
 * resuming would do to the instants missed while paused, and every decision in order.
 */
export default async function RecurringRecord({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string; routineId: string }>;
}) {
  const { tenantId, companyId, routineId } = await params;
  const id = encodeURIComponent(routineId);
  const [r, people] = await Promise.all([
    api(RecurringRoutine, `/v1/recurring-routines/${id}`, { tenantId }).then(must),
    loadPeople(tenantId),
  ]);
  // What resuming now would do, and the preview a draft would be approved as (no side effects).
  const [resume, draft] = await Promise.all([
    r.viewer.canResume
      ? api(RecurringResumePreview, `/v1/recurring-routines/${id}/resume-preview`, { tenantId })
      : null,
    r.viewer.canApprove
      ? api(
          RecurringRoutinePreview,
          `/v1/companies/${encodeURIComponent(r.companyId)}/recurring-routines/preview`,
          { method: 'POST', tenantId, body: draftTerms(r) },
        )
      : null,
  ]);
  const act = (a: 'pause' | 'resume' | 'cancel' | 'approval') =>
    recurringAction.bind(null, tenantId, companyId, r.id, r.version, a);
  const t = r.terms;
  return (
    <>
      <p className={quiet}>
        <Link href={`/t/${tenantId}/c/${companyId}/routines`}>Routines</Link>
      </p>
      <PageHead
        title={r.title}
        reading={`Recurring · revision ${r.revision} · version ${r.version}`}
        meta={
          <StatusBadge status={RECURRING_TONE[r.authority]} text={RECURRING_TEXT[r.authority]} />
        }
        actions={
          <>
            {r.viewer.canPause && (
              <ActionForm
                id="recurring-pause"
                action={act('pause')}
                fields={[]}
                submit="Pause"
                pending="Pausing…"
                secondary
              />
            )}
            {r.viewer.canCancel && (
              <ActionForm
                id="recurring-cancel"
                action={act('cancel')}
                fields={[]}
                submit="Cancel schedule"
                pending="Cancelling…"
                destructive
                secondary
                confirm={{
                  title: 'Cancel this schedule?',
                  description:
                    'No further occurrence will start; the waiting one is cancelled. This cannot be undone.',
                  action: 'Cancel schedule',
                }}
              />
            )}
          </>
        }
      />

      {r.authority === 'draft' && (
        <Section id="recurring-draft" title="Proposed by an AI employee">
          <p className={quiet}>
            Nothing runs until a person approves these terms in their own name.
            {r.origin.runId && (
              <>
                {' '}
                <Link href={`/t/${tenantId}/run/${r.origin.runId}`}>Open the proposing run</Link>.
              </>
            )}
          </p>
          {draft && !draft.ok && (
            <p className="notice m-0" role="alert">
              The draft could not be previewed: {draft.problem.detail}
            </p>
          )}
          {draft?.ok &&
            (draft.data.canApprove ? (
              <ActionForm
                id="recurring-approve-draft"
                action={act('approval')}
                fields={[{ kind: 'hidden', name: 'basis', value: draft.data.basis }]}
                submit="Approve and enable"
                pending="Approving…"
              />
            ) : (
              <ul className="notice m-0 grid gap-1 pl-5" role="alert">
                {draft.data.blockers.map((b) => (
                  <li key={b.code}>{b.message}</li>
                ))}
                {draft.data.blockers.length === 0 && <li>Paid spend needs an owner to approve.</li>}
              </ul>
            ))}
        </Section>
      )}

      {r.authority === 'paused' && (
        <Section id="recurring-resume" title="Resume">
          {!resume ? (
            <p className={quiet}>You cannot resume this schedule.</p>
          ) : !resume.ok ? (
            <p className="notice m-0" role="alert">
              What resuming would do could not be loaded: {resume.problem.detail}
            </p>
          ) : (
            <>
              <dl className={dl}>
                <dt className="text-muted-foreground">Missed while paused</dt>
                <dd className="m-0">
                  {resume.data.skipped.first && resume.data.skipped.last
                    ? `${resume.data.skipped.countCapped ? 'More than ' : ''}${resume.data.skipped.count} instant(s), ${utc(resume.data.skipped.first)} to ${utc(resume.data.skipped.last)}. They are skipped and recorded.`
                    : 'None.'}
                </dd>
                <dt className="text-muted-foreground">Catch-up</dt>
                <dd className="m-0">
                  {resume.data.catchUp.available && resume.data.catchUp.dueAt
                    ? `You may run the latest missed instant (${utc(resume.data.catchUp.dueAt)}) once, late.`
                    : resume.data.catchUp.approved
                      ? 'Nothing to catch up.'
                      : 'Not approved for this schedule: missed instants never run.'}
                </dd>
                <dt className="text-muted-foreground">Next</dt>
                <dd className="m-0 tabular-nums">
                  {resume.data.next ? utc(resume.data.next) : 'None before the authority ends.'}
                </dd>
              </dl>
              {resume.data.expired ? (
                <p className="notice m-0">
                  The authority ended {utc(resume.data.endsAt)}. Approve a new schedule instead.
                </p>
              ) : (
                <ActionForm
                  id="recurring-resume-form"
                  action={act('resume')}
                  fields={[
                    { kind: 'hidden', name: 'basis', value: resume.data.basis },
                    ...(resume.data.catchUp.available
                      ? [
                          {
                            kind: 'checkbox' as const,
                            name: 'catchUp',
                            label: 'Run the latest missed instant once, late',
                          },
                        ]
                      : []),
                  ]}
                  submit="Resume"
                  pending="Resuming…"
                />
              )}
            </>
          )}
        </Section>
      )}

      <Section id="recurring-terms" title="Schedule in force">
        <dl className={dl}>
          <dt className="text-muted-foreground">Sponsor</dt>
          <dd className="m-0">
            {r.sponsor
              ? `${personLabel(r.sponsor.userId, people)} (${r.sponsor.role}) · approved ${when(r.sponsor.approvedAt)}`
              : 'None yet'}
          </dd>
          <dt className="text-muted-foreground">Repeats</dt>
          <dd className="m-0">
            {scheduleText(t.schedule, t.timeZone)} · a repeated local time uses the {t.fold} one
          </dd>
          <dt className="text-muted-foreground">Next</dt>
          <dd className="m-0 tabular-nums">
            {r.next ? utc(r.next.dueAt) : 'Nothing waiting'}
            {r.upcoming.length > 1
              ? ` · then ${r.upcoming
                  .slice(1)
                  .map((i) => `${wall(i.localTime)} (${offset(i.utcOffsetSeconds)})`)
                  .join(', ')}`
              : ''}
          </dd>
          <dt className="text-muted-foreground">Authority ends</dt>
          <dd className="m-0 tabular-nums">
            {utc(t.endsAt)}
            {r.expired ? ' (ended)' : ''}
          </dd>
          <dt className="text-muted-foreground">Missed instants</dt>
          <dd className="m-0">
            {t.missedTrigger === 'skip'
              ? 'Skipped'
              : 'The latest runs once, late; the rest are skipped'}
          </dd>
          <dt className="text-muted-foreground">Context</dt>
          <dd className="m-0 [overflow-wrap:anywhere]">
            {t.context.kind === 'fresh' ? (
              'Fresh at every occurrence'
            ) : (
              <>
                Conversation <Mono>{t.context.sessionId}</Mono>,{' '}
                {t.context.boundary === 'pinned'
                  ? `pinned to revision ${t.context.pinnedRevision}`
                  : 'latest revision'}
              </>
            )}
          </dd>
          <dt className="text-muted-foreground">Employee · project</dt>
          <dd className="m-0 [overflow-wrap:anywhere]">
            {r.employee.name} · {r.project.name}
          </dd>
          <dt className="text-muted-foreground">Spend</dt>
          <dd className="m-0">
            {dollars(t.occurrenceCapMicros)} per occurrence, {dollars(t.cumulativeCapMicros)} in
            total · {dollars(r.spentMicros)} used
          </dd>
        </dl>
        <p className="mt-3 mb-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {t.instruction}
        </p>
      </Section>

      <Section id="recurring-ledger" title="Occurrences" count={r.occurrences.length}>
        {r.occurrences.length === 0 ? (
          <p className={quiet}>No occurrence yet.</p>
        ) : (
          <ul className="m-0 grid list-none gap-0 p-0">
            {r.occurrences.map((o) => (
              <li key={o.id} className="inbox-row">
                <div className="grid min-w-0 gap-1">
                  <span className="tabular-nums">
                    {wall(o.localTime)} · {utc(o.dueAt)}
                  </span>
                  <p className={quiet}>
                    Revision {o.revision}
                    {o.late ? ' · ran late as the one catch-up' : ''}
                    {o.reason ? ` · ${o.reason}` : ''}
                    {o.context ? ` · conversation revision ${o.context.revision}` : ''}
                    {o.admission
                      ? ` · reserved ${dollars(o.admission.reservedMicros)}, settled ${dollars(o.admission.settledMicros)}`
                      : ''}
                  </p>
                  {(o.taskId || o.runId) && (
                    <p className={quiet}>
                      {o.taskId && <Link href={`/t/${tenantId}/task/${o.taskId}`}>Task</Link>}
                      {o.taskId && o.runId ? ' · ' : ''}
                      {o.runId && <Link href={`/t/${tenantId}/run/${o.runId}`}>Run</Link>}
                    </p>
                  )}
                </div>
                <StatusBadge
                  status={DISPOSITION_TONE[o.disposition]}
                  text={DISPOSITION_TEXT[o.disposition]}
                />
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section id="recurring-history" title="History" count={r.history.length}>
        <ol className="m-0 grid list-none gap-2 p-0 text-sm">
          {r.history.map((h) => (
            <li key={h.id} className="grid gap-0.5">
              <span className="font-medium">
                {RECURRING_HISTORY_TEXT[h.kind]}
                {h.skippedCount !== null ? ` (${h.skippedCount})` : ''}
              </span>
              <span className={quiet}>
                <span className="tabular-nums">{when(h.at)}</span> · revision {h.revision} ·{' '}
                {h.actorType === 'human' ? personLabel(h.actorId, people) : 'scheduler'}
                {h.reason ? ` · ${h.reason}` : ''}
                {h.catchUpDueAt ? ` · caught up ${utc(h.catchUpDueAt)}` : ''}
              </span>
            </li>
          ))}
        </ol>
      </Section>
    </>
  );
}
