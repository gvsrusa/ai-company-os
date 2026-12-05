'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { useFormStatus } from 'react-dom';
import type { FileStartAttempt, RunFileStart, RunPreview } from '@aicos/contracts';
import type { z } from 'zod';
import type { FormState } from '@/server/forms';
import { Button } from '@/components/ui/button';
import { FormError, useFocusInvalid } from '@/components/fields';
import { useCloseOverlay } from '@/components/overlay';
import { usd } from '@/components/chrome';
import { ago } from '@/components/time';
import { previewRunAction, startRunAction } from '@/app/runtime-actions';
import { loadAttemptSourceAction, loadAttemptsAction } from '@/app/attempt-actions';
import { RepositoryFixLink } from '@/components/repository-blocker';

type Preview = z.infer<typeof RunPreview>;
type FileSource = z.infer<typeof RunFileStart>['source'];
/** ADR-0161: the attempt whose final files the run starts from, as shown to the person. */
export interface StartFrom {
  runId: string;
  href: string;
  source: FileSource;
}
type Attempt = z.infer<typeof FileStartAttempt>;
/**
 * ADR-0166: the attempt the run starts from. `checking`: the selected attempt is being resolved
 * again from its records (the start is disabled meanwhile, so nothing else is submitted);
 * `refused`: it cannot be used now (the reason is shown; nothing else is substituted).
 */
export type Choice =
  | { state: 'none' }
  | { state: 'checking'; runId: string }
  | { state: 'chosen'; from: StartFrom }
  | { state: 'refused'; runId: string; message: string };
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
  attempts = false,
}: {
  tenantId: string;
  taskId: string;
  agents: { id: string; label: string }[];
  idempotencyKey: string;
  /** ADR-0114: the repository the task was checked with (null: none); the start refuses another. */
  expectedRepositoryId?: string | null;
  /** ADR-0161: start from this attempt's files (pinned: its terminal event and manifest). */
  startFrom?: StartFrom;
  /** ADR-0166: offer "Choose an earlier attempt" (the task has ended runs). */
  attempts?: boolean;
}) {
  const close = useCloseOverlay();
  const [choice, setChoice] = useState<Choice>(
    startFrom ? { state: 'chosen', from: startFrom } : { state: 'none' },
  );
  const chosen = choice.state === 'chosen' ? choice.from : undefined;
  const fromRunId = chosen?.runId;
  const [state, formAction] = useActionState(
    startRunAction.bind(null, tenantId, taskId),
    {} as FormState,
  );
  const focusRef = useFocusInvalid(state);
  const [agentId, setAgentId] = useState(state.values?.agentId ?? agents[0]?.id ?? '');
  // The check belongs to the employee it was made for: while a newer one runs, it is loading.
  // ADR-0166: and to the attempt it was made for (`from`).
  const [result, setResult] = useState<{
    agentId: string;
    from: string | undefined;
    at: number;
    check: Check;
  } | null>(null);
  // ADR-0165: "Check again" after fixing a repository elsewhere, with the same employee.
  const [checkedAt, setCheckedAt] = useState(0);
  const check: Check =
    result && result.agentId === agentId && result.from === fromRunId && result.at === checkedAt
      ? result.check
      : { state: 'loading' };
  useEffect(() => {
    if (!agentId) return;
    let live = true;
    const done = (c: Check) =>
      live && setResult({ agentId, from: fromRunId, at: checkedAt, check: c });
    previewRunAction(tenantId, taskId, agentId, fromRunId).then(
      (r) =>
        done(r.ok ? { state: 'done', preview: r.preview } : { state: 'failed', error: r.error }),
      () => done({ state: 'failed', error: 'The check could not be made.' }),
    );
    return () => {
      live = false;
    };
  }, [tenantId, taskId, agentId, fromRunId, checkedAt]);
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
      {chosen?.source.terminal && chosen.source.manifestDigest && (
        <>
          <input type="hidden" name="startFromRunId" value={chosen.runId} />
          <input type="hidden" name="startFromSeq" value={chosen.source.terminal.seq} />
          <input type="hidden" name="startFromDigest" value={chosen.source.manifestDigest} />
          <SourceSummary from={chosen} />
        </>
      )}
      {attempts && (
        <AttemptChooser tenantId={tenantId} taskId={taskId} choice={choice} onChoice={setChoice} />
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
                <p className="m-0 font-medium">This run cannot start:</p>
                <ul className="m-0 mt-1 pl-5">
                  {blocking.map((r) => (
                    <li key={r.code}>
                      {r.message}
                      <RepositoryFixLink base={`/t/${tenantId}`} reason={r} />
                    </li>
                  ))}
                </ul>
                {blocking.some((r) => r.repository) && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={() => setCheckedAt((n) => n + 1)}
                  >
                    Check again
                  </Button>
                )}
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
      {check.state === 'done' &&
        expectedRepositoryId &&
        check.preview.effectiveTools.includes('workspace_write') && (
          <div className="field check">
            <label>
              <input
                type="checkbox"
                name="publishOnlyIfGreen"
                value="true"
                defaultChecked={state.values?.publishOnlyIfGreen === 'true'}
                aria-describedby="run-publishOnlyIfGreen-help"
              />{' '}
              Publish only if final tests pass
            </label>
            <span className="help" id="run-publishOnlyIfGreen-help">
              If the final tests of the run’s last files fail, time out, find no tests or cannot be
              read, nothing is pushed: no branch and no pull request. The run ends with the report,
              and a new run can start from its files. The choice is fixed once the run starts.
            </span>
          </div>
        )}
      {check.state === 'done' &&
        expectedRepositoryId &&
        check.preview.effectiveTools.includes('workspace_write') && (
          <div className="field check">
            <label>
              <input
                type="checkbox"
                name="repositoryChangeRequired"
                value="true"
                defaultChecked={state.values?.repositoryChangeRequired === 'true'}
                aria-describedby="run-repositoryChangeRequired-help"
              />{' '}
              Repository change required
            </label>
            <span className="help" id="run-repositoryChangeRequired-help">
              For implementation work. If the agent finishes without changing any file (or only
              reverts its own edits), it gets one correction within the same limits. If it finishes
              empty again, the run fails with its explanation instead of going to review. Leave it
              off for investigations that answer in text. The choice is fixed once the run starts.
            </span>
          </div>
        )}
      <Actions
        close={close}
        disabled={
          check.state === 'loading' ||
          blocking.length > 0 ||
          !agentId ||
          choice.state === 'checking' ||
          choice.state === 'refused'
        }
        label={choice.state === 'none' ? 'Start run' : 'Start from these files'}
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
export function SourceSummary({ from }: { from: StartFrom }) {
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

const shortSha = (v: string | null) => (v ? v.slice(0, 12) : null);

/**
 * ADR-0166: "Choose an earlier attempt": the task's attempts, newest first, a page at a time,
 * each with its base commit, final changed-file count and last recorded test, or the reason it
 * cannot be used. Picking one resolves it again from its records; only that answer is ever
 * submitted, and a refusal is shown instead of falling back to any other attempt.
 */
export function AttemptChooser({
  tenantId,
  taskId,
  choice,
  onChoice,
  heading = 'Start from an attempt’s files',
  clean = 'The run starts clean from the default branch.',
}: {
  tenantId: string;
  taskId: string;
  choice: Choice;
  onChoice: (c: Choice) => void;
  /** ADR-0170: the authorization form names its own choice. */
  heading?: string;
  clean?: string;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Attempt[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef(false);
  // The attempt asked for last: an answer for an attempt picked earlier is dropped.
  const wanted = useRef<string | null>(null);
  const selectedId =
    choice.state === 'chosen' ? choice.from.runId : choice.state === 'none' ? null : choice.runId;

  const load = (cursor?: string) => {
    setLoading(true);
    setError(null);
    loadAttemptsAction(tenantId, taskId, cursor)
      .then((r) => {
        if (!r.ok) return setError(r.error);
        setItems((prev) => {
          if (!cursor) return r.page.items;
          const seen = new Set(prev.map((a) => a.runId));
          return [...prev, ...r.page.items.filter((a) => !seen.has(a.runId))];
        });
        setNext(r.page.next);
      })
      .catch(() => setError('The earlier attempts could not be loaded.'))
      .finally(() => setLoading(false));
  };
  const toggle = () => {
    setOpen((o) => !o);
    if (!loaded.current) {
      loaded.current = true;
      load();
    }
  };
  const pick = (a: Attempt) => {
    wanted.current = a.runId;
    onChoice({ state: 'checking', runId: a.runId });
    loadAttemptSourceAction(tenantId, taskId, a.runId)
      .catch(() => ({ ok: false as const, error: 'This attempt could not be checked.' }))
      .then((r) => {
        if (wanted.current !== a.runId) return;
        if (!r.ok) return onChoice({ state: 'refused', runId: a.runId, message: r.error });
        const s = r.source;
        if (!s.eligible || !s.terminal || !s.manifestDigest)
          return onChoice({
            state: 'refused',
            runId: a.runId,
            message: s.refusal?.message ?? 'This attempt cannot be started from.',
          });
        onChoice({
          state: 'chosen',
          from: { runId: a.runId, href: `/t/${tenantId}/run/${a.runId}`, source: s },
        });
      });
  };
  const clear = () => {
    wanted.current = null;
    onChoice({ state: 'none' });
  };

  return (
    <section aria-labelledby="attempts-h" className="grid gap-2 border-y py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="attempts-h" className="m-0 text-sm font-medium">
          {heading}
        </h3>
        <div className="flex flex-wrap gap-2">
          {choice.state !== 'none' && (
            <Button type="button" size="sm" variant="ghost" onClick={clear}>
              Start clean instead
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-expanded={open}
            aria-controls="attempts-list"
            onClick={toggle}
          >
            {open ? 'Hide attempts' : 'Choose an earlier attempt'}
          </Button>
        </div>
      </div>
      <div aria-live="polite" className="grid gap-1">
        {choice.state === 'none' && !open && <p className="m-0 text-muted-foreground">{clean}</p>}
        {choice.state === 'checking' && (
          <p className="m-0 text-muted-foreground">Checking that attempt’s recorded files…</p>
        )}
        {choice.state === 'refused' && (
          <p className="notice error m-0">
            Run <code>{choice.runId.slice(0, 8)}</code> cannot be started from: {choice.message}
          </p>
        )}
      </div>
      {open && (
        <div id="attempts-list" className="grid gap-2">
          {error && (
            <p className="m-0 text-muted-foreground">
              {error}{' '}
              <Button type="button" size="sm" variant="outline" onClick={() => load()}>
                Try again
              </Button>
            </p>
          )}
          {items.length === 0 && loading && (
            <p className="m-0 text-muted-foreground">Loading this task’s attempts…</p>
          )}
          {items.length === 0 && !loading && !error && (
            <p className="m-0 text-muted-foreground">This task has no attempts yet.</p>
          )}
          {items.length > 0 && (
            <fieldset className="m-0 grid border-0 p-0">
              <legend className="sr-only">Attempt to start from, newest first</legend>
              {items.map((a) => (
                <AttemptOption
                  key={a.runId}
                  a={a}
                  tenantId={tenantId}
                  checked={selectedId === a.runId}
                  onPick={() => pick(a)}
                />
              ))}
            </fieldset>
          )}
          {next && (
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loading}
                onClick={() => load(next)}
              >
                {loading ? 'Loading…' : 'Show older attempts'}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function AttemptOption({
  a,
  tenantId,
  checked,
  onPick,
}: {
  a: Attempt;
  tenantId: string;
  checked: boolean;
  onPick: () => void;
}) {
  const id = `attempt-${a.runId}`;
  const t = a.lastTest;
  return (
    <div className="flex items-start gap-2 border-t py-2 first-of-type:border-t-0">
      <input
        type="radio"
        id={id}
        name="attemptChoice"
        value={a.runId}
        className="mt-1"
        checked={checked}
        disabled={!a.eligible}
        onChange={onPick}
        aria-describedby={`${id}-detail`}
      />
      <div className="grid min-w-0 gap-0.5">
        <label htmlFor={id}>
          Run <code>{a.runId.slice(0, 8)}</code> by {a.agentName}
          {a.latest ? ' (latest)' : ''}{' '}
          <span className="text-muted-foreground tabular-nums">
            {', '}
            {TERMINAL_TEXT[a.terminalType ?? ''] ?? (a.endedAt ? 'ended' : 'started')}{' '}
            {ago(a.endedAt ?? a.createdAt)}
          </span>
        </label>
        <span id={`${id}-detail`} className="text-[13px] [overflow-wrap:anywhere]">
          {a.eligible ? (
            <span className="text-muted-foreground">
              Base <code>{shortSha(a.baseSha)}</code>, {a.fileCount}{' '}
              {a.fileCount === 1 ? 'file' : 'files'}, {kb(a.totalBytes)}, Last test:{' '}
              {t ? (t.outcome ? outcomeText(t.outcome) : 'no result') : 'none recorded'}
            </span>
          ) : (
            <>
              <span className="font-medium">Cannot be used:</span>{' '}
              {a.refusal?.message ?? 'This attempt cannot be started from.'}
              {a.baseSha && (
                <span className="text-muted-foreground">
                  {' '}
                  Base <code>{shortSha(a.baseSha)}</code>.
                </span>
              )}
            </>
          )}{' '}
          <a href={`/t/${tenantId}/run/${a.runId}`}>Open the run</a>
        </span>
      </div>
    </div>
  );
}
