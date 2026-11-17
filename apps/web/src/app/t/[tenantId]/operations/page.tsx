import { AuditEventPage, OperationsSummary } from '@aicos/contracts';
import Link from 'next/link';
import { label as cap, usd, when } from '@/components/chrome';
import { api } from '@/server/api';
import { loadTenant, must } from '@/server/data';

export const dynamic = 'force-dynamic';

const label = (s: string) => cap(s.replace(/_/g, ' '));
const n = (v: number) => v.toLocaleString('en-US');

/** Operations (OPS-001/002): run health, attributed usage, integration freshness and the audit trail. */
export default async function Operations({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { tenantId } = await params;
  const { cursor } = await searchParams;
  const t = { tenantId };
  const tenant = await loadTenant(tenantId);
  const canAudit = tenant.role !== 'member';
  const [ops, audit] = await Promise.all([
    api(OperationsSummary, `/v1/tenants/${encodeURIComponent(tenantId)}/operations`, t).then(must),
    canAudit
      ? api(
          AuditEventPage,
          `/v1/tenants/${encodeURIComponent(tenantId)}/audit-events?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          t,
        ).then(must)
      : Promise.resolve(null),
  ]);
  const states = Object.entries(ops.runsByState);
  return (
    <>
      <h1>Operations</h1>
      <p className="hint">
        Last {ops.windowDays} days, as recorded by the platform at {when(ops.generatedAt)}. Token
        counts come from the model responses; local models have no monetary cost, so none is shown.
      </p>
      <section className="section" aria-labelledby="runs-h">
        <h2 id="runs-h">Agent runs</h2>
        {states.length === 0 ? (
          <p className="empty">No runs in this period.</p>
        ) : (
          <dl className="kv">
            {states.map(([s, c]) => (
              <div key={s}>
                <dt>{label(s)}</dt>
                <dd>{n(c)}</dd>
              </div>
            ))}
          </dl>
        )}
        {ops.recentFailures.length > 0 && (
          <>
            <h3>Recent failures</h3>
            <ul>
              {ops.recentFailures.map((f) => (
                <li key={f.runId}>
                  <Link href={`/t/${tenantId}/run/${f.runId}`}>
                    {f.reason ?? 'No reason recorded'}
                  </Link>{' '}
                  {f.endedAt && when(f.endedAt)}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <section className="section" aria-labelledby="usage-h">
        <h2 id="usage-h">Usage by project</h2>
        {ops.usageByProject.length === 0 ? (
          <p className="empty">No usage in this period.</p>
        ) : (
          <div className="scroll-x">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Project</th>
                  <th scope="col">Runs</th>
                  <th scope="col">Steps</th>
                  <th scope="col">Tool calls</th>
                  <th scope="col">Prompt tokens</th>
                  <th scope="col">Completion tokens</th>
                  <th scope="col">Model cost</th>
                </tr>
              </thead>
              <tbody>
                {ops.usageByProject.map((u) => (
                  <tr key={u.projectId}>
                    <td>
                      <Link href={`/t/${tenantId}/p/${u.projectId}`}>{u.projectName}</Link>
                    </td>
                    <td>{n(u.runs)}</td>
                    <td>{n(u.steps)}</td>
                    <td>{n(u.toolCalls)}</td>
                    <td>{n(u.promptTokens)}</td>
                    <td>{n(u.completionTokens)}</td>
                    <td>{usd(u.costMicros)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="section" aria-labelledby="int-h">
        <h2 id="int-h">Integration freshness</h2>
        <dl className="kv">
          <dt>Pull requests needing a refresh</dt>
          <dd>{n(ops.integrations.pullRequestsNeedingRefresh)}</dd>
          <dt>Oldest open pull request observation</dt>
          <dd>
            {ops.integrations.openPullRequestsOldestObservation
              ? when(ops.integrations.openPullRequestsOldestObservation)
              : 'No open pull requests'}
          </dd>
          <dt>Unverified repositories</dt>
          <dd>{n(ops.integrations.repositoriesUnverified)}</dd>
          <dt>Unreachable repositories</dt>
          <dd>{n(ops.integrations.repositoriesUnreachable)}</dd>
          <dt>Webhook deliveries, last 24 hours</dt>
          <dd>{n(ops.integrations.webhookDeliveriesLastDay)}</dd>
          <dt>Open drift findings</dt>
          <dd>{n(ops.integrations.openDriftFindings)}</dd>
        </dl>
        <p className="hint">Refresh stale records from each company’s Integrations page.</p>
      </section>
      <section className="section" aria-labelledby="pending-h">
        <h2 id="pending-h">Pending approvals</h2>
        <p>
          <Link href={`/t/${tenantId}/approvals`}>{n(ops.pendingApprovals)} waiting</Link>
        </p>
      </section>
      {audit && (
        <section className="section" aria-labelledby="audit-h">
          <h2 id="audit-h">Audit trail</h2>
          {audit.items.length === 0 ? (
            <p className="empty">No events.</p>
          ) : (
            <div className="scroll-x">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">Action</th>
                    <th scope="col">Resource</th>
                    <th scope="col">Actor</th>
                    <th scope="col">Correlation</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.items.map((e) => (
                    <tr key={e.id}>
                      <td>{when(e.createdAt)}</td>
                      <td>
                        <code>{e.action}</code>
                      </td>
                      <td>{label(e.resourceType)}</td>
                      <td>
                        {label(e.actorType)} <code>{e.actorId.slice(0, 8)}</code>
                      </td>
                      <td>
                        <code>{e.correlationId.slice(0, 8)}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p>
            {cursor && <Link href={`/t/${tenantId}/operations`}>Newest</Link>}{' '}
            {audit.nextCursor && (
              <Link
                href={`/t/${tenantId}/operations?cursor=${encodeURIComponent(audit.nextCursor)}`}
              >
                Older events
              </Link>
            )}
          </p>
        </section>
      )}
    </>
  );
}
