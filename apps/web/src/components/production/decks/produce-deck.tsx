'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { deckAction, retryDeckAction, type DeckState } from './actions';

const AVAILABILITY: Record<string, string> = {
  qualified: 'Produced and checked here',
  structure_only: 'Written and checked in the file; playback not observed',
  unsupported: 'Not supported',
};
const FEATURE: Record<string, string> = {
  editable_deck: 'Editable slides',
  pitch_order: 'Pitch section order',
  morph: 'Morph transition',
  model3d: '3D objects',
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

const STARTER = `# cover | Title of the deck
- One line on what this is

# problem | The problem
- What hurts today`;

/**
 * Cowork 23d (ADR-0238 addendum): ask for an editable deck from this criterion's evidence. Preview
 * first (outline, inputs, checks, and what each requested feature can and cannot be shown to do);
 * only "Produce deck" runs anything.
 */
export function ProduceDeck({
  tenantId,
  taskId,
  selection,
  employees,
  image,
}: {
  tenantId: string;
  taskId: string;
  selection: { position: string; criterion: string; taskVersion: string; evidenceId: string };
  employees: { id: string; name: string }[];
  /** Whether the evidence previews as an image (it can then be placed with `image:`). */
  image: boolean;
}) {
  const router = useRouter();
  const [state, action] = useActionState<DeckState, FormData>(deckAction, { status: 'idle' });
  const [v, setV] = useState({
    agentId: employees[0]?.id ?? '',
    profile: 'presentation',
    title: '',
    outline: STARTER,
    source: true,
  });
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  const set = (k: keyof typeof v) => (e: { target: { value: string; checked?: boolean } }) =>
    setV((o) => ({ ...o, [k]: typeof o[k] === 'boolean' ? !!e.target.checked : e.target.value }));
  const err = state.status === 'error' ? state.fields : {};
  const p = state.status === 'preview' ? state.preview : null;
  const described = (k: string) => (err[k] ? `pd-${k}-err` : undefined);
  const fieldError = (k: string) =>
    err[k] && (
      <span id={`pd-${k}-err`} className="text-destructive">
        {err[k]}
      </span>
    );

  return (
    <form
      action={action}
      // Every field is controlled: React's post-action reset must not change what was previewed.
      onReset={(e) => e.preventDefault()}
      className="mt-2 grid max-w-xl gap-3"
      aria-label="Produce deck"
    >
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="taskId" value={taskId} />
      {Object.entries(selection).map(([k, val]) => (
        <input key={k} type="hidden" name={k} value={val} />
      ))}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-[13px]">
          <span>AI employee</span>
          <select
            name="agentId"
            value={v.agentId}
            onChange={set('agentId')}
            aria-invalid={err.agentId ? true : undefined}
            aria-describedby={described('agentId')}
          >
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
          {fieldError('agentId')}
        </label>
        <label className="grid gap-1 text-[13px]">
          <span>Profile</span>
          <select
            name="profile"
            value={v.profile}
            onChange={set('profile')}
            aria-invalid={err.profile ? true : undefined}
            aria-describedby={described('profile')}
          >
            <option value="presentation">Presentation</option>
            <option value="pitch">
              Pitch (problem, solution, market, business model, team, ask)
            </option>
            <option value="morph">Presentation with Morph</option>
            <option value="morph_3d">Morph with 3D (not supported)</option>
          </select>
          {fieldError('profile')}
        </label>
      </div>
      <label className="grid gap-1 text-[13px]">
        <span>Deck title</span>
        <input
          name="title"
          value={v.title}
          onChange={set('title')}
          aria-invalid={err.title ? true : undefined}
          aria-describedby={described('title')}
          className="w-full"
        />
        {fieldError('title')}
      </label>
      <label className="grid gap-1 text-[13px]">
        <span>Slides</span>
        <textarea
          name="outline"
          rows={10}
          value={v.outline}
          onChange={set('outline')}
          aria-invalid={err.outline ? true : undefined}
          aria-describedby={`pd-outline-hint${err.outline ? ' pd-outline-err' : ''}`}
          className="w-full font-mono"
        />
        <span id="pd-outline-hint" className="text-muted-foreground">
          “# key | Title” starts a slide; then “- bullet”, “shape: key | rect | text | x,y,w,h”,
          “chart: column | title | a=1, b=2”{image ? ', “image: alt text”' : ''} and “morph” (Morph
          from the previous slide; it needs a shape with the same key on both).
        </span>
        {fieldError('outline')}
      </label>
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" name="source" checked={v.source} onChange={set('source')} />
        Record this evidence as every slide’s source
      </label>

      {p && state.status === 'preview' && (
        <section aria-label="Before producing" className="border-l-2 border-border-strong pl-4">
          <h4 className="m-0 text-sm font-medium">Before producing</h4>
          <ol className="m-0 mt-1 list-decimal pl-5 text-[13px]">
            {p.outline.map((s) => (
              <li key={s.key}>
                {s.title}
                <span className="text-muted-foreground">
                  {' '}
                  · {s.bullets} bullets
                  {s.shapes.length > 0 ? `, shapes ${s.shapes.join(', ')}` : ''}
                  {s.chart ? `, ${s.chart} chart` : ''}
                  {s.image ? ', image' : ''}
                  {s.transition === 'morph' ? ', Morph from the previous slide' : ''}
                </span>
              </li>
            ))}
          </ol>
          <ul className="m-0 mt-2 grid list-none gap-1 p-0 text-[13px]">
            {p.inputs.map((i) => (
              <li key={i.evidenceId}>
                Input: {i.bytes} bytes
                {i.image ? `, ${i.image.format} ${i.image.width}×${i.image.height}` : ''},{' '}
                <code className="break-all">{i.source.sha256}</code>
              </li>
            ))}
            <li>
              Produced by {p.employee.name} on the platform with no network access, within{' '}
              {p.limits.timeoutSeconds} s.
            </li>
          </ul>
          <p className="m-0 mt-2 text-[13px]">Requested features:</p>
          <ul className="m-0 mt-1 list-disc pl-5 text-[13px]">
            {p.features
              .filter((f) => f.requested || f.availability === 'unsupported')
              .map((f) => (
                <li key={f.feature}>
                  {FEATURE[f.feature]}: {AVAILABILITY[f.availability]}
                  {f.requested ? '' : ' (not requested)'}.{' '}
                  <span className="text-muted-foreground">{f.detail}</span>
                </li>
              ))}
          </ul>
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
          label={p ? 'Preview again' : 'Preview deck'}
          busy="Previewing…"
        />
        {p && <Submit name="step" value="confirm" label="Produce deck" busy="Producing…" />}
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

/** Lease the next attempt of a deck job whose worker was lost or that never started. */
export function RetryDeck({
  tenantId,
  taskId,
  jobId,
}: {
  tenantId: string;
  taskId: string;
  jobId: string;
}) {
  const router = useRouter();
  const [state, action] = useActionState<DeckState, FormData>(retryDeckAction, { status: 'idle' });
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
