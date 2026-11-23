import Link from 'next/link';
import { AgentRun, RunEventList } from '@aicos/contracts';
import { label, usd, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { LiveRefresh } from '@/components/live-refresh';
import { cancelRunAction } from '@/app/runtime-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Agent run' };

export const dynamic = 'force-dynamic';

const EVENT_TEXT: Record<string, string> = {
  RUN_QUEUED: 'Queued',
  RUN_STARTED: 'Started',
  MODEL_REQUESTED: 'Asked the model',
  MODEL_COMPLETED: 'Model answered',
  MODEL_FAILED: 'Model call failed',
  MODEL_FALLBACK: 'Fell back to another model',
  TOOL_REQUESTED: 'Requested a tool',
  TOOL_ALLOWED: 'Tool allowed by policy',
  TOOL_REJECTED: 'Tool refused by policy',
  TOOL_SUCCEEDED: 'Tool finished',
  TOOL_FAILED: 'Tool failed',
  BUDGET_EXHAUSTED: 'Stopped: limit reached',
  RUN_CANCELLED: 'Cancelled',
  RUN_FAILED: 'Failed',
  RUN_COMPLETED: 'Finished (awaiting review)',
  WORKSPACE_PREPARED: 'Prepared the working copy',
  SANDBOX_EXECUTED: 'Ran tests in the sandbox',
  PR_OPENED: 'Opened a pull request',
};

function detail(type: string, p: Record<string, unknown>): string {
  const s = (k: string) =>
    typeof p[k] === 'string' || typeof p[k] === 'number' ? String(p[k]) : '';
  switch (type) {
    case 'MODEL_REQUESTED':
      return `${s('route') || `${s('provider')}:${s('model')}`} via ${s('adapter')}`;
    case 'MODEL_COMPLETED':
      return `${p.usageReported === false ? '(provider reported no token usage) ' : ''}${s('route') ? `${s('route')}: ` : ''}${s('promptTokens')} prompt + ${s('completionTokens')} completion tokens${typeof p.costMicros === 'number' ? ` (${usd(p.costMicros)})` : ''}, ${s('durationMs')} ms${Array.isArray(p.toolCalls) && p.toolCalls.length ? `, wants ${p.toolCalls.join(', ')}` : ''}`;
    case 'MODEL_FALLBACK':
      return `${s('from')} was unavailable (${s('reason')}); used ${s('to')}`;
    case 'MODEL_FAILED':
      return `${s('route')}: ${s('error')}${s('fallback') ? `; no fallback: ${s('fallback')}` : ''}`;
    case 'TOOL_REQUESTED':
      return `${s('tool')} ${s('argumentsPreview')}`;
    case 'TOOL_REJECTED':
      return s('reason');
    case 'TOOL_ALLOWED':
    case 'TOOL_SUCCEEDED':
      return s('tool');
    case 'TOOL_FAILED':
      return `${s('tool')}: ${s('error')}`;
    case 'WORKSPACE_PREPARED':
      return `base ${s('baseSha').slice(0, 12)} on ${s('defaultBranch')}, ${s('files')} files`;
    case 'SANDBOX_EXECUTED':
      return `exit ${s('exitCode')}${p.timedOut ? ' (timed out)' : ''}`;
    case 'PR_OPENED':
      return `#${s('number')} ${s('url')}, tests ${p.testsPassed ? 'passed' : 'failed'}`;
    case 'BUDGET_EXHAUSTED':
    case 'RUN_FAILED':
    case 'RUN_CANCELLED':
      return s('reason');
    default:
      return '';
  }
}

function Budget({ name, used, limit }: { name: string; used: number; limit: number }) {
  return (
    <div className="budget">
      <span>{name}</span>
      <progress
        max={limit}
        value={Math.min(used, limit)}
        aria-label={`${name}: ${used} of ${limit}`}
      />
      <span>
        {used.toLocaleString('en')} / {limit.toLocaleString('en')}
      </span>
    </div>
  );
}

export default async function RunInspector({
  params,
}: {
  params: Promise<{ tenantId: string; runId: string }>;
}) {
  const { tenantId, runId } = await params;
  const t = { tenantId };
  const [tenant, run, ev] = await Promise.all([
    loadTenant(tenantId),
    api(AgentRun, `/v1/agent-runs/${encodeURIComponent(runId)}`, t).then(must),
    api(RunEventList, `/v1/agent-runs/${encodeURIComponent(runId)}/events`, t).then(must),
  ]);
  const live = run.state === 'queued' || run.state === 'running';
  return (
    <>
      <LiveRefresh active={live} />
      <p>
        <Link href={`/t/${tenantId}/task/${run.taskId}`}>{run.taskTitle}</Link>
      </p>
      <h1>
        Run by {run.agentName}: {label(run.state)}
      </h1>
      <p className="record-meta" aria-live="polite">
        {run.outcome
          ? `Outcome: ${run.outcome.replace('_', ' ')}. `
          : live
            ? 'In progress; this page updates by itself. '
            : ''}
        Queued {when(run.createdAt)}
        {run.endedAt ? `, ended ${when(run.endedAt)}` : ''}.
      </p>

      <div className="grid-2">
        <section className="section" aria-labelledby="config-h">
          <h2 id="config-h">Configuration</h2>
          <dl className="kv">
            <dt>Model</dt>
            <dd>
              <code>
                {run.modelProvider}:{run.modelId}
              </code>
            </dd>
            <dt>Routes</dt>
            <dd>
              {run.modelRoutes.length ? run.modelRoutes.join(' → ') : '—'} ({run.routing})
            </dd>
            <dt>Adapter</dt>
            <dd>
              {run.adapterId === 'pending'
                ? 'Not started yet'
                : `${run.adapterId}, ${run.adapterVersion}`}
            </dd>
            <dt>Authorization context</dt>
            <dd>
              <p className="coverage" style={{ margin: 0 }}>
                Fixed when the run was queued
                {run.authzCtx.policyVersion === null
                  ? ' (not recorded: the run predates it)'
                  : `, execution policy version ${run.authzCtx.policyVersion}`}
                .
              </p>
              Connections:{' '}
              {run.authzCtx.connectionIds.length
                ? run.authzCtx.connectionIds.map((id) => (
                    <code key={id} className="digest">
                      {id}{' '}
                    </code>
                  ))
                : 'none'}
              <br />
              Access grants:{' '}
              {run.authzCtx.grantIds.length
                ? run.authzCtx.grantIds.map((id) => (
                    <code key={id} className="digest">
                      {id}{' '}
                    </code>
                  ))
                : 'none'}
            </dd>
            <dt>Tools allowed</dt>
            <dd>{run.authzCtx.tools.length ? run.authzCtx.tools.join(', ') : 'None'}</dd>
            <dt>Agent version</dt>
            <dd>
              {run.agentVersion} (
              <span className="digest">{run.instructionsDigest.slice(0, 19)}…</span>)
            </dd>
            <dt>Cost</dt>
            <dd>
              {usd(run.usage.costMicros)} for{' '}
              {(run.usage.promptTokens + run.usage.completionTokens).toLocaleString('en')} tokens
              {run.usage.costMicros === 0 && run.modelRoutes.every((r) => r.startsWith('ollama:'))
                ? ' (local inference is free)'
                : ''}
            </dd>
          </dl>
        </section>
        <section className="section" aria-labelledby="usage-h">
          <h2 id="usage-h">Limits</h2>
          <Budget name="Model steps" used={run.usage.steps} limit={run.limits.maxSteps} />
          <Budget name="Tool calls" used={run.usage.toolCalls} limit={run.limits.maxToolCalls} />
          <Budget
            name="Tokens"
            used={run.usage.promptTokens + run.usage.completionTokens}
            limit={run.limits.maxTotalTokens}
          />
          {run.limits.maxCostMicros !== null && (
            <div className="budget">
              <span>Cost</span>
              <progress
                max={Math.max(run.limits.maxCostMicros, 1)}
                value={Math.min(run.usage.costMicros, run.limits.maxCostMicros)}
                aria-label={`Cost: ${usd(run.usage.costMicros)} of ${usd(run.limits.maxCostMicros)}`}
              />
              <span>
                {usd(run.usage.costMicros)} / {usd(run.limits.maxCostMicros)}
              </span>
            </div>
          )}
          <p className="coverage">Time limit: {run.limits.maxDurationSeconds} seconds.</p>
          {live && canCreateProjects(tenant.role) && !run.cancelRequestedAt && (
            <ActionForm
              id="cancel"
              confirm={{
                title: 'Cancel this run?',
                description: 'The run is asked to stop and cannot be resumed.',
                action: 'Cancel run',
              }}
              destructive
              action={cancelRunAction.bind(null, tenantId, runId)}
              submit="Cancel run"
              pending="Cancelling…"
              fields={[]}
            />
          )}
          {run.cancelRequestedAt && live && (
            <p className="notice ok">Cancellation requested {when(run.cancelRequestedAt)}.</p>
          )}
        </section>
      </div>

      {(run.output || run.failureReason) && (
        <section className="section" aria-labelledby="output-h">
          <h2 id="output-h">{run.output ? 'Agent output (unverified)' : 'Why it stopped'}</h2>
          {run.output && (
            <p className="coverage">
              Written by the agent. It has no authority until a person reviews the task and accepts
              it.
            </p>
          )}
          <p style={{ whiteSpace: 'pre-wrap' }}>{run.output ?? run.failureReason}</p>
        </section>
      )}

      <section className="section" aria-labelledby="events-h">
        <h2 id="events-h">What happened</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Time (UTC)</th>
                <th scope="col">Event</th>
                <th scope="col">Detail</th>
              </tr>
            </thead>
            <tbody>
              {ev.items.map((e) => (
                <tr
                  key={e.seq}
                  className={
                    e.type === 'TOOL_REJECTED' ||
                    e.type === 'MODEL_FALLBACK' ||
                    e.type.endsWith('FAILED') ||
                    e.type === 'BUDGET_EXHAUSTED'
                      ? 'row-alert'
                      : undefined
                  }
                >
                  <td>{e.seq}</td>
                  <td>{new Date(e.createdAt).toISOString().slice(11, 19)}</td>
                  <td>{EVENT_TEXT[e.type] ?? e.type}</td>
                  <td>{detail(e.type, e.payload)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
