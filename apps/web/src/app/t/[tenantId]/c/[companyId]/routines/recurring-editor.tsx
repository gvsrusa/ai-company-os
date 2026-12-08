'use client';

import { useActionState, useEffect, useRef } from 'react';
import { ActionForm } from '@/components/action-form';
import { Field, FormError, SelectField, Submit, useFocusInvalid } from '@/components/fields';
import {
  approveRecurringAction,
  previewRecurringAction,
  type RecurringPreviewState,
} from './recurring-actions';
import { dollars, offset, utc, wall } from './model';

type Option = { value: string; label: string };

const BASIS_TEXT = {
  none_requested: 'No paid spend requested: every run is admitted only as unpaid ($0).',
  company_authorization_missing:
    'The company has no unattended spend authorization, so each occurrence is limited to $0.',
  company_authorization_expires_before_due:
    'The company’s unattended spend authorization has ended, so each occurrence is limited to $0.',
  authorized: 'Bounded by the caps, the company authorization and the policy.',
} as const;

/**
 * Cowork 19b (ADR-0231 addendum): describe a recurring schedule (cron or a fixed interval from a
 * first time), preview what it would run — the next times in local time and UTC, daylight-saving
 * gaps skipped and repeats resolved once by the chosen fold, context, caps, route — and approve
 * exactly that. Missed instants are skipped unless the one catch-up is chosen here.
 */
export function RecurringEditor({
  tenantId,
  companyId,
  projects,
  employees,
  approvalKey,
}: {
  tenantId: string;
  companyId: string;
  projects: Option[];
  employees: Option[];
  approvalKey: string;
}) {
  const [state, action] = useActionState<RecurringPreviewState, FormData>(
    previewRecurringAction.bind(null, tenantId, companyId),
    {},
  );
  const ref = useFocusInvalid(state);
  const zone = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = zone.current;
    if (el && !el.dataset.touched)
      el.value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }, []);
  const v = state.values ?? {};
  const e = state.fieldErrors ?? {};
  const p = state.preview;
  const s = p?.schedule;
  const local = (name: string, label: string, help: string) => (
    <div className="field">
      <label htmlFor={`recurring-${name}`}>{label}</label>
      <input
        id={`recurring-${name}`}
        name={name}
        type="datetime-local"
        step={60}
        defaultValue={v[name]}
        aria-invalid={e[name] ? true : undefined}
        aria-describedby={`recurring-${name}-help${e[name] ? ` recurring-${name}-error` : ''}`}
      />
      <span className="help" id={`recurring-${name}-help`}>
        {help}
      </span>
      {e[name] && (
        <span className="error" id={`recurring-${name}-error`}>
          {e[name]}
        </span>
      )}
    </div>
  );
  return (
    <div className="grid gap-6">
      <form ref={ref} action={action} className="form grid gap-4" noValidate>
        <FormError message={state.error} />
        <Field
          id="recurring-title"
          name="title"
          label="Title"
          required
          maxLength={200}
          defaultValue={v.title}
          error={e.title}
        />
        <Field
          id="recurring-instruction"
          name="instruction"
          label="Instruction"
          help="What the employee does at each occurrence."
          required
          maxLength={8000}
          multiline
          defaultValue={v.instruction}
          error={e.instruction}
        />
        <SelectField
          id="recurring-project"
          name="projectId"
          label="Project"
          options={projects}
          defaultValue={v.projectId}
          error={e.projectId}
        />
        <SelectField
          id="recurring-agent"
          name="agentId"
          label="AI employee"
          options={employees}
          defaultValue={v.agentId}
          error={e.agentId}
        />
        <SelectField
          id="recurring-kind"
          name="scheduleKind"
          label="Repeat"
          options={[
            { value: 'interval', label: 'At a fixed interval from a first time' },
            { value: 'cron', label: 'On a cron schedule in the time zone' },
          ]}
          defaultValue={v.scheduleKind}
        />
        <Field
          id="recurring-every"
          name="everyMinutes"
          label="Interval (minutes)"
          help="For an interval: elapsed minutes between occurrences, at least 15. Daylight-saving changes move the wall time, not the spacing."
          pattern="[0-9]{1,6}"
          defaultValue={v.everyMinutes ?? '1440'}
          error={e.everyMinutes}
        />
        {local(
          'anchorLocalTime',
          'First time (interval)',
          'The first occurrence, in the time zone.',
        )}
        <Field
          id="recurring-expression"
          name="expression"
          label="Cron expression"
          help="For cron: minute hour day-of-month month day-of-week, e.g. 30 7 * * 1-5. Occurrences at least 15 minutes apart."
          maxLength={120}
          defaultValue={v.expression}
          error={e.expression}
        />
        <div className="field">
          <label htmlFor="recurring-zone">Time zone</label>
          <input
            ref={zone}
            id="recurring-zone"
            name="timeZone"
            type="text"
            required
            maxLength={64}
            autoComplete="off"
            defaultValue={v.timeZone ?? 'UTC'}
            onInput={(ev) => (ev.currentTarget.dataset.touched = '1')}
            aria-invalid={e.timeZone ? true : undefined}
            aria-describedby={`recurring-zone-help${e.timeZone ? ' recurring-zone-error' : ''}`}
          />
          <span className="help" id="recurring-zone-help">
            An IANA name such as Europe/Berlin or America/New_York.
          </span>
          {e.timeZone && (
            <span className="error" id="recurring-zone-error">
              {e.timeZone}
            </span>
          )}
        </div>
        <SelectField
          id="recurring-fold"
          name="fold"
          label="When a local time occurs twice (clocks go back)"
          options={[
            { value: 'earlier', label: 'Use the earlier one' },
            { value: 'later', label: 'Use the later one' },
          ]}
          defaultValue={v.fold}
        />
        {local(
          'endsLocal',
          'Authority ends (UTC)',
          'No occurrence starts after this. At most a year from now.',
        )}
        <SelectField
          id="recurring-missed"
          name="missedTrigger"
          label="Instants missed while offline or paused"
          options={[
            { value: 'skip', label: 'Skip them all' },
            { value: 'catch_up_once', label: 'Run the latest one once, late' },
          ]}
          defaultValue={v.missedTrigger}
        />
        <SelectField
          id="recurring-context"
          name="contextKind"
          label="Context"
          options={[
            { value: 'fresh', label: 'Fresh at every occurrence' },
            { value: 'continuing', label: 'Continue a conversation of the project' },
          ]}
          defaultValue={v.contextKind}
        />
        <Field
          id="recurring-session"
          name="sessionId"
          label="Conversation id (continuing)"
          help="A conversation you own or take part in. Your access is checked again at every occurrence."
          maxLength={36}
          defaultValue={v.sessionId}
          error={e.sessionId}
        />
        <SelectField
          id="recurring-boundary"
          name="boundary"
          label="Conversation boundary (continuing)"
          options={[
            { value: 'latest', label: 'Its latest revision at each occurrence' },
            { value: 'pinned', label: 'A pinned revision' },
          ]}
          defaultValue={v.boundary}
        />
        <Field
          id="recurring-pinned"
          name="pinnedRevision"
          label="Pinned revision (continuing, pinned)"
          pattern="[0-9]{1,9}"
          defaultValue={v.pinnedRevision}
          error={e.pinnedRevision}
        />
        <Field
          id="recurring-occurrence-cap"
          name="occurrenceCap"
          label="Paid spend per occurrence (US dollars)"
          help="0 to 1.00. Above 0 needs an owner and the company’s unattended spend authorization."
          pattern="[0-9]+(\.[0-9]{1,6})?"
          defaultValue={v.occurrenceCap ?? '0'}
          error={e.occurrenceCap}
        />
        <Field
          id="recurring-cumulative-cap"
          name="cumulativeCap"
          label="Paid spend across all occurrences (US dollars)"
          help="0 to 100.00, at least the per-occurrence cap. Reaching it ends the schedule."
          pattern="[0-9]+(\.[0-9]{1,6})?"
          defaultValue={v.cumulativeCap ?? '0'}
          error={e.cumulativeCap}
        />
        <Submit pending="Previewing…" secondary>
          Preview
        </Submit>
      </form>

      <div role="status" aria-live="polite" className="empty:hidden">
        {p && s && (
          <section aria-labelledby="recurring-preview-h" className="grid gap-3">
            <h2 id="recurring-preview-h" className="m-0 text-base font-semibold">
              Preview
            </h2>
            <table className="text-sm">
              <caption className="sr-only">Next occurrences</caption>
              <thead>
                <tr>
                  <th scope="col" className="text-left">
                    Local time ({s.timeZone})
                  </th>
                  <th scope="col" className="text-left">
                    UTC
                  </th>
                </tr>
              </thead>
              <tbody>
                {s.upcoming.map((i) => (
                  <tr key={i.at}>
                    <td>
                      {wall(i.localTime)}
                      {i.fold ? ` (the ${i.fold} of two)` : ''}
                    </td>
                    <td className="tabular-nums">
                      {utc(i.at)} ({offset(i.utcOffsetSeconds)})
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <dl className="m-0 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
              <dt className="text-muted-foreground">Occurrences before the end</dt>
              <dd className="m-0">
                {s.countCapped ? `more than ${s.occurrencesBeforeEnd}` : s.occurrencesBeforeEnd} ·
                ends {utc(s.endsAt)}
              </dd>
              {s.dst.skippedLocalTimes.length > 0 && (
                <>
                  <dt className="text-muted-foreground">Skipped (clocks go forward)</dt>
                  <dd className="m-0">{s.dst.skippedLocalTimes.map(wall).join(', ')}</dd>
                </>
              )}
              {s.dst.repeatedLocalTimes.length > 0 && (
                <>
                  <dt className="text-muted-foreground">Repeated (clocks go back)</dt>
                  <dd className="m-0">
                    {s.dst.repeatedLocalTimes
                      .map((i) => `${wall(i.localTime)} runs once, the ${i.fold} (${utc(i.at)})`)
                      .join('; ')}
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">Missed instants</dt>
              <dd className="m-0">
                {p.missedTrigger === 'skip'
                  ? 'Skipped; none run late.'
                  : 'The latest missed one runs once, late; the rest are skipped.'}
              </dd>
              <dt className="text-muted-foreground">Employee and route</dt>
              <dd className="m-0 [overflow-wrap:anywhere]">
                {p.employee.name} · {p.route.modelRoutes.join(', ') || 'no route'} ·{' '}
                {p.route.location === 'private'
                  ? `private worker pool ${p.route.workerPool?.name ?? ''}`
                  : 'hosted'}
              </dd>
              <dt className="text-muted-foreground">Project</dt>
              <dd className="m-0 [overflow-wrap:anywhere]">{p.project.name}</dd>
              <dt className="text-muted-foreground">Context</dt>
              <dd className="m-0">
                {p.context.kind === 'fresh'
                  ? 'Fresh (no earlier conversation)'
                  : `Conversation at revision ${p.context.currentRevision} now; ${
                      p.context.boundary === 'pinned'
                        ? `pinned to revision ${p.context.pinnedRevision}`
                        : 'its latest revision at each occurrence'
                    }`}
              </dd>
              <dt className="text-muted-foreground">Spend</dt>
              <dd className="m-0">
                <strong>{dollars(p.spend.maximumPerOccurrenceMicros)}</strong> per occurrence, at
                most {dollars(p.spend.cumulativeCapMicros)} in total · {BASIS_TEXT[p.spend.basis]}
                {p.spend.companyAuthorizationEndsFirst
                  ? ' The company authorization ends before this schedule; later occurrences run unpaid.'
                  : ''}
              </dd>
            </dl>
            {p.blockers.length > 0 && (
              <ul className="notice m-0 grid gap-1 pl-5" role="alert">
                {p.blockers.map((b) => (
                  <li key={b.code}>{b.message}</li>
                ))}
              </ul>
            )}
            {p.spend.ownerApprovalRequired && p.sponsor.role !== 'owner' && (
              <p className="notice m-0">Paid spend above $0 needs an owner to approve it.</p>
            )}
            {p.canApprove && state.terms ? (
              <ActionForm
                id="recurring-approve"
                action={approveRecurringAction.bind(null, tenantId, companyId)}
                idempotencyKey={approvalKey}
                fields={[
                  { kind: 'hidden', name: 'terms', value: JSON.stringify(state.terms) },
                  { kind: 'hidden', name: 'basis', value: p.basis },
                ]}
                submit="Approve schedule"
                pending="Approving…"
              />
            ) : (
              <p className="m-0 text-[13px] text-muted-foreground">
                Nothing can be approved until the preview above has no blocker.
              </p>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
