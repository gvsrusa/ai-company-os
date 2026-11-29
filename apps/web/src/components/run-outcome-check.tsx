import type { z } from 'zod';
import type { RunOutcomeCheck } from '@aicos/contracts';
import { when } from '@/components/chrome';

const STATUS: Record<string, string> = {
  TERMINATED: 'terminated',
  TIMED_OUT: 'timed out',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  COMPLETED: 'completed',
};

/**
 * What the platform last saw of this run's workflow (ADR-0093). Unknown is not an outcome, so it
 * reads as a neutral notice; the execution service's diagnostic is untrusted plain text.
 */
export function RunOutcomeCheckNote({ check }: { check: z.infer<typeof RunOutcomeCheck> }) {
  // An owner's closure (ADR-0097) is shown with its decision by RunAbandonPanel.
  if (check.state === 'closed' || check.state === 'abandoned') return null;
  if (check.state === 'watching')
    return (
      <p className="m-0 mb-5 text-muted-foreground">
        The execution service confirmed this run&apos;s workflow was running
        {check.lastCheckedAt && (
          <>
            {' '}
            at <span className="tabular-nums">{when(check.lastCheckedAt)}</span>
          </>
        )}
        .
      </p>
    );
  if (check.state === 'recovered')
    return (
      <p className="m-0 mb-5 text-muted-foreground">
        Recorded by the platform
        {check.recoveredAt && (
          <>
            {' '}
            at <span className="tabular-nums">{when(check.recoveredAt)}</span>
          </>
        )}
        : the workflow had ended ({STATUS[check.workflowStatus ?? ''] ?? 'ended'}) without the run
        recording an outcome. No new run was started.
      </p>
    );
  return (
    <section className="notice" aria-labelledby="outcome-unknown-h" role="status">
      <h2 id="outcome-unknown-h" className="m-0 text-base font-semibold">
        Outcome unknown
      </h2>
      <p className="m-0 mt-1">
        {check.workflowStatus === 'NOT_FOUND'
          ? 'The execution service has no record of this run’s workflow, so whether it finished is not known. Its history may have expired.'
          : 'The execution service could not be reached, so whether this run’s workflow is still running is not known.'}{' '}
        The run stays open, nothing is restarted, and the platform checks again by itself.
      </p>
      <dl>
        {check.lastCheckedAt && (
          <>
            <dt>Last checked</dt>
            <dd className="tabular-nums">{when(check.lastCheckedAt)}</dd>
          </>
        )}
        <dt>Checks</dt>
        <dd className="tabular-nums">{check.checks}</dd>
        {check.nextCheckAt && (
          <>
            <dt>Next check</dt>
            <dd className="tabular-nums">{when(check.nextCheckAt)}</dd>
          </>
        )}
      </dl>
      {check.detail && (
        <details className="mt-2">
          <summary className="cursor-pointer text-muted-foreground">Technical details</summary>
          <pre className="m-0 mt-1.5 text-xs whitespace-pre-wrap break-all">{check.detail}</pre>
        </details>
      )}
    </section>
  );
}
