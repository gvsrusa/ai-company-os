'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import type { RunFileStart, RunPreview } from '@aicos/contracts';
import type { z } from 'zod';
import type { FormState } from '@/server/forms';
import { Button } from '@/components/ui/button';
import { FormError, useFocusInvalid } from '@/components/fields';
import { useCloseOverlay } from '@/components/overlay';
import { usd } from '@/components/chrome';
import { ago } from '@/components/time';
import { previewRunAction, startRunAction } from '@/app/runtime-actions';

type Preview = z.infer<typeof RunPreview>;
type FileSource = z.infer<typeof RunFileStart>['source'];
/** ADR-0161: the attempt whose final files the run starts from, as shown to the person. */
export interface StartFrom {
  runId: string;
  href: string;
  source: FileSource;
}
type Check =
  { state: 'loading' } | { state: 'done'; preview: Preview } | { state: 'failed'; error: string };

const minutes = (s: number) =>
  s % 60 === 0 ? `${s / 60} ${s === 60 ? 'minute' : 'minutes'}` : `${s} seconds`;

/**
 * Start a run (RUN-013): choosing the employee shows what the run would get (models in order,
 * tools, where it runs, limits) from the same checks the start makes. A blocking reason, in plain
 * words, disables the start; the start itself re-checks everything.
 */
export function StartRunForm({
  tenantId,
  taskId,
  agents,
  idempotencyKey,
  expectedRepositoryId,
  startFrom,
}: {
  tenantId: string;
  taskId: string;
  agents: { id: string; label: string }[];
  idempotencyKey: string;
  /** ADR-0114: the repository the task was checked with (null: none); the start refuses another. */
  expectedRepositoryId?: string | null;
  /** ADR-0161: start from this attempt's files (pinned: its terminal event and manifest). */
  startFrom?: StartFrom;
}) {
  const close = useCloseOverlay();
  const fromRunId = startFrom?.runId;
  const [state, formAction] = useActionState(
    startRunAction.bind(null, tenantId, taskId),
    {} as FormState,
  );
  const focusRef = useFocusInvalid(state);
  const [agentId, setAgentId] = useState(state.values?.agentId ?? agents[0]?.id ?? '');
  // The check belongs to the employee it was made for: while a newer one runs, it is loading.
  const [result, setResult] = useState<{ agentId: string; check: Check } | null>(null);
  const check: Check = result && result.agentId === agentId ? result.check : { state: 'loading' };
  useEffect(() => {
    if (!agentId) return;
    let live = true;
    const done = (c: Check) => live && setResult({ agentId, check: c });
    previewRunAction(tenantId, taskId, agentId, fromRunId).then(
      (r) =>
        done(r.ok ? { state: 'done', preview: r.preview } : { state: 'failed', error: r.error }),
      () => done({ state: 'failed', error: 'The check could not be made.' }),
    );
    return () => {
      live = false;
    };
  }, [tenantId, taskId, agentId, fromRunId]);
  const blocking = check.state === 'done' ? check.preview.reasons.filter((r) => r.blocking) : [];
  const notes = check.state === 'done' ? check.preview.reasons.filter((r) => !r.blocking) : [];
  const err = state.fieldErrors?.agentId;
  return (
    <form ref={focusRef} action={formAction} className="stack" noValidate>
      <FormError message={state.error} />
      <input type="hidden" name="idempotencyKey" value={state.nextKey ?? idempotencyKey} />
      {expectedRepositoryId !== undefined && (
        <input type="hidden" name="expectedRepositoryId" value={expectedRepositoryId ?? ''} />
      )}
      {startFrom?.source.terminal && startFrom.source.manifestDigest && (
        <>
          <input type="hidden" name="startFromRunId" value={startFrom.runId} />
          <input type="hidden" name="startFromSeq" value={startFrom.source.terminal.seq} />
          <input type="hidden" name="startFromDigest" value={startFrom.source.manifestDigest} />
          <SourceSummary from={startFrom} />
        </>
      )}
      <div className="field">
        <label htmlFor="run-agentId">AI employee</label>
        <select
          id="run-agentId"
          name="agentId"
          value={agentId}
          onChange={(e) => setAgentId(e.currentTarget.value)}
          aria-invalid={err ? true : undefined}
          aria-describedby={['run-readiness', err ? 'run-agentId-error' : ''].join(' ').trim()}
        >
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
        {err && (
          <span className="error" id="run-agentId-error">
            {err}
          </span>
        )}
      </div>
      <div id="run-readiness" role="status" aria-live="polite" className="grid gap-3">
        {check.state === 'loading' && (
          <p className="m-0 text-muted-foreground">Checking what this run would get…</p>
        )}
        {check.state === 'failed' && (
          <p className="m-0 text-muted-foreground">
            {check.error} You can still start the run; the start checks everything again.
          </p>
        )}
        {check.state === 'done' && (
          <>
            {blocking.length > 0 && (
              <div className="notice error m-0">
                <p className="m-0 font-semibold">This run cannot start:</p>
                <ul className="m-0 mt-1 pl-5">
                  {blocking.map((r) => (
                    <li key={r.code}>{r.message}</li>
                  ))}
                </ul>
              </div>
            )}
            <Summary preview={check.preview} />
            {notes.length > 0 && (
              <ul className="m-0 pl-5 text-muted-foreground">
                {notes.map((r) => (
                  <li key={r.code}>{r.message}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
      {check.state === 'done' &&
        expectedRepositoryId &&
        check.preview.effectiveTools.includes('workspace_write') && (
          <div className="field check">
            <label>
              <input
                type="checkbox"
                name="testRepair"
                value="true"
                defaultChecked={state.values?.testRepair === 'true'}
                aria-describedby="run-testRepair-help"
              />{' '}
              Let the agent fix a failing final test once
            </label>
            <span className="help" id="run-testRepair-help">
              If the tests before publishing fail with a readable assertion failure, the report goes
              back to this run for one repair attempt within the same limits. The pull request then
              follows the final result. The choice is fixed once the run starts.
            </span>
          </div>
        )}
      <Actions
        close={close}
        disabled={check.state === 'loading' || blocking.length > 0 || !agentId}
        label={startFrom ? 'Start from these files' : 'Start run'}
      />
    </form>
  );
}

function Summary({ preview: p }: { preview: Preview }) {
  const l = p.limits;
  return (
    <dl className="kv">
      <dt>Models, in order</dt>
      <dd>
        {p.modelRoutes.length ? (
          <ol className="m-0 list-none p-0">
            {p.modelRoutes.map((r, i) => (
              <li key={r}>
                <code>{r}</code>
                {i > 0 ? ' (fallback)' : ''}
              </li>
            ))}
          </ol>
        ) : (
          <span className="text-muted-foreground">None allowed</span>
        )}
        {p.routing === 'observed' && (
          <span className="block text-muted-foreground">Ranked by measured results</span>
        )}
      </dd>
      <dt>Tools</dt>
      <dd>
        {p.effectiveTools.length ? (
          p.effectiveTools.map((t, i) => (
            <span key={t}>
              {i > 0 && ', '}
              <code>{t}</code>
            </span>
          ))
        ) : (
          <span className="text-muted-foreground">None: it can only answer</span>
        )}
      </dd>
      <dt>Runs on</dt>
      <dd>
        {p.workerPool ? (
          <>
            {p.workerPool.name}{' '}
            <span className="text-muted-foreground">
              (
              {p.workerPool.status === 'revoked'
                ? 'revoked'
                : p.workerPool.online
                  ? 'online'
                  : 'offline'}
              {p.workerPool.lastSeenAt
                ? `, last seen ${ago(p.workerPool.lastSeenAt)}`
                : ', never connected'}
              )
            </span>
            {/* ADR-0123: the last heartbeat's version, an observation of the worker that sent it. */}
            <span className="block text-muted-foreground">
              {p.workerPool.lastVersion ? (
                <>
                  Last worker reported <code>{p.workerPool.lastVersion}</code>
                  {p.workerPool.versionStatus === 'outdated'
                    ? ' (too old)'
                    : p.workerPool.versionStatus === 'unknown'
                      ? ' (not a recognized release)'
                      : ''}
                </>
              ) : (
                'No worker version reported yet'
              )}
              ; needs <code>{p.workerPool.requiredVersion}</code> or later
            </span>
          </>
        ) : (
          'Platform worker'
        )}
      </dd>
      <dt>Stops at</dt>
      <dd>
        {l.maxSteps} model steps, {l.maxToolCalls} tool calls,{' '}
        {l.maxTotalTokens.toLocaleString('en-US')} tokens, {minutes(l.maxDurationSeconds)}
        {l.maxCostMicros !== null ? `, ${usd(l.maxCostMicros)}` : ''}
      </dd>
    </dl>
  );
}

/** Cancel and Start, pinned to the dialog's end like the other forms' actions. */
function Actions({
  close,
  disabled,
  label,
}: {
  close: (() => void) | null;
  disabled: boolean;
  label: string;
}) {
  const { pending } = useFormStatus();
  const off = disabled || pending;
  return (
    <div className="sticky -bottom-4 z-10 -mx-4 -mb-4 flex flex-wrap justify-end gap-2 border-t bg-popover px-4 py-3">
      {close && (
        <Button type="button" size="lg" variant="outline" onClick={close}>
          Cancel
        </Button>
      )}
      <Button type="submit" size="lg" disabled={off} aria-disabled={off}>
        {pending ? 'Starting…' : label}
      </Button>
    </div>
  );
}

const TERMINAL_TEXT: Record<string, string> = {
  BUDGET_EXHAUSTED: 'stopped at its budget',
  RUN_FAILED: 'failed',
  RUN_CANCELLED: 'was cancelled',
  RUN_COMPLETED: 'finished',
};
const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`);
/** Paths listed before the rest are summarized (all of them are inherited). */
const PATHS_SHOWN = 12;

/**
 * ADR-0161: what the fresh run inherits: the attempt, its recorded base commit, its final
 * changed paths and its last test result. The run starts at that commit with these files.
 */
function SourceSummary({ from }: { from: StartFrom }) {
  const s = from.source;
  const t = s.lastTest;
  const shown = s.files.slice(0, PATHS_SHOWN);
  return (
    <dl className="kv" aria-label="Files this run starts from">
      <dt>From attempt</dt>
      <dd>
        <a href={from.href}>
          Run <code>{from.runId.slice(0, 8)}</code>
        </a>{' '}
        <span className="text-muted-foreground">
          {TERMINAL_TEXT[s.terminal?.type ?? ''] ?? 'ended'} without a pull request
        </span>
      </dd>
      <dt>Base commit</dt>
      <dd>
        <code>{s.baseSha?.slice(0, 12)}</code>
        <span className="block text-muted-foreground">
          The run starts here, not at the branch’s current head.
        </span>
      </dd>
      <dt>Changed files</dt>
      <dd>
        <span className="text-muted-foreground">
          {s.files.length} {s.files.length === 1 ? 'file' : 'files'}, {kb(s.totalBytes)}
        </span>
        <ul className="m-0 list-none p-0">
          {shown.map((f) => (
            <li key={f.path} className="break-all">
              <code>{f.path}</code>
              {f.writes > 1 && <span className="text-muted-foreground"> ({f.writes} writes)</span>}
            </li>
          ))}
        </ul>
        {s.files.length > shown.length && (
          <span className="block text-muted-foreground">
            and {s.files.length - shown.length} more
          </span>
        )}
      </dd>
      <dt>Last test</dt>
      <dd>
        {t ? (
          <>
            {t.outcome ? outcomeText(t.outcome) : 'No result'}
            <span className="block text-muted-foreground">
              {t.source === 'pre_publish' ? 'Final test before publishing' : 'Run by the agent'}
              {t.afterLastWrite ? ', after the last change' : ', before later changes'}. The new run
              tests again.
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">
            None recorded. The new run tests before publishing.
          </span>
        )}
      </dd>
    </dl>
  );
}

const outcomeText = (outcome: string) =>
  ({
    passed: 'Passed',
    failed: 'Tests failing',
    no_tests: 'No tests ran',
    all_skipped: 'All tests skipped',
    unreadable_report: 'Report unreadable',
    missing_dependencies: 'Dependencies missing from the sandbox image',
    timed_out: 'Timed out',
    unsupported_runner: 'Runner not available',
  })[outcome] ?? outcome.replace(/_/g, ' ');
