import { randomUUID } from 'node:crypto';
import { AgentList, Company, WorkerPoolList } from '@aicos/contracts';
import { Plus, Server } from 'lucide-react';
import { when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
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
  const canRevoke = manage && pools.items.some((p) => p.status === 'active');
  // Creating a pool is refused unless the operator switched pools on: say so up front.
  const canCreate = manage && pools.poolsEnabled;
  // One dialog, in the page head: it must outlive the empty state, which the first pool replaces
  // while the dialog is still showing that pool's one-time token.
  const newPool = (text: string) => (
    <FormOverlay
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
        </>
      }
      variant="default"
      title="New worker pool"
      description="The token appears once, right after you create the pool. Copy it into the private worker’s configuration before leaving the page."
    >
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
    </FormOverlay>
  );
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Worker pools"
        lede="A private worker pool runs AI employees’ model and workspace work on machines you control. The worker only connects out to this platform with its pool token; nothing connects in. A pool is online when its worker sent a heartbeat in the last two minutes."
        readOnly={manage ? undefined : 'Read-only: owners and admins make changes.'}
        actions={canCreate && newPool('New worker pool')}
      />

      <Section id="pools-h" title="Pools">
        {!pools.poolsEnabled && (
          <div className={`grid gap-1 px-4 py-4 ${pools.items.length ? 'border-b' : ''}`}>
            <p className="m-0 font-medium">Worker pools are off</p>
            <p className="m-0 text-muted-foreground">
              AI employees run on the platform’s own worker. An operator turns private pools on by
              setting <Mono>WORKER_POOLS_ENABLED=true</Mono> on the API.
            </p>
          </div>
        )}
        {pools.items.length === 0 && !pools.poolsEnabled ? null : pools.items.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Server aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No worker pools yet.</EmptyTitle>
              <EmptyDescription>AI employees run on the platform’s own worker.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Online</TableHead>
                <TableHead>Last seen</TableHead>
                <TableHead>Worker version</TableHead>
                <TableHead className={manage ? '' : 'pr-4'}>AI employees</TableHead>
                {manage && (
                  <TableHead className="pr-4">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {pools.items.map((p) => {
                const names = assigned(p.id);
                return (
                  <TableRow key={p.id}>
                    <TableCell className="pl-4 font-semibold">{p.name}</TableCell>
                    <TableCell>
                      {p.status === 'active' ? (
                        <StatusBadge status="active" text="Active" />
                      ) : (
                        <>
                          <StatusBadge status="revoked" text="Revoked" />
                          {p.revokedAt && (
                            <>
                              {' '}
                              <span className="tabular-nums">{when(p.revokedAt)}</span>
                            </>
                          )}
                        </>
                      )}
                    </TableCell>
                    <TableCell>
                      <StatusBadge
                        status={p.online ? 'healthy' : 'offline'}
                        text={p.online ? 'Online' : 'Offline'}
                      />
                    </TableCell>
                    <TableCell className={p.lastSeenAt ? '' : 'text-muted-foreground'}>
                      {p.lastSeenAt ? (
                        <span className="tabular-nums">{when(p.lastSeenAt)}</span>
                      ) : (
                        'Never'
                      )}
                    </TableCell>
                    <TableCell>
                      {p.lastVersion ? <Mono>{p.lastVersion}</Mono> : '—'}
                      {/* ADR-0123: only a recognized release older than required is called out. */}
                      {p.versionStatus === 'outdated' ? (
                        <span className="mt-0.5 block">
                          <StatusBadge status="blocked" text="Upgrade needed" />
                        </span>
                      ) : p.lastVersion && p.versionStatus === 'unknown' ? (
                        <span className="block text-muted-foreground">
                          Not a recognized release
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell
                      className={`max-w-64 whitespace-normal ${manage ? '' : 'pr-4'} ${names.length ? '' : 'text-muted-foreground'}`}
                    >
                      {names.join(', ') || 'None'}
                    </TableCell>
                    {manage && (
                      <TableCell className="pr-4">
                        {p.status === 'active' && (
                          <div
                            role="group"
                            aria-label={`Revoke ${p.name}`}
                            className="flex justify-end"
                          >
                            <ActionForm
                              id={`revoke-pool-${p.id}`}
                              action={revokePoolAction.bind(
                                null,
                                tenantId,
                                companyId,
                                p.id,
                                p.name,
                              )}
                              submit={`Revoke ${p.name}`}
                              confirmSubmit={`Revoke ${p.name}`}
                              pending="Revoking…"
                              destructive
                              fields={[]}
                            />
                          </div>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        {pools.items.length > 0 && (
          <p className="m-0 border-t px-4 py-3 text-muted-foreground">
            Runs need <Mono>{pools.requiredWorkerVersion}</Mono> or later. The worker version is
            what the last worker to connect reported; with several workers in a pool, upgrade every
            one of them. A run whose job is taken by an older worker still stops before any model
            call.
          </p>
        )}
        {canRevoke && (
          <p className="m-0 border-t px-4 py-3 text-muted-foreground">
            Revoking stops the pool’s token at once. You are asked to confirm before anything
            changes.
          </p>
        )}
      </Section>
    </>
  );
}
