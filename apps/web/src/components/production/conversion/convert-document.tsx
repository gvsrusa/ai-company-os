'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  conversionAction,
  conversionReceiptAction,
  retryConversionAction,
  type ConversionReceiptState,
  type ConversionState,
} from '@/app/conversion-production-actions';

/** What each stated loss kind means, in words. */
export const CONVERSION_LOSS: Record<string, string> = {
  missing_glyph: 'a character has no glyph in the PDF faces',
  image_not_embedded: 'an image is not fetched or embedded',
  raw_html_dropped: 'raw HTML is dropped',
  link_not_annotated: 'a link is kept as text only',
  layout_not_preserved: 'page layout is not kept',
  page_breaks_dropped: 'page breaks are dropped',
  table_structure_not_detected: 'table structure is not detected',
  heading_level_approximate: 'heading levels are approximate',
  link_position_approximate: 'link positions are approximate',
  image_dropped: 'an image is dropped',
  text_loss: 'text is lost',
};

const PRESERVE = [
  ['textOrder', 'Text in order'],
  ['headings', 'Headings'],
  ['links', 'Links'],
  ['tables', 'Tables'],
  ['images', 'Images'],
] as const;

function Submit({
  name,
  value,
  label,
  busy,
}: {
  name?: string;
  value?: string;
  label: string;
  busy: string;
}) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      name={name}
      value={value}
      variant="outline"
      disabled={pending}
      aria-disabled={pending}
    >
      {pending ? busy : label}
    </Button>
  );
}

const input = 'w-full';

/**
 * Cowork 23e: convert this criterion's evidence with one qualified profile. Preview first (losses
 * per element, conflicts with what must be kept, checks); only "Convert" runs anything.
 */
export function ConvertDocument({
  tenantId,
  taskId,
  selection,
  employees,
  profiles,
}: {
  tenantId: string;
  taskId: string;
  selection: { position: string; criterion: string; taskVersion: string; evidenceId: string };
  employees: { id: string; name: string }[];
  /** Profiles that read this evidence's type, with their availability. */
  profiles: { name: string; label: string; available: boolean; note: string }[];
}) {
  const router = useRouter();
  const [state, action] = useActionState<ConversionState, FormData>(conversionAction, {
    status: 'idle',
  });
  const first = profiles.find((p) => p.available)?.name ?? '';
  const [v, setV] = useState({
    agentId: employees[0]?.id ?? '',
    profile: first,
    title: '',
    maxPages: '20',
    maxTextLossPermille: '0',
  });
  const [keep, setKeep] = useState<Record<string, boolean>>({
    textOrder: true,
    headings: true,
    links: true,
    tables: false,
    images: false,
  });
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) =>
    setV((o) => ({ ...o, [k]: e.target.value }));
  const err = state.status === 'error' ? state.fields : {};
  const p = state.status === 'preview' ? state.preview : null;
  const field = (k: 'title' | 'maxPages' | 'maxTextLossPermille', label: string) => (
    <label className="grid gap-1 text-[13px]">
      <span>{label}</span>
      <input
        name={k}
        inputMode={k === 'title' ? undefined : 'numeric'}
        value={v[k]}
        onChange={set(k)}
        aria-invalid={err[k] ? true : undefined}
        className={input}
      />
      {err[k] && <span className="text-destructive">{err[k]}</span>}
    </label>
  );

  return (
    <form
      action={action}
      // Controlled fields: React resets a form after its action settles, which would otherwise
      // send a request other than the one previewed and be refused as stale.
      onReset={(e) => e.preventDefault()}
      className="mt-2 grid max-w-xl gap-3"
      aria-label="Convert document"
    >
      {Object.entries({ tenantId, taskId, ...selection }).map(([k, val]) => (
        <input key={k} type="hidden" name={k} value={val} />
      ))}
      <fieldset className="m-0 grid gap-1 border-0 p-0">
        <legend className="text-[13px] font-medium">Conversion</legend>
        {profiles.map((o) => (
          <label key={o.name} className="flex items-start gap-2 text-[13px]">
            <input
              type="radio"
              name="profile"
              value={o.name}
              checked={v.profile === o.name}
              disabled={!o.available}
              onChange={set('profile')}
              className="mt-1"
            />
            <span className="min-w-0 break-words">
              {o.label}
              {o.available ? '' : ' (unavailable)'}
              <span className="block text-muted-foreground">{o.note}</span>
            </span>
          </label>
        ))}
        {err.profile && <span className="text-[13px] text-destructive">{err.profile}</span>}
      </fieldset>
      <label className="grid gap-1 text-[13px]">
        <span>AI employee</span>
        <select name="agentId" value={v.agentId} onChange={set('agentId')} className={input}>
          {employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        {err.agentId && <span className="text-destructive">{err.agentId}</span>}
      </label>
      <fieldset className="m-0 grid gap-1 border-0 p-0">
        <legend className="text-[13px] font-medium">Must be kept</legend>
        <span className="text-[13px] text-muted-foreground">
          Validation fails if the output loses anything ticked here.
        </span>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {PRESERVE.map(([k, label]) => (
            <label key={k} className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                name={k}
                checked={keep[k]}
                onChange={() => setKeep((o) => ({ ...o, [k]: !o[k] }))}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-3">
        {field('title', 'PDF title (optional)')}
        {field('maxPages', 'Most pages')}
        {field('maxTextLossPermille', 'Text loss allowed (‰)')}
      </div>

      {p && state.status === 'preview' && (
        <section aria-label="Before converting" className="border-l-2 border-border-strong pl-4">
          <h4 className="m-0 text-sm font-medium">Before converting</h4>
          <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]">
            {p.inputs.map((i) => (
              <li key={i.evidenceId} className="min-w-0 break-words">
                Source: {i.detected.pages === null ? '' : `${i.detected.pages} pages, `}
                {i.detected.elements} elements, {i.detected.headings} headings, {i.detected.links}{' '}
                links, {i.detected.images} images.{' '}
                <code className="break-all text-muted-foreground">{i.source.sha256}</code>
              </li>
            ))}
            <li>
              Becomes {p.target.mime}
              {p.target.pages ? `, about ${p.target.pages} pages` : ''}, by {p.employee.name}, on
              the platform with no network, within {p.limits.timeoutSeconds} s.
            </li>
          </ul>
          <p className="m-0 mt-2 text-[13px] font-medium">Expected losses</p>
          {p.expectedLosses.length ? (
            <ul className="m-0 mt-1 list-disc pl-5 text-[13px]">
              {p.expectedLosses.map((l, n) => (
                <li key={n} className="break-words">
                  {l.element}: {CONVERSION_LOSS[l.kind] ?? l.kind}. {l.detail}
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-[13px]">None expected.</p>
          )}
          {p.conflicts.length > 0 && (
            <p role="alert" className="m-0 mt-2 text-[13px] text-destructive">
              These losses break what must be kept, so validation will fail:{' '}
              {p.conflicts.join('; ')}.
            </p>
          )}
          <p className="m-0 mt-2 text-[13px]">An independent validator then checks:</p>
          <ul className="m-0 mt-1 list-disc pl-5 text-[13px]">
            {p.checks.map((c) => (
              <li key={c.id}>{c.label}</li>
            ))}
          </ul>
          <input type="hidden" name="previewSha256" value={p.previewSha256} />
          <input type="hidden" name="key" value={state.key} />
        </section>
      )}

      <div className="flex flex-wrap gap-2">
        <Submit
          name="step"
          value="preview"
          label={p ? 'Preview again' : 'Preview'}
          busy="Previewing…"
        />
        {p && <Submit name="step" value="confirm" label="Convert" busy="Converting…" />}
      </div>
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        {state.status === 'error'
          ? state.message
          : state.status === 'done'
            ? `Converted: ${state.state.replace('_', ' ')}.`
            : ''}
      </p>
    </form>
  );
}

/** Lease the next attempt of a conversion whose worker was lost or that never started. */
export function RetryConversion({
  tenantId,
  taskId,
  jobId,
}: {
  tenantId: string;
  taskId: string;
  jobId: string;
}) {
  const router = useRouter();
  const [state, action] = useActionState<ConversionState, FormData>(retryConversionAction, {
    status: 'idle',
  });
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  return (
    <form action={action} className="mt-1 grid justify-items-start gap-1">
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="taskId" value={taskId} />
      <input type="hidden" name="jobId" value={jobId} />
      <Submit label="Run the next attempt" busy="Running…" />
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        {state.status === 'error' ? state.message : ''}
      </p>
    </form>
  );
}

/**
 * A reviewer records what an independent reader showed: for a PDF, its page count and the text
 * it extracted; for Markdown, one edit saved and what reopening showed.
 */
export function ConversionReceiptForm({
  tenantId,
  taskId,
  jobId,
  outputSha256,
  operation,
}: {
  tenantId: string;
  taskId: string;
  jobId: string;
  outputSha256: string;
  operation: 'compare_pages' | 'edit_reopen';
}) {
  const router = useRouter();
  const [state, action] = useActionState<ConversionReceiptState, FormData>(
    conversionReceiptAction,
    { status: 'idle' },
  );
  const [v, setV] = useState({
    readerName: '',
    readerVersion: '',
    pages: '',
    find: '',
    replace: '',
    headingsShown: '',
    text: '',
  });
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) =>
    setV((o) => ({ ...o, [k]: e.target.value }));
  const field = (k: keyof typeof v, label: string) => (
    <label className="grid gap-1 text-[13px]">
      <span>{label}</span>
      <input name={k} value={v[k]} onChange={set(k)} className={input} />
    </label>
  );
  const pdf = operation === 'compare_pages';
  return (
    <details className="mt-1 text-[13px]">
      <summary>{pdf ? 'Record what a PDF reader showed' : 'Record an edit and reopen'}</summary>
      <form
        action={action}
        onReset={(e) => e.preventDefault()}
        className="mt-2 grid max-w-xl gap-2"
        aria-label="Conversion reader receipt"
      >
        {Object.entries({ tenantId, taskId, jobId, outputSha256, operation }).map(([k, val]) => (
          <input key={k} type="hidden" name={k} value={val} />
        ))}
        <div className="grid gap-2 sm:grid-cols-2">
          {field('readerName', pdf ? 'Reader' : 'Editor')}
          {field('readerVersion', 'Version')}
        </div>
        {pdf ? (
          field('pages', 'Pages shown')
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {field('find', 'Text replaced')}
            {field('replace', 'Replaced with')}
          </div>
        )}
        <label className="grid gap-1 text-[13px]">
          <span>{pdf ? 'Text the reader extracted' : 'Text after reopening'}</span>
          <textarea name="text" rows={4} value={v.text} onChange={set('text')} />
        </label>
        {!pdf && (
          <label className="grid gap-1 text-[13px]">
            <span>Headings shown after reopening, one per line</span>
            <textarea
              name="headingsShown"
              rows={3}
              value={v.headingsShown}
              onChange={set('headingsShown')}
            />
          </label>
        )}
        <div>
          <Submit label="Record receipt" busy="Recording…" />
        </div>
        <p role="status" className="m-0 text-muted-foreground">
          {state.status === 'error'
            ? state.message
            : state.status === 'done'
              ? state.outcome === 'passed'
                ? 'Recorded: the reader showed the delivered file.'
                : `Recorded as failed: ${state.mismatches.join('; ')}.`
              : ''}
        </p>
      </form>
    </details>
  );
}
