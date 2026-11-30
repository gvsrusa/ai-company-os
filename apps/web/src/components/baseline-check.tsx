import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { BaselineCheckSelection, type BaselineCheck } from '@aicos/contracts';
import { ago, when } from '@/components/chrome';
import { Mono, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { LiveRefresh } from '@/components/live-refresh';
import {
  recoverRepositorySetupCheckAction,
  startFromTestedBaselineAction,
  testRepositorySetupAction,
} from '@/app/test-profile-actions';
import { BASELINE_START_FIELDS } from '@/app/run-terms';
import { api } from '@/server/api';

type Check = z.infer<typeof BaselineCheck>;
type Report = NonNullable<Check['report']>;

/** What each recorded outcome means for the founder, before any coding run. */
const OUTCOME: Record<Report['outcome'], { status: string; text: string; detail: string }> = {
  passed: {
    status: 'succeeded',
    text: 'Passed',
    detail: 'The suite passed on the unmodified code.',
  },
  failed: {
    status: 'failed',
    text: 'Tests failing',
    detail: 'The suite already fails before any change.',
  },
  no_tests: {
    status: 'blocked',
    text: 'No tests ran',
    detail: 'The runner exited without running a test, so a pull request would stay a draft.',
  },
  all_skipped: {
    status: 'blocked',
    text: 'All tests skipped',
    detail: 'Every test was skipped, TODO or an expected failure; nothing verifies a change.',
  },
  unreadable_report: {
    status: 'failed',
    text: 'Report unreadable',
    detail: 'The runner’s summary was missing, cut off or did not add up.',
  },
  missing_dependencies: {
    status: 'failed',
    text: 'Dependencies missing',
    detail:
      'The sandbox has no network: packages the tests import must be committed to the repository or come with the runner image.',
  },
  timed_out: {
    status: 'failed',
    text: 'Timed out',
    detail: 'The suite did not finish within the profile’s timeout.',
  },
  unsupported_runner: {
    status: 'blocked',
    text: 'Runner not offered',
    detail:
      'The AI employee’s private worker pool does not offer this test runner (PRIVATE_POOL_TEST_RUNNERS), so nothing ran.',
  },
};

const STALE: Record<z.infer<typeof BaselineCheckSelection>['stale'][number], string> = {
  profile_changed: 'the test profile changed since',
  runner_image_changed: 'the runner image changed since',
  head_moved: 'the branch has new commits since',
};

function counts(r: Report): string {
  if (r.tests === null) return 'No complete test summary';
  const parts = (
    [
      [r.passing, 'passed'],
      [r.skipped, 'skipped'],
      [r.todo, 'TODO'],
      [r.expectedFailures, 'expected to fail'],
      [r.failed, 'failed'],
    ] as const
  )
    .filter(([n]) => typeof n === 'number' && n > 0)
    .map(([n, l]) => `${n} ${l}`);
  return `${r.tests} test${r.tests === 1 ? '' : 's'}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}

/**
 * "Test this repository setup" beside the selected task and AI employee (ADR-0118): the
 * repository's test profile on the unmodified head, on that employee's execution environment,
 * before any model call. Shows the latest check of the same repository and environment, marked
 * stale when the profile, image or head changed since. The log is untrusted plain text.
 */
export async function BaselineCheckPanel({
  tenantId,
  projectId,
  taskId,
  agentId,
}: {
  tenantId: string;
  projectId: string;
  taskId: string;
  agentId: string;
}) {
  const r = await api(
    BaselineCheckSelection,
    `/v1/tasks/${encodeURIComponent(taskId)}/baseline-check?agentId=${encodeURIComponent(agentId)}`,
    { tenantId },
  );
  if (!r.ok)
    return (
      <p className="m-0 border-t px-4 py-3 text-muted-foreground">
        {r.status === 409
          ? r.problem.detail
          : 'The repository’s test setup could not be loaded. Reload the page to try again.'}
      </p>
    );
  const s = r.data;
  const c = s.latest;
  const open = c?.status === 'queued' || c?.status === 'running';
  // ADR-0123: open past its deadline by the database's clock: the result will not arrive.
  const lost = open && s.overdue;
  const where =
    s.execution === 'pool'
      ? `the AI employee’s private worker pool${s.workerPoolName ? ` ${s.workerPoolName}` : ''}`
      : 'the platform worker';
  const outcome = c?.report ? OUTCOME[c.report.outcome] : null;
  // ADR-0128: a current passing check can be the first run's starting point (the API re-checks).
  const tested =
    c?.status === 'completed' && c.report?.passed === true && s.current && !s.unavailable
      ? c
      : null;
  return (
    <div className="border-t px-4 py-3" aria-labelledby="baseline-h">
      <LiveRefresh active={open && !lost} intervalMs={3000} />
      <h3 id="baseline-h" className="m-0 text-sm font-semibold">
        Repository tests before the first run
      </h3>
      <p className="m-0 mt-1 text-muted-foreground">
        Runs <Mono>{s.profile.command}</Mono> (
        {s.profile.version === 0 ? 'the platform default' : `profile version ${s.profile.version}`},
        up to <span className="tabular-nums">{s.profile.timeoutSeconds}</span> s) on{' '}
        {s.repositoryName} as it is now, on {where}. No AI model is called and nothing is published.
      </p>

      <div role="status" aria-live="polite" className="mt-2 grid gap-1">
        {!c && <p className="m-0 text-muted-foreground">Not tested on {where} yet.</p>}
        {c && (
          <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1">
            {lost ? (
              <StatusBadge status="expired" text="Deadline passed" />
            ) : open ? (
              <StatusBadge status={c.status} text={c.status === 'queued' ? 'Queued' : 'Running'} />
            ) : c.status === 'failed' ? (
              <StatusBadge status="failed" text="Check failed" />
            ) : outcome ? (
              <StatusBadge status={outcome.status} text={outcome.text} />
            ) : null}
            {c.report && <span className="tabular-nums">{counts(c.report)}</span>}
            <span className="text-muted-foreground">
              {c.defaultBranch} at <Mono>{c.commitSha.slice(0, 12)}</Mono>
              {c.profile.version !== s.profile.version &&
                `, profile version ${c.profile.version}`}{' '}
              <time
                dateTime={c.finishedAt ?? c.createdAt}
                title={when(c.finishedAt ?? c.createdAt)}
              >
                ({ago(c.finishedAt ?? c.createdAt)})
              </time>
            </span>
          </p>
        )}
        {c && lost && (
          <p className="m-0 text-muted-foreground">
            It was {c.status === 'queued' ? 'waiting for a worker' : 'running'} and did not finish
            by its deadline,{' '}
            <time dateTime={c.deadlineAt} title={when(c.deadlineAt)}>
              {ago(c.deadlineAt)}
            </time>
            . The worker running it was probably lost, so no result will arrive.
          </p>
        )}
        {c && !open && c.status === 'failed' && (
          <p className="m-0 text-muted-foreground">{c.failureReason}</p>
        )}
        {outcome && !open && <p className="m-0 text-muted-foreground">{outcome.detail}</p>}
        {c && !open && s.stale.length > 0 && (
          <p className="m-0">
            <strong className="font-semibold">Out of date:</strong>{' '}
            {s.stale.map((x) => STALE[x]).join(', and ')} this check ran.
          </p>
        )}
        {c?.status === 'completed' && s.headSha === null && (
          <p className="m-0">Current branch revision could not be verified.</p>
        )}
        {c?.report && !c.report.passed && !open && (
          <p className="m-0 text-muted-foreground">
            This does not block a coding run; a task meant to fix it can still start.
          </p>
        )}
      </div>

      {c?.log && !open && (
        <details className="mt-2">
          <summary className="cursor-pointer text-muted-foreground">
            Test log{c.logTruncated ? ' (last 16 KB)' : ''}
          </summary>
          <pre className="m-0 mt-1.5 max-h-80 overflow-auto rounded-md border bg-muted/40 p-2 text-xs whitespace-pre-wrap break-all">
            {c.log}
          </pre>
        </details>
      )}

      {tested && s.canRequest && (
        <div className="mt-3 border-t pt-3" aria-labelledby="baseline-start-h">
          <h4 id="baseline-start-h" className="m-0 text-sm font-semibold">
            Start from this tested baseline
          </h4>
          <dl className="kv mt-1.5">
            <dt>Repository</dt>
            <dd>{tested.repositoryName}</dd>
            <dt>Commit</dt>
            <dd>
              {tested.defaultBranch} at <Mono>{tested.commitSha.slice(0, 12)}</Mono>
            </dd>
            <dt>Test profile</dt>
            <dd>
              <Mono>{tested.profile.command}</Mono> (
              {tested.profile.version === 0
                ? 'the platform default'
                : `version ${tested.profile.version}`}
              )
            </dd>
            <dt>Runs on</dt>
            <dd>{where}</dd>
          </dl>
          <p className="m-0 mt-1.5 text-muted-foreground">
            The first run prepares exactly this commit, even if the branch moves after you start.
            The pass describes the unmodified code only; the run’s own tests decide its pull
            request. To work from the branch as it is when the run prepares, use Start run above.
            The choices below are fixed with the tested commit when the run starts.
          </p>
          <div className="mt-2">
            <ActionForm
              id={`baseline-start-${tested.id}`}
              action={startFromTestedBaselineAction.bind(
                null,
                tenantId,
                projectId,
                s.taskId,
                s.agentId,
                tested.id,
                s.repositoryId,
              )}
              idempotencyKey={randomUUID()}
              fields={BASELINE_START_FIELDS}
              submit="Start from this tested baseline"
              pending="Starting…"
              compact
            />
          </div>
        </div>
      )}

      <div className="mt-3">
        {!s.canRequest ? (
          <p className="m-0 text-[13px] text-muted-foreground">
            Owners, admins and members can test the repository setup.
          </p>
        ) : s.unavailable ? (
          <p className="m-0 text-[13px] text-muted-foreground">{s.unavailable}</p>
        ) : lost && c ? (
          <ActionForm
            id={`baseline-recover-${c.id}`}
            action={recoverRepositorySetupCheckAction.bind(
              null,
              tenantId,
              projectId,
              s.taskId,
              s.agentId,
              c.id,
              s.profile.version,
            )}
            fields={[]}
            submit="Mark it failed and test again"
            pending="Queuing…"
            secondary
            compact
          />
        ) : open ? null : (
          <ActionForm
            id={`baseline-${s.repositoryId}`}
            action={testRepositorySetupAction.bind(
              null,
              tenantId,
              projectId,
              s.taskId,
              s.agentId,
              s.profile.version,
            )}
            fields={[]}
            submit={c ? 'Test again' : 'Test this repository setup'}
            pending="Queuing…"
            secondary
            compact
          />
        )}
      </div>
    </div>
  );
}
