import { randomUUID } from 'node:crypto';
import { AgentList, Company, WorkerPoolList } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { createPoolAction, revokePoolAction } from '@/app/admin-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Worker pools' };

export const dynamic = 'force-dynamic';

/**
 * Private worker pools (RUN-012, ADR-0035/0046): outbound-only workers on the company's own
 * machines. The pool token is shown once, when the pool is created, and never again.
 */
export default async function WorkerPools({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, pools, agents] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(WorkerPoolList, `/v1/companies/${c}/worker-pools`, t).then(must),
    api(AgentList, `/v1/companies/${c}/agents`, t).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  const assigned = (poolId: string) =>
    agents.items.filter((a) => a.workerPoolId === poolId).map((a) => a.name);
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Worker pools"
      />
      <p className="hint">
        A private worker pool runs AI employees’ model and workspace work on machines you control.
        The worker only connects out to this platform with its pool token; nothing connects in. A
        pool is online when its worker sent a heartbeat in the last two minutes.
      </p>

      <section className="section" aria-labelledby="pools-h">
        <h2 id="pools-h">Pools</h2>
        {pools.items.length === 0 ? (
          <p className="empty">
            No worker pools. AI employees run on the platform’s own worker.
            {manage ? ' Create a pool below to run them on your machines.' : ''}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Status</th>
                  <th scope="col">Online</th>
                  <th scope="col">Last seen</th>
                  <th scope="col">Worker version</th>
                  <th scope="col">AI employees</th>
                </tr>
              </thead>
              <tbody>
                {pools.items.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td>
                      {p.status === 'active'
                        ? 'Active'
                        : `Revoked${p.revokedAt ? ` ${when(p.revokedAt)}` : ''}`}
                    </td>
                    <td>{p.online ? 'Online' : 'Offline'}</td>
                    <td>{p.lastSeenAt ? when(p.lastSeenAt) : 'Never'}</td>
                    <td>{p.lastVersion ? <code>{p.lastVersion}</code> : '—'}</td>
                    <td>{assigned(p.id).join(', ') || 'None'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {manage && pools.items.some((p) => p.status === 'active') && (
        <section className="section" aria-labelledby="revoke-h">
          <h2 id="revoke-h">Revoke a pool</h2>
          <p className="hint">
            Revoking stops the pool’s token at once. You are asked to confirm before anything
            changes.
          </p>
          <div className="inline-forms">
            {pools.items
              .filter((p) => p.status === 'active')
              .map((p) => (
                <div key={p.id} role="group" aria-label={`Revoke ${p.name}`}>
                  <ActionForm
                    id={`revoke-pool-${p.id}`}
                    action={revokePoolAction.bind(null, tenantId, companyId, p.id, p.name)}
                    submit={`Revoke ${p.name}`}
                    confirmSubmit={`Confirm: revoke ${p.name}`}
                    pending="Revoking…"
                    fields={[]}
                  />
                </div>
              ))}
          </div>
        </section>
      )}

      {manage && (
        <section className="section" aria-labelledby="new-pool-h">
          <h2 id="new-pool-h">New worker pool</h2>
          <p className="hint">
            The token appears once, right after you create the pool. Copy it into the private
            worker’s configuration before leaving the page.
          </p>
          <ActionForm
            id="pool"
            action={createPoolAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Create pool"
            pending="Creating…"
            fields={[
              {
                kind: 'text',
                name: 'name',
                label: 'Pool name',
                help: 'For example “Build servers, Frankfurt”.',
                required: true,
                maxLength: 100,
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
