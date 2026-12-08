'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  retryWordAction,
  wordProductionAction,
  type WordState,
} from '@/app/word-production-actions';

export const WORD_LOSS: Record<string, string> = {
  required_not_enforced: 'Word does not enforce required fields; the reader receipt checks them',
  max_length_not_enforced: 'Word does not enforce maximum lengths',
  template_body_replaced: 'the template’s body text is replaced',
  template_headers_footers_dropped: 'the template’s headers and footers are dropped',
  template_theme_dropped: 'the template’s theme is dropped',
  template_page_setup_dropped: 'the template’s page setup is dropped',
};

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

const slug = (s: string, i: number) =>
  (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || `section_${i + 1}`
  )
    .replace(/^[^a-z]/, 's')
    .slice(0, 32);

/**
 * Cowork 23c (ADR-0238 addendum): ask for a Word document or fillable form from the criterion's
 * text evidence. Preview first (inputs, sections, fields, losses, checks); only "Produce" runs.
 */
export function ProduceWord({
  tenantId,
  taskId,
  selection,
  employees,
  headings,
}: {
  tenantId: string;
  taskId: string;
  selection: { position: string; criterion: string; taskVersion: string; evidenceId: string };
  employees: { id: string; name: string }[];
  /** Markdown headings of the evidence, offered as the starting sections. */
  headings: string[];
}) {
  const router = useRouter();
  const [state, action] = useActionState<WordState, FormData>(wordProductionAction, {
    status: 'idle',
  });
  const first = headings.length > 0 ? headings : ['Summary'];
  const [v, setV] = useState({
    agentId: employees[0]?.id ?? '',
    kind: 'document',
    title: selection.criterion.slice(0, 200),
    sections: first
      .map((h, i) => `${slug(h, i)} | ${h} | 1${headings.length > 0 ? ` | ${h}` : ''}`)
      .join('\n'),
    fields: `full_name | Full name | text | ${slug(first[0] ?? '', 0)} | required`,
  });
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) =>
    setV((o) => ({ ...o, [k]: e.target.value }));
  const err = state.status === 'error' ? state.fields : {};
  const note = (k: string) =>
    err[k] && (
      <span id={`pw-${k}-err`} className="text-destructive">
        {err[k]}
      </span>
    );
  const described = (k: string) => (err[k] ? `pw-${k}-err` : undefined);
  const p = state.status === 'preview' ? state.preview : null;
  const noun = v.kind === 'form' ? 'form' : 'document';

  return (
    <form
      action={action}
      // Keep every controlled field after the action settles, so Produce sends what was previewed.
      onReset={(e) => e.preventDefault()}
      className="mt-2 grid max-w-xl gap-3"
      aria-label="Produce Word document"
    >
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="taskId" value={taskId} />
      {Object.entries(selection).map(([k, val]) => (
        <input key={k} type="hidden" name={k} value={val} />
      ))}
      <fieldset className="m-0 flex flex-wrap gap-4 border-0 p-0 text-[13px]">
        <legend className="mb-1">Produce</legend>
        {(['document', 'form'] as const).map((k) => (
          <label key={k} className="flex items-center gap-2">
            <input
              type="radio"
              name="kind"
              value={k}
              checked={v.kind === k}
              onChange={set('kind')}
            />
            {k === 'document' ? 'Word document' : 'Word form'}
          </label>
        ))}
      </fieldset>
      <label className="grid gap-1 text-[13px]">
        <span>AI employee</span>
        <select name="agentId" value={v.agentId} onChange={set('agentId')} className="w-full">
          {employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        {note('agentId')}
      </label>
      <label className="grid gap-1 text-[13px]">
        <span>Title</span>
        <input
          name="title"
          value={v.title}
          onChange={set('title')}
          aria-invalid={err.title ? true : undefined}
          aria-describedby={described('title')}
          className="w-full"
        />
        {note('title')}
      </label>
      <label className="grid gap-1 text-[13px]">
        <span>Sections, one per line: id | Heading | level | source heading</span>
        <textarea
          name="sections"
          rows={Math.min(8, Math.max(3, first.length))}
          value={v.sections}
          onChange={set('sections')}
          aria-invalid={err.sections ? true : undefined}
          aria-describedby={described('sections')}
          className="w-full"
        />
        <span className="text-muted-foreground">
          Ids are lowercase letters, digits and underscores. Level is 1 to 3. A source heading
          copies the paragraphs under that heading of the evidence.
        </span>
        {note('sections')}
      </label>
      {v.kind === 'form' && (
        <label className="grid gap-1 text-[13px]">
          <span>Fields, one per line: id | Label | type | section id | required | options</span>
          <textarea
            name="fields"
            rows={4}
            value={v.fields}
            onChange={set('fields')}
            aria-invalid={err.fields ? true : undefined}
            aria-describedby={described('fields')}
            className="w-full"
          />
          <span className="text-muted-foreground">
            Types: text, multiline, date, checkbox, dropdown. A dropdown lists its options comma
            separated.
          </span>
          {note('fields')}
        </label>
      )}

      {p && state.status === 'preview' && (
        <section aria-label="Before producing" className="border-l-2 border-border-strong pl-4">
          <h4 className="m-0 text-sm font-medium">Before producing</h4>
          <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]">
            {p.inputs.map((i) => (
              <li key={i.evidenceId}>
                {i.role === 'template' ? 'Template' : 'Source'}: {i.bytes} bytes,{' '}
                <code className="break-all">{i.source.sha256}</code>
              </li>
            ))}
            <li>
              Produced by {p.employee.name} on the platform with no network access, within{' '}
              {p.limits.timeoutSeconds} s.
            </li>
          </ul>
          <p className="m-0 mt-2 text-[13px]">
            {p.document.role === 'form' ? 'Form' : 'Document'} “{p.document.title}”:
          </p>
          <ul className="m-0 mt-1 list-disc pl-5 text-[13px]">
            {p.document.sections.map((s) => (
              <li key={s.id}>
                {s.heading} (level {s.level}, <code>{s.id}</code>):{' '}
                {s.paragraphs + (s.sourceParagraphs ?? 0)} paragraphs
                {s.sourceParagraphs !== null && `, ${s.sourceParagraphs} from the source`}
                {s.table && `, a ${s.table.columns}×${s.table.rows} table`}
              </li>
            ))}
          </ul>
          {p.document.fields.length > 0 && (
            <>
              <p className="m-0 mt-2 text-[13px]">Fields:</p>
              <ul className="m-0 mt-1 list-disc pl-5 text-[13px]">
                {p.document.fields.map((f) => (
                  <li key={f.id}>
                    {f.label} (<code>{f.id}</code>, {f.type}
                    {f.required ? ', required' : ''}) in <code>{f.sectionId}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
          {p.losses.length > 0 && (
            <p className="m-0 mt-2 text-[13px]">
              The {noun} does not keep: {p.losses.map((l) => WORD_LOSS[l] ?? l).join('; ')}.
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
          label={p ? 'Preview again' : `Preview ${noun}`}
          busy="Previewing…"
        />
        {p && <Submit name="step" value="confirm" label={`Produce ${noun}`} busy="Producing…" />}
      </div>
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        {state.status === 'error'
          ? state.message
          : state.status === 'done'
            ? `Produced: ${state.state.replace('_', ' ')}.`
            : ''}
      </p>
    </form>
  );
}

/** Lease the next attempt of a Word job whose worker was lost or that never started. */
export function RetryWord({
  tenantId,
  taskId,
  jobId,
}: {
  tenantId: string;
  taskId: string;
  jobId: string;
}) {
  const router = useRouter();
  const [state, action] = useActionState<WordState, FormData>(retryWordAction, {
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
