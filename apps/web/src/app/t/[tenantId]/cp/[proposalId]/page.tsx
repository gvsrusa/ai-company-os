import Link from 'next/link';
import {
  ApplicationDetail,
  ChangeProposal,
  Company,
  InterfaceDetail,
  MigrationPlan,
} from '@aicos/contracts';
import { RailPlace } from '@/components/rail';
import { label as cap, when } from '@/components/chrome';
import { PageHead, Section, StatusBadge } from '@/components/bits';
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { approvePlanAction } from '@/app/portfolio-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadMe, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';
import { Paged } from '@/components/paged';

/** Page title (WCAG 2.4.2): the versions the plan covers; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; proposalId: string }>;
}): Promise<Metadata> {
  const { tenantId, proposalId } = await params;
  // ponytail: a second read of the proposal per request; share it with the page if it shows up
  // in timings.
  const r = await api(ChangeProposal, `/v1/change-proposals/${encodeURIComponent(proposalId)}`, {
    tenantId,
  });
  return {
    title: r.ok
      ? `Migration plan: ${r.data.baselineSemanticVersion} → ${r.data.candidateSemanticVersion}`
      : 'Change proposal',
  };
}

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
  // Only the breadcrumb needs the interface's names; the page still renders without them.
  const iface = await api(
    InterfaceDetail,
    `/v1/interfaces/${encodeURIComponent(proposal.interfaceId)}`,
    t,
  );
  // Names the company in the breadcrumb and the sidebar; the page renders without it.
  const app = await api(
    ApplicationDetail,
    `/v1/applications/${encodeURIComponent(proposal.applicationId)}`,
    t,
  );
  const company = app.ok
    ? await api(Company, `/v1/companies/${encodeURIComponent(app.data.application.companyId)}`, t)
    : null;
  const open = plan.proposalStatus !== 'rejected' && plan.proposalStatus !== 'superseded';
  const manage = canManageCompanies(tenant.role);
  const mine = proposal.proposedBy === (await loadMe()).id;
  const title = `Migration plan: ${proposal.baselineSemanticVersion} → ${proposal.candidateSemanticVersion}`;
  return (
    <>
      {app.ok && (
        <RailPlace
          companyId={app.data.application.companyId}
          label={app.data.application.name}
          section="portfolio"
        />
      )}
      <nav aria-label="Breadcrumb" className="crumbs">
        {company?.ok && (
          <>
            <Link href={`/t/${tenantId}/c/${company.data.id}`}>{company.data.name}</Link> ›{' '}
          </>
        )}
        <Link href={`/t/${tenantId}/a/${proposal.applicationId}`}>
          {iface.ok ? iface.data.applicationName : 'Application'}
        </Link>{' '}
        ›{' '}
        <Link href={`/t/${tenantId}/i/${proposal.interfaceId}?tab=proposals`}>
          {iface.ok ? iface.data.name : 'Interface'}
        </Link>{' '}
        › <span>{title}</span>
      </nav>
      <PageHead
        title={title}
        meta={
          <StatusBadge
            status={plan.proposalStatus}
            text={`Proposal ${label(plan.proposalStatus).toLowerCase()}`}
          />
        }
        lede={proposal.coverageNote}
        readOnly={manage ? undefined : 'Read-only: owners and admins approve the plan.'}
      />

      {manage && open && !plan.approvedBy && mine && (
        <p className="mt-0 mb-5 text-muted-foreground">
          You proposed this change, so another owner or admin must approve its migration plan.
        </p>
      )}
      {manage && open && !plan.approvedBy && !mine && (
        <section
          aria-labelledby="approve-h"
          className="mb-5 grid gap-3 border-l-2 border-border-strong py-1 pl-4"
        >
          <div>
            <h2 id="approve-h" className="m-0 text-sm font-medium">
              Approve the plan
            </h2>
            <p className="m-0 text-muted-foreground">
              Someone other than the proposer approves. Migration tasks with nothing else open
              become ready; the rest wait for their dependencies.
            </p>
          </div>
          <div className="max-w-xl">
            <ActionForm
              id="approve-plan"
              action={approvePlanAction.bind(null, tenantId, plan.proposalId, plan.version)}
              submit="Approve plan"
              pending="Approving…"
              fields={[{ kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 }]}
            />
          </div>
        </section>
      )}

      <div className="grid gap-5">
        <Section id="facts-h" title="Details">
          <dl className="kv px-4 py-3">
            <dt>Change</dt>
            <dd>
              {label(proposal.compatibility)}, proposal {label(plan.proposalStatus).toLowerCase()}
            </dd>
            <dt>Plan</dt>
            <dd>
              {plan.approvedAt
                ? `Approved ${when(plan.approvedAt)}: ${plan.approvalReason ?? ''}`
                : 'Not approved yet'}
            </dd>
          </dl>
        </Section>
        <Section id="plan-h" title="Consumers" count={plan.items.length}>
          {plan.items.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No registered consumers.</p>
          ) : (
            <Paged
              label="consumers"
              head={
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Consumer</TableHead>
                    <TableHead>Team</TableHead>
                    <TableHead>Repositories</TableHead>
                    <TableHead>Migration task</TableHead>
                    <TableHead>Required contract tests</TableHead>
                    <TableHead className="pr-4">Status</TableHead>
                  </TableRow>
                </TableHeader>
              }
              rows={plan.items.map((i) => ({
                key: `${i.consumerApplicationId}-${i.environment}`,
                text: `${i.consumerName} ${i.owningProjectName} ${i.migrationTask?.title ?? ''}`,
                node: (
                  <TableRow key={`${i.consumerApplicationId}-${i.environment}`}>
                    <TableCell className="pl-4 font-medium">
                      <Link href={`/t/${tenantId}/a/${i.consumerApplicationId}`}>
                        {i.consumerName}
                      </Link>{' '}
                      ({label(i.environment)})
                    </TableCell>
                    <TableCell>
                      <Link href={`/t/${tenantId}/p/${i.owningProjectId}`}>
                        {i.owningProjectName}
                      </Link>
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      {i.repositories.length === 0
                        ? 'None registered'
                        : i.repositories.map((r) => r.sourceUri).join(', ')}
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      {i.migrationTask ? (
                        <>
                          <Link href={`/t/${tenantId}/task/${i.migrationTask.id}`}>
                            {i.migrationTask.title}
                          </Link>{' '}
                          ({i.migrationTask.state.replace(/_/g, ' ')})
                          {i.waitingOn.length > 0 && (
                            <span className="text-muted-foreground">
                              {' '}
                              — waiting on {i.waitingOn.map((w) => w.title).join(', ')}
                            </span>
                          )}
                        </>
                      ) : (
                        'Not needed'
                      )}
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      {i.requiredContractTests.join('; ') || 'None'}
                    </TableCell>
                    <TableCell className="pr-4">
                      <StatusBadge status={i.status} text={label(i.status)} />
                    </TableCell>
                  </TableRow>
                ),
              }))}
            />
          )}
        </Section>
      </div>
    </>
  );
}
