'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { ActionForm } from '@/components/action-form';
import { Field, FormError, SelectField, Submit, useFocusInvalid } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { addRange, redacted, type Range } from '../../../agents/skills/chat-drafts/model';
import { dollars, offset, utc, wall } from '../../../routines/model';
import { approveDraftAction, previewDraftAction, type DraftPreviewState } from './actions';

type Option = { value: string; label: string };
export type DraftMessage = { id: string; sequence: number; body: string; mine: boolean };

const MAX = 20;
const PRESETS: Option[] = [
  { value: 'weekdays', label: 'Every weekday at a time' },
  { value: 'daily', label: 'Every day at a time' },
  { value: 'weekly', label: 'Once a week on a day, at a time' },
  { value: 'hourly', label: 'Every hour at a minute' },
  { value: 'custom', label: 'Custom cron expression' },
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Cowork 19c (ADR-0231 addendum 2): a routine of this conversation from a schedule preset and,
 * optionally, selected messages with passages redacted (06c's contract). The preview is 19b's —
 * upcoming local and UTC times, context, caps, route, blockers — plus where the terms came from;
 * approval sends exactly those terms back.
 */
export function DraftEditor({
  tenantId,
  companyId,
  sessionId,
  employees,
  messages,
  approvalKey,
}: {
  tenantId: string;
  companyId: string;
  sessionId: string;
  employees: Option[];
  messages: DraftMessage[];
  approvalKey: string;
}) {
  const [state, action] = useActionState<DraftPreviewState, FormData>(
    previewDraftAction.bind(null, tenantId, sessionId),
    {},
  );
  const ref = useFocusInvalid(state);
  const zone = useRef<HTMLInputElement>(null);
  const areas = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const [picked, setPicked] = useState<string[]>([]);
  const [redactions, setRedactions] = useState<Record<string, Range[]>>({});
  const [preset, setPreset] = useState(state.values?.presetId ?? 'weekdays');
  useEffect(() => {
    const el = zone.current;
    if (el && !el.dataset.touched)
      el.value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }, []);
  const v = state.values ?? {};
  const e = state.fieldErrors ?? {};
  const p = state.preview;
  const s = p?.schedule;
  const history = messages
    .filter((m) => picked.includes(m.id))
    .map((m) => ({ messageId: m.id, redactions: redactions[m.id] ?? [] }));
  const redact = (id: string) => {
    const el = areas.current[id];
    if (!el || el.selectionStart === el.selectionEnd) return;
    setRedactions((r) => ({
      ...r,
      [id]: addRange(r[id] ?? [], { start: el.selectionStart, end: el.selectionEnd }),
    }));
  };

  return (
    <div className="grid gap-6">
      <form ref={ref} action={action} className="form grid gap-4" noValidate>
        <FormError message={state.error} />
        <input type="hidden" name="history" value={JSON.stringify(history)} />
        <Field
          id="draft-title"
          name="title"
          label="Title"
          required
          maxLength={200}
          defaultValue={v.title}
          error={e.title}
        />
        <SelectField
          id="draft-agent"
          name="agentId"
          label="AI employee"
          options={employees}
          defaultValue={v.agentId}
          error={e.agentId}
        />
        <div className="field">
          <label htmlFor="draft-preset">Repeat</label>
          <select
            id="draft-preset"
            name="presetId"
            value={preset}
            onChange={(ev) => setPreset(ev.target.value)}
            aria-invalid={e.presetId ? true : undefined}
          >
            {PRESETS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
        {preset === 'hourly' && (
          <Field
            id="draft-minute"
            name="minute"
            label="Minute past the hour"
            pattern="[0-9]{1,2}"
            defaultValue={v.minute ?? '0'}
            error={e.minute}
          />
        )}
        {preset === 'weekly' && (
          <SelectField
            id="draft-weekday"
            name="weekday"
            label="Day of the week"
            options={DAYS.map((d, i) => ({ value: String(i), label: d }))}
            defaultValue={v.weekday ?? '1'}
            error={e.weekday}
          />
        )}
        {(preset === 'daily' || preset === 'weekdays' || preset === 'weekly') && (
          <div className="field">
            <label htmlFor="draft-time">Time of day</label>
            <input
              id="draft-time"
              name="time"
              type="time"
              step={60}
              defaultValue={v.time ?? '09:00'}
              aria-invalid={e.time ? true : undefined}
              aria-describedby={e.time ? 'draft-time-error' : undefined}
            />
            {e.time && (
              <span className="error" id="draft-time-error">
                {e.time}
              </span>
            )}
          </div>
        )}
        {preset === 'custom' && (
          <Field
            id="draft-expression"
            name="expression"
            label="Cron expression"
            help="minute hour day-of-month month day-of-week, e.g. 30 7 * * 1-5. Occurrences at least 15 minutes apart."
            maxLength={120}
            defaultValue={v.expression}
            error={e.expression}
          />
        )}
        <div className="field">
          <label htmlFor="draft-zone">Time zone</label>
          <input
            ref={zone}
            id="draft-zone"
            name="timeZone"
            type="text"
            required
            maxLength={64}
            autoComplete="off"
            defaultValue={v.timeZone ?? 'UTC'}
            onInput={(ev) => (ev.currentTarget.dataset.touched = '1')}
            aria-describedby="draft-zone-help"
          />
          <span className="help" id="draft-zone-help">
            An IANA name such as Europe/Berlin or America/New_York.
          </span>
        </div>

        <fieldset className="grid gap-3">
          <legend className="font-semibold">
            Messages to learn from (optional){' '}
            <span className="font-normal text-muted-foreground tabular-nums">
              ({picked.length} of at most {MAX} selected)
            </span>
          </legend>
          {e.history && <p className="error m-0">{e.history}</p>}
          {messages.length === 0 ? (
            <p className="m-0 text-muted-foreground">This conversation has no messages yet.</p>
          ) : (
            <ol className="m-0 grid max-h-[28rem] list-none gap-3 overflow-y-auto p-0">
              {messages.map((m) => {
                const on = picked.includes(m.id);
                const rs = redactions[m.id] ?? [];
                return (
                  <li key={m.id} className="grid gap-2 [overflow-wrap:anywhere]">
                    <label className="flex items-baseline gap-2">
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={!on && picked.length >= MAX}
                        onChange={() =>
                          setPicked((x) =>
                            x.includes(m.id) ? x.filter((y) => y !== m.id) : [...x, m.id],
                          )
                        }
                      />
                      <span>
                        Message <span className="tabular-nums">#{m.sequence}</span>,{' '}
                        {m.mine ? 'you' : 'another member'}
                      </span>
                    </label>
                    {on ? (
                      <div className="grid gap-2 pl-6">
                        <label htmlFor={`draft-m-${m.id}`} className="text-[13px]">
                          Select a passage to keep out, then choose Redact selection
                        </label>
                        <textarea
                          id={`draft-m-${m.id}`}
                          ref={(el) => {
                            areas.current[m.id] = el;
                          }}
                          readOnly
                          value={m.body}
                          rows={Math.min(6, m.body.split('\n').length + 1)}
                          className="font-mono text-[13px]"
                        />
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => redact(m.id)}
                          >
                            Redact selection
                          </Button>
                          {rs.length > 0 && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setRedactions((r) => ({ ...r, [m.id]: [] }))}
                            >
                              Undo redactions
                            </Button>
                          )}
                        </div>
                        <p className="m-0 text-[13px] text-muted-foreground">
                          The routine gets:{' '}
                          <span className="whitespace-pre-wrap text-foreground">
                            {redacted(m.body, rs)}
                          </span>
                        </p>
                      </div>
                    ) : (
                      <p className="m-0 line-clamp-2 pl-6 whitespace-pre-wrap text-muted-foreground">
                        {m.body}
                      </p>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </fieldset>

        <Field
          id="draft-instruction"
          name="instruction"
          label="Instruction"
          help="What the employee does at each occurrence. Leave empty to use the selected passages."
          maxLength={8000}
          multiline
          defaultValue={v.instruction}
          error={e.instruction}
        />
        <div className="field">
          <label htmlFor="draft-ends">Authority ends (UTC)</label>
          <input
            id="draft-ends"
            name="endsLocal"
            type="datetime-local"
            step={60}
            defaultValue={v.endsLocal}
            aria-invalid={e.endsLocal ? true : undefined}
            aria-describedby={`draft-ends-help${e.endsLocal ? ' draft-ends-error' : ''}`}
          />
          <span className="help" id="draft-ends-help">
            No occurrence starts after this. At most a year from now.
          </span>
          {e.endsLocal && (
            <span className="error" id="draft-ends-error">
              {e.endsLocal}
            </span>
          )}
        </div>
        <SelectField
          id="draft-missed"
          name="missedTrigger"
          label="Instants missed while offline or paused"
          options={[
            { value: 'skip', label: 'Skip them all' },
            { value: 'catch_up_once', label: 'Run the latest one once, late' },
          ]}
          defaultValue={v.missedTrigger}
        />
        <SelectField
          id="draft-context"
          name="contextKind"
          label="Context"
          options={[
            { value: 'fresh', label: 'Fresh at every occurrence' },
            { value: 'latest', label: 'Continue this conversation at its latest revision' },
            { value: 'pinned', label: 'Continue this conversation pinned at a revision' },
          ]}
          defaultValue={v.contextKind}
        />
        <Field
          id="draft-pinned"
          name="pinnedRevision"
          label="Pinned revision (pinned context only)"
          pattern="[0-9]{1,9}"
          defaultValue={v.pinnedRevision}
          error={e.pinnedRevision}
        />
        <Field
          id="draft-occurrence-cap"
          name="occurrenceCap"
          label="Paid spend per occurrence (US dollars)"
          help="0 to 1.00. Above 0 needs an owner and the company’s unattended spend authorization."
          pattern="[0-9]+(\.[0-9]{1,6})?"
          defaultValue={v.occurrenceCap ?? '0'}
          error={e.occurrenceCap}
        />
        <Field
          id="draft-cumulative-cap"
          name="cumulativeCap"
          label="Paid spend across all occurrences (US dollars)"
          help="0 to 100.00, at least the per-occurrence cap."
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
          <section aria-labelledby="draft-preview-h" className="grid gap-3">
            <h2 id="draft-preview-h" className="m-0 text-base font-semibold">
              Preview: {p.source.preset.title} ({p.source.preset.expression})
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
              <dt className="text-muted-foreground">Conversation</dt>
              <dd className="m-0 [overflow-wrap:anywhere]">{p.conversation.title}</dd>
              <dt className="text-muted-foreground">Instruction</dt>
              <dd className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                {p.instructionSeeded ? '(from the selected passages) ' : ''}
                {p.terms.instruction}
              </dd>
              {p.source.messages && (
                <>
                  <dt className="text-muted-foreground">Messages used</dt>
                  <dd className="m-0">
                    {p.source.messages.map((m) => `#${m.sequence}`).join(', ')} (references only;
                    their text is not stored with the routine)
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">Occurrences before the end</dt>
              <dd className="m-0">
                {s.countCapped ? `more than ${s.occurrencesBeforeEnd}` : s.occurrencesBeforeEnd} ·
                ends {utc(s.endsAt)}
              </dd>
              <dt className="text-muted-foreground">Employee and route</dt>
              <dd className="m-0 [overflow-wrap:anywhere]">
                {p.employee.name} · {p.route.modelRoutes.join(', ') || 'no route'}
              </dd>
              <dt className="text-muted-foreground">Context</dt>
              <dd className="m-0">
                {p.context.kind === 'fresh'
                  ? 'Fresh (no earlier conversation)'
                  : `This conversation, at revision ${p.context.currentRevision} now; ${
                      p.context.boundary === 'pinned'
                        ? `pinned to revision ${p.context.pinnedRevision}`
                        : 'its latest revision at each occurrence'
                    }`}
              </dd>
              <dt className="text-muted-foreground">Spend</dt>
              <dd className="m-0">
                <strong>{dollars(p.spend.maximumPerOccurrenceMicros)}</strong> per occurrence, at
                most {dollars(p.spend.cumulativeCapMicros)} in total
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
                id="draft-approve"
                action={approveDraftAction.bind(null, tenantId, companyId, sessionId)}
                idempotencyKey={approvalKey}
                fields={[
                  { kind: 'hidden', name: 'terms', value: JSON.stringify(state.terms) },
                  { kind: 'hidden', name: 'basis', value: p.basis },
                ]}
                submit="Approve routine"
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
