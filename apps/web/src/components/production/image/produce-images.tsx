'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  imageProductionAction,
  imageReceiptAction,
  retryImageProductionAction,
  type ImageProductionState,
  type ImageReceiptState,
} from '@/app/image-production-actions';

/** What each stated loss means, in words. */
export const IMAGE_LOSS: Record<string, string> = {
  exif_removed: 'EXIF metadata is removed',
  color_profile_removed: 'the colour profile is removed',
  bit_depth_reduced: '16-bit colour is reduced to 8-bit',
  alpha_dropped: 'transparency is dropped (JPEG has none)',
  resampled: 'pixels are resampled',
  lossy_compression: 'JPEG compression loses detail',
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

const input = 'w-full';
type Fields = {
  agentId: string;
  cropX: string;
  cropY: string;
  cropWidth: string;
  cropHeight: string;
  resizeWidth: string;
  resizeHeight: string;
  fit: string;
  format: string;
  quality: string;
  expectedWidth: string;
  expectedHeight: string;
};

/**
 * Cowork 23b: process this criterion's image evidence (crop, resize, convert) on the platform.
 * Preview first (inputs, the output each becomes, losses, destination, maximum charge, checks);
 * only "Produce images" runs anything.
 */
export function ProduceImages({
  tenantId,
  taskId,
  selection,
  employees,
  choices,
}: {
  tenantId: string;
  taskId: string;
  selection: { position: string; criterion: string; taskVersion: string; evidenceId: string };
  employees: { id: string; name: string }[];
  /** Evidence of this criterion that may be added to the batch (at most four in all). */
  choices: { id: string; label: string }[];
}) {
  const router = useRouter();
  const [state, action] = useActionState<ImageProductionState, FormData>(imageProductionAction, {
    status: 'idle',
  });
  const [v, setV] = useState<Fields>({
    agentId: employees[0]?.id ?? '',
    cropX: '',
    cropY: '',
    cropWidth: '',
    cropHeight: '',
    resizeWidth: '',
    resizeHeight: '',
    fit: 'inside',
    format: 'png',
    quality: '90',
    expectedWidth: '',
    expectedHeight: '',
  });
  const [picked, setPicked] = useState<string[]>([selection.evidenceId]);
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  const set = (k: keyof Fields) => (e: { target: { value: string } }) =>
    setV((o) => ({ ...o, [k]: e.target.value }));
  const err = state.status === 'error' ? state.fields : {};
  const num = (k: keyof Fields, label: string) => (
    <label className="grid gap-1 text-[13px]">
      <span>{label}</span>
      <input name={k} inputMode="numeric" value={v[k]} onChange={set(k)} className={input} />
    </label>
  );
  const group = (key: string, legend: string, hint: string, children: React.ReactNode) => (
    <fieldset
      className="m-0 grid gap-2 border-0 p-0"
      aria-invalid={err[key] ? true : undefined}
      aria-describedby={err[key] ? `pi-${key}-err` : undefined}
    >
      <legend className="text-[13px] font-medium">{legend}</legend>
      <span className="text-[13px] text-muted-foreground">{hint}</span>
      <div className="grid gap-3 sm:grid-cols-4">{children}</div>
      {err[key] && (
        <span id={`pi-${key}-err`} className="text-[13px] text-destructive">
          {err[key]}
        </span>
      )}
    </fieldset>
  );
  const p = state.status === 'preview' ? state.preview : null;
  const toggle = (id: string) =>
    setPicked((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id].slice(0, 4)));

  return (
    <form
      action={action}
      // Every field is controlled: React resets a form after its action settles, which would
      // otherwise send a request other than the one previewed and be refused as stale.
      onReset={(e) => e.preventDefault()}
      className="mt-2 grid max-w-xl gap-3"
      aria-label="Process images"
    >
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="taskId" value={taskId} />
      {(['position', 'criterion', 'taskVersion'] as const).map((k) => (
        <input key={k} type="hidden" name={k} value={selection[k]} />
      ))}
      <fieldset className="m-0 grid gap-1 border-0 p-0">
        <legend className="text-[13px] font-medium">Images to process (at most four)</legend>
        {choices.map((c) => (
          <label key={c.id} className="flex items-center gap-2 text-[13px]">
            <input
              type="checkbox"
              name="evidenceIds"
              value={c.id}
              checked={picked.includes(c.id)}
              disabled={!picked.includes(c.id) && picked.length >= 4}
              onChange={() => toggle(c.id)}
            />
            <span className="min-w-0 break-words">{c.label}</span>
          </label>
        ))}
        {err.evidenceIds && <span className="text-[13px] text-destructive">{err.evidenceIds}</span>}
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
      {group(
        'crop',
        'Crop (optional)',
        'Pixels from the top-left corner; applied before resizing.',
        <>
          {num('cropX', 'Left')}
          {num('cropY', 'Top')}
          {num('cropWidth', 'Width')}
          {num('cropHeight', 'Height')}
        </>,
      )}
      {group(
        'resize',
        'Resize (optional)',
        '“Fit inside” keeps the proportions; “Exactly” may stretch.',
        <>
          {num('resizeWidth', 'Width')}
          {num('resizeHeight', 'Height')}
          <label className="grid gap-1 text-[13px] sm:col-span-2">
            <span>Fit</span>
            <select name="fit" value={v.fit} onChange={set('fit')} className={input}>
              <option value="inside">Fit inside</option>
              <option value="exact">Exactly</option>
            </select>
          </label>
        </>,
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-[13px]">
          <span>Output format</span>
          <select name="format" value={v.format} onChange={set('format')} className={input}>
            <option value="png">PNG (lossless)</option>
            <option value="jpeg">JPEG</option>
          </select>
        </label>
        {v.format === 'jpeg' ? (
          <label className="grid gap-1 text-[13px]">
            <span>JPEG quality (50–100)</span>
            <input
              name="quality"
              inputMode="numeric"
              value={v.quality}
              onChange={set('quality')}
              aria-invalid={err.quality ? true : undefined}
              className={input}
            />
            {err.quality && <span className="text-destructive">{err.quality}</span>}
          </label>
        ) : null}
      </div>
      {group(
        'expected',
        'Expected size of each output (optional)',
        'The validator checks every output against it.',
        <>
          {num('expectedWidth', 'Width')}
          {num('expectedHeight', 'Height')}
        </>,
      )}

      {p && state.status === 'preview' && (
        <section aria-label="Before producing" className="border-l-2 border-border-strong pl-4">
          <h4 className="m-0 text-sm font-medium">Before producing</h4>
          <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]">
            {p.items.map((it) => {
              const src = p.inputs[it.input];
              return (
                <li key={it.input} className="min-w-0 break-words">
                  Image {it.input + 1}: {src?.image.format.toUpperCase()} {src?.image.width}×
                  {src?.image.height} becomes {it.output.format.toUpperCase()} {it.output.width}×
                  {it.output.height}
                  {it.losses.length
                    ? `; ${it.losses.map((l) => IMAGE_LOSS[l] ?? l).join('; ')}`
                    : '; nothing is lost'}
                  . <code className="break-all text-muted-foreground">{src?.source.sha256}</code>
                </li>
              );
            })}
            <li>Steps: {p.steps.join(', then ')}.</li>
            <li>
              By {p.employee.name}. {p.destination.detail} Within {p.limits.timeoutSeconds} s.
            </li>
            <li>Maximum charge: 0. {p.charge.detail}</li>
          </ul>
          <p className="m-0 mt-2 text-[13px]">An independent validator then checks each image:</p>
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
          label={p ? 'Preview again' : 'Preview images'}
          busy="Previewing…"
        />
        {p && <Submit name="step" value="confirm" label="Produce images" busy="Producing…" />}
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

/** Lease the next attempt of an image job whose worker was lost or that never started. */
export function RetryImageProduction({
  tenantId,
  taskId,
  jobId,
}: {
  tenantId: string;
  taskId: string;
  jobId: string;
}) {
  const router = useRouter();
  const [state, action] = useActionState<ImageProductionState, FormData>(
    retryImageProductionAction,
    { status: 'idle' },
  );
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

/** A reviewer records what an independent image viewer showed for one delivered image. */
export function ImageReaderReceiptForm({
  tenantId,
  taskId,
  jobId,
  outputId,
  outputSha256,
}: {
  tenantId: string;
  taskId: string;
  jobId: string;
  outputId: string;
  outputSha256: string;
}) {
  const router = useRouter();
  const [state, action] = useActionState<ImageReceiptState, FormData>(imageReceiptAction, {
    status: 'idle',
  });
  const [v, setV] = useState({
    readerName: '',
    readerVersion: '',
    observedFormat: 'png',
    observedWidth: '',
    observedHeight: '',
    losses: '',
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
  return (
    <details className="mt-1 text-[13px]">
      <summary>Record what an image viewer showed</summary>
      <form
        action={action}
        onReset={(e) => e.preventDefault()}
        className="mt-2 grid max-w-xl gap-2"
        aria-label="Image reader receipt"
      >
        {Object.entries({ tenantId, taskId, jobId, outputId, outputSha256 }).map(([k, val]) => (
          <input key={k} type="hidden" name={k} value={val} />
        ))}
        <div className="grid gap-2 sm:grid-cols-2">
          {field('readerName', 'Viewer')}
          {field('readerVersion', 'Version')}
        </div>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="grid gap-1 text-[13px]">
            <span>Format shown</span>
            <select
              name="observedFormat"
              value={v.observedFormat}
              onChange={set('observedFormat')}
              className={input}
            >
              <option value="png">PNG</option>
              <option value="jpeg">JPEG</option>
            </select>
          </label>
          {field('observedWidth', 'Width shown')}
          {field('observedHeight', 'Height shown')}
        </div>
        <label className="grid gap-1 text-[13px]">
          <span>Anything lost, one per line (optional)</span>
          <textarea name="losses" rows={2} value={v.losses} onChange={set('losses')} />
        </label>
        <div>
          <Submit label="Record receipt" busy="Recording…" />
        </div>
        <p role="status" className="m-0 text-muted-foreground">
          {state.status === 'error'
            ? state.message
            : state.status === 'done'
              ? state.outcome === 'passed'
                ? 'Recorded: the viewer showed the delivered image.'
                : `Recorded as failed: ${state.mismatches.join('; ')}.`
              : ''}
        </p>
      </form>
    </details>
  );
}
