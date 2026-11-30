'use client';

import { useCallback, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Mono } from '@/components/bits';
import { launchRowPreview, type LaunchRowPreview } from './launch-preview-actions';
import { PreviewGate, sameKey, type PreviewKey as Key } from './launch-preview-gate';

export interface LaunchRow {
  taskId: string;
  title: string;
  version: number;
  /** The repository attached now, or null. */
  repositoryId: string | null;
  waits: boolean;
  /** The server's preview for the default employee and the attached repository. */
  initial: LaunchRowPreview | null;
}
type Option = { value: string; label: string };
type Preview =
  | { state: 'loading'; key: Key }
  | { state: 'error'; key: Key; message: string }
  | { state: 'ready'; key: Key; data: LaunchRowPreview };

/** The repository a selection would launch with: the chosen one, else the attached one. */
const effectiveRepo = (row: LaunchRow, choice: string) => choice || row.repositoryId;

/**
 * ADR-0139: the launch sheet's task rows. Each row previews the employee and repository chosen
 * in it, and only that row is read again when either changes: its execution environment, why a
 * launch would be refused, and the tested revision it may start from now. A prior pin is cleared
 * at once while the new preview loads, and a response is kept only while it still matches the
 * row's task version, employee and repository, so a slow answer never restores a stale choice.
 * Submitting sends only the check id; the API resolves and re-checks it inside the item.
 */
export function LaunchRows({
  tenantId,
  draftId,
  rows,
  agents,
  repositories,
  defaultAgentId,
  expiry,
}: {
  tenantId: string;
  draftId: string;
  rows: LaunchRow[];
  agents: Option[];
  repositories: Option[];
  defaultAgentId: string;
  /** Some task waits for others: ask when their authorizations expire. */
  expiry: boolean;
}) {
  const id = useId();
  return (
    <>
      {rows.map((row) => (
        <LaunchRowFields
          key={row.taskId}
          tenantId={tenantId}
          draftId={draftId}
          row={row}
          agents={agents}
          repositories={repositories}
          defaultAgentId={defaultAgentId}
        />
      ))}
      {expiry && (
        <div className="field">
          <label htmlFor={`${id}-expires`}>Authorizations for waiting tasks expire after</label>
          <select id={`${id}-expires`} name="expiresInDays" defaultValue="7">
            <option value="1">1 day</option>
            <option value="3">3 days</option>
            <option value="7">7 days (the longest)</option>
          </select>
        </div>
      )}
    </>
  );
}

function LaunchRowFields({
  tenantId,
  draftId,
  row,
  agents,
  repositories,
  defaultAgentId,
}: {
  tenantId: string;
  draftId: string;
  row: LaunchRow;
  agents: Option[];
  repositories: Option[];
  defaultAgentId: string;
}) {
  const id = useId();
  const [include, setInclude] = useState(true);
  const [agentId, setAgentId] = useState(defaultAgentId);
  const [repo, setRepo] = useState('');
  const [testRepair, setTestRepair] = useState(false);
  const [onlyIfGreen, setOnlyIfGreen] = useState(false);
  const [changeRequired, setChangeRequired] = useState(false);
  const [pin, setPin] = useState(false);
  const initialKey: Key = {
    version: row.version,
    agentId: defaultAgentId,
    repositoryId: row.repositoryId,
  };
  const [preview, setPreview] = useState<Preview>(
    row.initial
      ? { state: 'ready', key: initialKey, data: row.initial }
      : {
          state: 'error',
          key: initialKey,
          message: 'This selection could not be checked right now.',
        },
  );
  // Only the row's latest request may be shown; an earlier one's answer is dropped.
  const gate = useRef(new PreviewGate());

  const load = useCallback(
    (key: Key) => {
      const ticket = gate.current.begin(key);
      // The pin belonged to the previous selection: cleared now, not when the answer arrives.
      setPin(false);
      setPreview({ state: 'loading', key });
      launchRowPreview(tenantId, draftId, row.taskId, key.agentId, key.repositoryId).then(
        (r) => {
          if (!gate.current.current(ticket)) return;
          if (!r.ok) return setPreview({ state: 'error', key, message: r.message });
          // The answer must describe what was asked: this task version and this employee.
          if (!PreviewGate.matches(ticket, r.preview))
            return setPreview({
              state: 'error',
              key,
              message: 'The task changed since this sheet opened. Reload the page and review it.',
            });
          setPreview({ state: 'ready', key, data: r.preview });
        },
        () => {
          if (gate.current.current(ticket))
            setPreview({
              state: 'error',
              key,
              message: 'This selection could not be checked right now.',
            });
        },
      );
    },
    [tenantId, draftId, row.taskId],
  );

  const current: Key = { version: row.version, agentId, repositoryId: effectiveRepo(row, repo) };
  const shown = sameKey(preview.key, current) ? preview : null;
  const ready = shown?.state === 'ready' ? shown.data : null;
  const tested = ready && !ready.blocking ? ready.tested : null;
  const where = ready
    ? ready.execution === 'pool'
      ? `the private worker pool${ready.workerPoolName ? ` ${ready.workerPoolName}` : ''}`
      : 'the platform worker'
    : null;
  const agentName = agents.find((a) => a.value === agentId)?.label ?? 'this employee';

  return (
    <fieldset className="grid gap-2 border-t pt-3 first-of-type:border-t-0 first-of-type:pt-0">
      <legend className="sr-only">{row.title}</legend>
      <input type="hidden" name={`version:${row.taskId}`} value={String(row.version)} />
      <div className="field check">
        <label>
          <input
            type="checkbox"
            name={`include:${row.taskId}`}
            value="true"
            checked={include}
            onChange={(e) => setInclude(e.target.checked)}
          />{' '}
          Launch “{row.title}”
        </label>
      </div>
      <div className="field">
        <label htmlFor={`${id}-agent`}>Employee for “{row.title}”</label>
        <select
          id={`${id}-agent`}
          name={`agent:${row.taskId}`}
          value={agentId}
          onChange={(e) => {
            setAgentId(e.target.value);
            load({
              version: row.version,
              agentId: e.target.value,
              repositoryId: effectiveRepo(row, repo),
            });
          }}
        >
          {agents.map((a) => (
            <option key={a.value} value={a.value}>
              {a.label}
            </option>
          ))}
        </select>
      </div>
      {repositories.length > 0 && (
        <div className="field">
          <label htmlFor={`${id}-repo`}>Repository for “{row.title}”</label>
          <select
            id={`${id}-repo`}
            name={`repo:${row.taskId}`}
            value={repo}
            onChange={(e) => {
              setRepo(e.target.value);
              load({
                version: row.version,
                agentId,
                repositoryId: effectiveRepo(row, e.target.value),
              });
            }}
          >
            <option value="">
              {row.repositoryId ? 'Keep the attached one' : 'None (no code changes)'}
            </option>
            {repositories
              .filter((r) => r.value !== row.repositoryId)
              .map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
          </select>
        </div>
      )}
      {/* ADR-0128: a coding task may repair one failing final test, now or when it starts. */}
      {(row.repositoryId || repositories.length > 0) && (
        <div className="field check">
          <label>
            <input
              type="checkbox"
              name={`testRepair:${row.taskId}`}
              value="true"
              checked={testRepair}
              onChange={(e) => setTestRepair(e.target.checked)}
              aria-describedby={`${id}-repair-help`}
            />{' '}
            Let the agent fix a failing final test once for “{row.title}”
          </label>
          <span className="help" id={`${id}-repair-help`}>
            {row.waits
              ? 'Applies to the run that starts when its dependencies clear. Needs a repository and an employee with workspace tools.'
              : 'Needs a repository and an employee with workspace tools.'}
          </span>
        </div>
      )}
      {/* ADR-0174: publish only if the final tests pass, now or when it starts. */}
      {(row.repositoryId || repositories.length > 0) && (
        <div className="field check">
          <label>
            <input
              type="checkbox"
              name={`publishOnlyIfGreen:${row.taskId}`}
              value="true"
              checked={onlyIfGreen}
              onChange={(e) => setOnlyIfGreen(e.target.checked)}
              aria-describedby={`${id}-gate-help`}
            />{' '}
            Publish “{row.title}” only if the final tests pass
          </label>
          <span className="help" id={`${id}-gate-help`}>
            {row.waits
              ? 'Applies to the run that starts when its dependencies clear: if the final tests fail, nothing is written to the repository. Needs a repository, an employee with workspace tools and, on a private pool, a worker that supports it, now and when it starts.'
              : 'If the final tests fail, nothing is written to the repository. Needs a repository and an employee with workspace tools; on a private pool, a worker that supports it.'}
          </span>
        </div>
      )}
      {/* ADR-0185: "Repository change required" (ADR-0179), now or when it starts. */}
      {(row.repositoryId || repositories.length > 0) && (
        <div className="field check">
          <label>
            <input
              type="checkbox"
              name={`repositoryChangeRequired:${row.taskId}`}
              value="true"
              checked={changeRequired}
              onChange={(e) => setChangeRequired(e.target.checked)}
              aria-describedby={`${id}-change-help`}
            />{' '}
            Require a repository change for “{row.title}”
          </label>
          <span className="help" id={`${id}-change-help`}>
            {row.waits
              ? 'Applies to the run that starts when its dependencies clear: a run that finishes without changing any file gets one correction, then fails instead of going to review. Needs a repository and an employee that may write workspace files; leave it off for work that answers in text.'
              : 'A run that finishes without changing any file gets one correction, then fails instead of going to review. Needs a repository and an employee that may write workspace files; leave it off for work that answers in text.'}
          </span>
        </div>
      )}
      <div className="grid gap-1 text-[13px] leading-5" aria-live="polite">
        {!shown || shown.state === 'loading' ? (
          <p className="m-0 text-muted-foreground" role="status">
            Checking {agentName} with this repository…
          </p>
        ) : shown.state === 'error' ? (
          <div className="flex flex-wrap items-center gap-2" role="alert">
            <span className="text-warning">{shown.message}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => load(current)}>
              Check again
            </Button>
          </div>
        ) : (
          <>
            <p className="m-0 text-muted-foreground">
              Runs on {where}
              {shown.data.repositoryName ? (
                <>
                  {' '}
                  with <Mono>{shown.data.repositoryName}</Mono>
                </>
              ) : (
                ', without a repository'
              )}
              {shown.data.waits ? '; starts once the work it waits for is accepted.' : '.'}
            </p>
            {shown.data.blocking && (
              <p className="m-0 text-warning">{shown.data.blocking.message}</p>
            )}
            {!tested && !shown.data.blocking && shown.data.testedNote && (
              <p className="m-0 text-muted-foreground">
                No tested revision: {shown.data.testedNote}
              </p>
            )}
          </>
        )}
      </div>
      {tested && ready && (
        <div className="field check">
          <label>
            <input
              type="checkbox"
              name={`baseline:${row.taskId}`}
              value={tested.checkId}
              checked={pin}
              onChange={(e) => setPin(e.target.checked)}
              aria-describedby={`${id}-baseline-help`}
            />{' '}
            Start “{row.title}” from this tested revision
          </label>
          <span className="help" id={`${id}-baseline-help`}>
            {tested.repositoryName}, {tested.defaultBranch} at{' '}
            <Mono>{tested.commitSha.slice(0, 12)}</Mono>; runner {tested.runner} (
            {tested.profileVersion === 0
              ? 'platform default profile'
              : `profile version ${tested.profileVersion}`}
            ); on {where}. Checked for {agentName}: a branch that moved since, or a change of
            employee or repository, refuses this task alone and nothing changes for it.
          </span>
        </div>
      )}
    </fieldset>
  );
}
