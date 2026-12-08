'use client';

import { useActionState, useEffect, useRef } from 'react';
import { ActionForm } from '@/components/action-form';
import { Field, FormError, SelectField, Submit, useFocusInvalid } from '@/components/fields';
import { approveRoutineAction, previewRoutineAction, type PreviewState } from './actions';
import { dollars, offset, utc, wall } from './model';

type Option = { value: string; label: string };

const BASIS_TEXT = {
  none_requested: 'No paid spend requested: the run is admitted only as unpaid ($0).',
  company_authorization_missing:
    'The company has no unattended spend authorization, so the maximum is $0.',
  company_authorization_expires_before_due:
    'The company’s unattended spend authorization ends before the due time, so the maximum is $0.',
  authorized: 'Bounded by the requested limit, the company authorization and the policy.',
} as const;

/**
 * Cowork 19a (ADR-0231): describe one occurrence, preview it (local and UTC time, route, maximum
 * spend, blockers), then approve exactly what the preview showed. A local time that occurs twice
 * asks which one; one that does not exist is refused with the reason.
 */
export function RoutineEditor({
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
  const [state, action] = useActionState<PreviewState, FormData>(
    previewRoutineAction.bind(null, tenantId, companyId),
    {},
  );
  const ref = useFocusInvalid(state);
  const zone = useRef<HTMLInputElement>(null);
  // The browser's zone is the likeliest answer; fill it once, the person may change it.
  useEffect(() => {
    const el = zone.current;
    if (el && !el.dataset.touched)
      el.value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }, []);
  const v = state.values ?? {};
  const e = state.fieldErrors ?? {};
  const p = state.preview;
  const s = p?.schedule;
  return (
    <div className="grid gap-6">
      <form ref={ref} action={action} className="form grid gap-4" noValidate>
        <FormError message={state.error} />
        <Field
          id="routine-title"
          name="title"
          label="Title"
          required
          maxLength={200}
          defaultValue={v.title}
          error={e.title}
        />
        <Field
          id="routine-instruction"
          name="instruction"
          label="Instruction"
          help="What the employee does when the occurrence fires. It starts with fresh context."
          required
          maxLength={8000}
          multiline
          defaultValue={v.instruction}
          error={e.instruction}
        />
        <SelectField
          id="routine-project"
          name="projectId"
          label="Project"
          options={projects}
          defaultValue={v.projectId}
          error={e.projectId}
        />
        <SelectField
          id="routine-agent"
          name="agentId"
          label="AI employee"
          options={employees}
          defaultValue={v.agentId}
          error={e.agentId}
        />
        <div className="field">
          <label htmlFor="routine-local">Local date and time</label>
          <input
            id="routine-local"
            name="localTime"
            type="datetime-local"
            step={60}
            required
            defaultValue={v.localTime}
            aria-invalid={e.localTime ? true : undefined}
            aria-describedby={e.localTime ? 'routine-local-error' : undefined}
          />
          {e.localTime && (
            <span className="error" id="routine-local-error">
              {e.localTime}
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor="routine-zone">Time zone</label>
          <input
            ref={zone}
            id="routine-zone"
            name="timeZone"
            type="text"
            required
            maxLength={64}
            autoComplete="off"
            defaultValue={v.timeZone ?? 'UTC'}
            onInput={(ev) => (ev.currentTarget.dataset.touched = '1')}
            aria-invalid={e.timeZone ? true : undefined}
            aria-describedby={`routine-zone-help${e.timeZone ? ' routine-zone-error' : ''}`}
          />
          <span className="help" id="routine-zone-help">
            An IANA name such as Europe/Berlin or America/New_York.
          </span>
          {e.timeZone && (
            <span className="error" id="routine-zone-error">
              {e.timeZone}
            </span>
          )}
        </div>
        {s?.ambiguous && (
          <SelectField
            id="routine-fold"
            name="fold"
            label="This local time occurs twice. Which one?"
            options={s.candidates.map((c) => ({
              value: c.fold,
              label: `The ${c.fold} one: ${utc(c.dueAt)} (${offset(c.utcOffsetSeconds)})`,
            }))}
            defaultValue={v.fold || undefined}
          />
        )}
        <Field
          id="routine-window"
          name="windowHours"
          label="Authority window (hours after the due time)"
          help="After this the occurrence expires unfired. 1 to 168 hours."
          required
          pattern="[0-9]{1,3}"
          defaultValue={v.windowHours ?? '1'}
          error={e.windowHours}
        />
        <SelectField
          id="routine-missed"
          name="missedTrigger"
          label="If it is noticed late (more than 10 minutes)"
          options={[
            { value: 'skip', label: 'Skip it' },
            { value: 'catch_up_once', label: 'Run it once, late' },
          ]}
          defaultValue={v.missedTrigger}
        />
        <Field
          id="routine-spend"
          name="spendLimitMicros"
          label="Paid spend limit (US dollars)"
          help="0 to 1.00. Above 0 needs an owner and the company’s unattended spend authorization."
          pattern="[0-9]+(\.[0-9]{1,6})?"
          defaultValue={v.spendLimitMicros ?? '0'}
          error={e.spendLimitMicros}
        />
        <Submit pending="Previewing…" secondary>
          Preview
        </Submit>
      </form>

      <div role="status" aria-live="polite" className="empty:hidden">
        {p && s && (
          <section aria-labelledby="routine-preview-h" className="grid gap-3">
            <h2 id="routine-preview-h" className="m-0 text-base font-semibold">
              Preview
            </h2>
            <dl className="m-0 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
              <dt className="text-muted-foreground">Local time</dt>
              <dd className="m-0">
                {wall(s.localTime)} {s.timeZone}
              </dd>
              <dt className="text-muted-foreground">UTC</dt>
              <dd className="m-0 tabular-nums">
                {s.dueAt
                  ? `${utc(s.dueAt)} (${offset(s.utcOffsetSeconds ?? 0)})`
                  : 'Choose which occurrence of this local time, then preview again.'}
              </dd>
              <dt className="text-muted-foreground">Expires</dt>
              <dd className="m-0 tabular-nums">{utc(p.expiresAt)}</dd>
              <dt className="text-muted-foreground">Employee and route</dt>
              <dd className="m-0 [overflow-wrap:anywhere]">
                {p.employee.name} · {p.route.modelRoutes.join(', ') || 'no route'} ·{' '}
                {p.route.location === 'private'
                  ? `private worker pool ${p.route.workerPool?.name ?? ''}`
                  : 'hosted'}
              </dd>
              <dt className="text-muted-foreground">Project</dt>
              <dd className="m-0 [overflow-wrap:anywhere]">
                {p.project.name}
                {p.project.objective?.title ? ` · ${p.project.objective.title}` : ''}
              </dd>
              <dt className="text-muted-foreground">Context</dt>
              <dd className="m-0">Fresh (no earlier conversation)</dd>
              <dt className="text-muted-foreground">Maximum spend</dt>
              <dd className="m-0">
                <strong>{dollars(p.spend.maximumMicros)}</strong> · {BASIS_TEXT[p.spend.basis]}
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
            {p.canApprove && p.basis && state.terms ? (
              <ActionForm
                id="routine-approve"
                action={approveRoutineAction.bind(null, tenantId, companyId)}
                idempotencyKey={approvalKey}
                fields={[
                  { kind: 'hidden', name: 'terms', value: JSON.stringify(state.terms) },
                  { kind: 'hidden', name: 'basis', value: p.basis },
                ]}
                submit="Approve one-shot"
                pending="Approving…"
              />
            ) : (
              <p className="m-0 text-[13px] text-muted-foreground">
                Nothing can be approved until the preview above has no open question or blocker.
              </p>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
