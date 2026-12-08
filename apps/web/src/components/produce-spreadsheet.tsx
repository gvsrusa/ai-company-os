'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  productionAction,
  retryProductionAction,
  type ProductionState,
} from '@/app/artifact-production-actions';

const LOSS: Record<string, string> = {
  formulas_as_values: 'formulas become their values',
  formatting_dropped: 'number formats and bold headers are dropped',
  data_sheet_dropped: 'only the summary is included, not the cleaned data sheet',
  chart_dropped: 'the chart is dropped',
  formula_like_text_escaped: 'text that looks like a formula is prefixed with an apostrophe',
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

/**
 * Cowork 23a (ADR-0238): ask for an editable workbook from the criterion's evidence. Preview first
 * (inputs, requested workbook, checks); only "Produce workbook" runs anything.
 */
export function ProduceSpreadsheet({
  tenantId,
  taskId,
  selection,
  employees,
  headers,
}: {
  tenantId: string;
  taskId: string;
  selection: { position: string; criterion: string; taskVersion: string; evidenceId: string };
  employees: { id: string; name: string }[];
  /** The evidence's first line, offered as the starting column list when it reads as CSV. */
  headers: string[];
}) {
  const router = useRouter();
  const [state, action] = useActionState<ProductionState, FormData>(productionAction, {
    status: 'idle',
  });
  const [v, setV] = useState({
    agentId: employees[0]?.id ?? '',
    sheetName: 'Data',
    columns: headers.map((h) => `${h}:text`).join('\n'),
    groupBy: headers[0] ?? '',
    measure: headers[1] ?? '',
    decimals: '2',
    chartKind: 'column',
    chartTitle: 'Totals',
    dedupe: true,
    csv: false,
    expectedRows: '',
    expectedTotal: '',
  });
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  const set = (k: keyof typeof v) => (e: { target: { value: string; checked?: boolean } }) =>
    setV((o) => ({ ...o, [k]: typeof o[k] === 'boolean' ? !!e.target.checked : e.target.value }));
  const err = state.status === 'error' ? state.fields : {};
  const field = (k: keyof typeof v, label: string, hint?: string) => (
    <label className="grid gap-1 text-[13px]">
      <span>{label}</span>
      <input
        name={k}
        value={String(v[k])}
        onChange={set(k)}
        aria-invalid={err[k] ? true : undefined}
        aria-describedby={err[k] ? `ps-${k}-err` : undefined}
        className={input}
      />
      {hint && <span className="text-muted-foreground">{hint}</span>}
      {err[k] && (
        <span id={`ps-${k}-err`} className="text-destructive">
          {err[k]}
        </span>
      )}
    </label>
  );
  const p = state.status === 'preview' ? state.preview : null;

  return (
    <form
      action={action}
      // React resets a form after its action settles; a controlled <select> then falls back to
      // its first option in the DOM ("No chart"), so "Produce workbook" would send a request
      // other than the one previewed and be refused as stale. Every field here is controlled.
      onReset={(e) => e.preventDefault()}
      className="mt-2 grid max-w-xl gap-3"
      aria-label="Produce spreadsheet"
    >
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="taskId" value={taskId} />
      {Object.entries(selection).map(([k, val]) => (
        <input key={k} type="hidden" name={k} value={val} />
      ))}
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
      {field('sheetName', 'Data sheet name')}
      <label className="grid gap-1 text-[13px]">
        <span>Columns to keep, one per line as header:type</span>
        <textarea
          name="columns"
          rows={Math.min(8, Math.max(3, headers.length))}
          value={v.columns}
          onChange={set('columns')}
          aria-invalid={err.columns ? true : undefined}
          className={input}
        />
        <span className="text-muted-foreground">Types: text, number, integer, date.</span>
        {err.columns && <span className="text-destructive">{err.columns}</span>}
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        {field('groupBy', 'Group by (text column)')}
        {field('measure', 'Total of (number column)')}
        {field('decimals', 'Decimals')}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-[13px]">
          <span>Chart</span>
          <select
            name="chartKind"
            value={v.chartKind}
            onChange={set('chartKind')}
            className={input}
          >
            <option value="none">No chart</option>
            <option value="column">Column</option>
            <option value="bar">Bar</option>
            <option value="pie">Pie</option>
          </select>
        </label>
        {field('chartTitle', 'Chart title')}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {field('expectedRows', 'Expected rows (optional)', 'After removing duplicates.')}
        {field('expectedTotal', 'Expected grand total (optional)')}
      </div>
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" name="dedupe" checked={v.dedupe} onChange={set('dedupe')} />
        Remove duplicate rows
      </label>
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" name="csv" checked={v.csv} onChange={set('csv')} />
        Also deliver the summary as CSV (it loses formulas, formatting and the chart)
      </label>

      {p && state.status === 'preview' && (
        <section aria-label="Before producing" className="border-l-2 border-border-strong pl-4">
          <h4 className="m-0 text-sm font-medium">Before producing</h4>
          <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]">
            {p.inputs.map((i) => (
              <li key={i.evidenceId}>
                Input: {i.rows} rows, {i.bytes} bytes,{' '}
                <code className="break-all">{i.source.sha256}</code>
              </li>
            ))}
            <li>
              Produced by {p.employee.name} on the platform with no network access, within{' '}
              {p.limits.timeoutSeconds} s and {p.limits.maxRows} rows.
            </li>
            <li>
              Workbook: sheets {p.spreadsheet.sheetName} and Summary
              {p.workbook.chart
                ? `, ${p.workbook.chart.kind} chart “${p.workbook.chart.title}”`
                : ''}
              .
            </li>
            {p.csv && <li>CSV loses: {p.csv.loss.map((l) => LOSS[l] ?? l).join('; ')}.</li>}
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
          label={p ? 'Preview again' : 'Preview workbook'}
          busy="Previewing…"
        />
        {p && <Submit name="step" value="confirm" label="Produce workbook" busy="Producing…" />}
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

/** Lease the next attempt of a job whose worker was lost or that never started. */
export function RetryProduction({
  tenantId,
  taskId,
  jobId,
}: {
  tenantId: string;
  taskId: string;
  jobId: string;
}) {
  const router = useRouter();
  const [state, action] = useActionState<ProductionState, FormData>(retryProductionAction, {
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
