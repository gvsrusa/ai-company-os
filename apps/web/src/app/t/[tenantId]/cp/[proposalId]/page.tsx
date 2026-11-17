import Link from 'next/link';
import { ChangeProposal, MigrationPlan } from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { approvePlanAction } from '@/app/portfolio-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Change proposal' };

export const dynamic = 'force-dynamic';

const label = (s: string) => cap(s.replace(/_/g, ' '));

/** Migration plan for a change proposal (LIF-008): every known consumer and what it must do. */
export default async function MigrationPlanPage({
  params,
}: {
  params: Promise<{ tenantId: string; proposalId: string }>;
}) {
  const { tenantId, proposalId } = await params;
  const t = { tenantId };
  const id = encodeURIComponent(proposalId);
  const [tenant, proposal, plan] = await Promise.all([
    loadTenant(tenantId),
    api(ChangeProposal, `/v1/change-proposals/${id}`, t).then(must),
    api(MigrationPlan, `/v1/change-proposals/${id}/migration-plan`, t).then(must),
  ]);
  const open = plan.proposalStatus !== 'rejected' && plan.proposalStatus !== 'superseded';
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/i/${proposal.interfaceId}`}>Interface</Link>
      </p>
      <h1>
        Migration plan: {proposal.baselineSemanticVersion} → {proposal.candidateSemanticVersion}
      </h1>
      <dl className="kv">
        <dt>Change</dt>
        <dd>
          {label(proposal.compatibility)}, proposal {label(plan.proposalStatus)}
        </dd>
        <dt>Plan</dt>
        <dd>
          {plan.approvedAt
            ? `Approved ${when(plan.approvedAt)}: ${plan.approvalReason ?? ''}`
            : 'Not approved yet'}
        </dd>
      </dl>
      <p className="hint">{proposal.coverageNote}</p>
      <section className="section" aria-labelledby="plan-h">
        <h2 id="plan-h">Consumers</h2>
        {plan.items.length === 0 ? (
          <p className="empty">No registered consumers.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Consumer</th>
                  <th scope="col">Team</th>
                  <th scope="col">Repositories</th>
                  <th scope="col">Migration task</th>
                  <th scope="col">Required contract tests</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {plan.items.map((i) => (
                  <tr key={`${i.consumerApplicationId}-${i.environment}`}>
                    <td>
                      <Link href={`/t/${tenantId}/a/${i.consumerApplicationId}`}>
                        {i.consumerName}
                      </Link>{' '}
                      ({label(i.environment)})
                    </td>
                    <td>
                      <Link href={`/t/${tenantId}/p/${i.owningProjectId}`}>
                        {i.owningProjectName}
                      </Link>
                    </td>
                    <td>
                      {i.repositories.length === 0
                        ? 'None registered'
                        : i.repositories.map((r) => r.sourceUri).join(', ')}
                    </td>
                    <td>
                      {i.migrationTask ? (
                        <>
                          <Link href={`/t/${tenantId}/task/${i.migrationTask.id}`}>
                            {i.migrationTask.title}
                          </Link>{' '}
                          ({label(i.migrationTask.state)})
                          {i.waitingOn.length > 0 && (
                            <span className="hint">
                              {' '}
                              — waiting on {i.waitingOn.map((w) => w.title).join(', ')}
                            </span>
                          )}
                        </>
                      ) : (
                        'Not needed'
                      )}
                    </td>
                    <td>{i.requiredContractTests.join('; ') || 'None'}</td>
                    <td>{label(i.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {canManageCompanies(tenant.role) && open && !plan.approvedBy && (
        <section className="section" aria-labelledby="approve-h">
          <h2 id="approve-h">Approve the plan</h2>
          <p className="hint">
            Someone other than the proposer approves. Migration tasks with nothing else open become
            ready; the rest wait for their dependencies.
          </p>
          <ActionForm
            id="approve-plan"
            action={approvePlanAction.bind(null, tenantId, plan.proposalId, plan.version)}
            submit="Approve plan"
            pending="Approving…"
            fields={[{ kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 }]}
          />
        </section>
      )}
    </>
  );
}
