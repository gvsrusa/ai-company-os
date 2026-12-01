import { WorkerInstallationList, type WorkerPool } from '@aicos/contracts';
import type { z } from 'zod';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { Badge } from '@/components/ui/badge';
import { ActionForm } from '@/components/action-form';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { revokeInstallationAction, setPoolAccessAction } from '@/app/admin-actions';
import { api } from '@/server/api';
import { must } from '@/server/data';

const HOLDER: Record<string, string> = {
  installation: 'Installation',
  shared_token: 'Shared pool token',
  unavailable: 'Unavailable (before installation identity)',
};

/**
 * ADR-0195: the machines enrolled in each active pool. Each holds its own key and short-lived
 * credential; revoking one leaves its siblings working. The shared pool token keeps running jobs
 * until the owner turns it off, and recent leases show who held them.
 */
export async function InstallationsSection({
  tenantId,
  companyId,
  pools,
}: {
  tenantId: string;
  companyId: string;
  pools: z.infer<typeof WorkerPool>[];
}) {
  const active = pools.filter((p) => p.status === 'active');
  if (active.length === 0) return null;
  const lists = await Promise.all(
    active.map(async (pool) => ({
      pool,
      list: await api(
        WorkerInstallationList,
        `/v1/worker-pools/${encodeURIComponent(pool.id)}/installations`,
        { tenantId },
      ).then(must),
    })),
  );
  return (
    <Section id="installations-h" title="Installations">
      <ul className="m-0 list-none divide-y p-0">
        {lists.map(({ pool, list }) => {
          const shortId = (id: string) => id.slice(0, 8);
          return (
            <li key={pool.id} className="grid gap-3 py-3">
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4">
                <div className="min-w-48 flex-1">
                  <h3 className="m-0 text-base font-semibold">{pool.name}</h3>
                  <p className="m-0 mt-1 flex flex-wrap gap-2 text-sm">
                    {list.sharedTokenJobs ? (
                      <Badge variant="secondary">Shared token runs jobs</Badge>
                    ) : (
                      <Badge variant="outline">Shared token only enrolls</Badge>
                    )}
                    {list.enrollmentOpen ? (
                      <Badge variant="secondary">Enrollment open</Badge>
                    ) : (
                      <Badge variant="outline">Enrollment closed</Badge>
                    )}
                  </p>
                </div>
                {list.changePermitted && (
                  <div
                    role="group"
                    aria-label={`Access for ${pool.name}`}
                    className="flex flex-wrap gap-2"
                  >
                    <ActionForm
                      id={`shared-token-${pool.id}`}
                      action={setPoolAccessAction.bind(
                        null,
                        tenantId,
                        companyId,
                        pool.id,
                        list.accessVersion,
                        {
                          sharedTokenJobs: !list.sharedTokenJobs,
                          enrollmentOpen: list.enrollmentOpen,
                        },
                      )}
                      submit={
                        list.sharedTokenJobs
                          ? 'Turn off shared token for jobs'
                          : 'Allow shared token for jobs'
                      }
                      confirmSubmit="Turn off shared token for jobs"
                      pending="Saving…"
                      destructive={list.sharedTokenJobs}
                      fields={[]}
                    />
                    <ActionForm
                      id={`enrollment-${pool.id}`}
                      action={setPoolAccessAction.bind(
                        null,
                        tenantId,
                        companyId,
                        pool.id,
                        list.accessVersion,
                        {
                          sharedTokenJobs: list.sharedTokenJobs,
                          enrollmentOpen: !list.enrollmentOpen,
                        },
                      )}
                      submit={list.enrollmentOpen ? 'Close enrollment' : 'Open enrollment'}
                      pending="Saving…"
                      secondary
                      fields={[]}
                    />
                  </div>
                )}
              </div>
              {list.items.length === 0 ? (
                <p className="m-0 px-4 text-muted-foreground">
                  No installation has enrolled. Workers of release 1.5.0 or later enroll on their
                  first start; older workers use the shared pool token.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Installation</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="max-lg:hidden">Last seen</TableHead>
                      <TableHead className="max-lg:hidden">Credential expires</TableHead>
                      <TableHead className={`max-sm:hidden ${list.changePermitted ? '' : 'pr-4'}`}>
                        Leases held
                      </TableHead>
                      {list.changePermitted && (
                        <TableHead className="pr-4">
                          <span className="sr-only">Actions</span>
                        </TableHead>
                      )}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {list.items.map((i) => (
                      <TableRow key={i.id}>
                        <TableCell className="pl-4 whitespace-normal">
                          <Mono>{shortId(i.id)}</Mono>
                          <span className="block whitespace-nowrap text-muted-foreground max-sm:hidden">
                            <Mono>{i.keyFingerprint}</Mono>
                          </span>
                          <span className="block whitespace-nowrap text-muted-foreground max-sm:hidden">
                            <Mono>{i.lastVersion ?? i.enrolledVersion}</Mono>
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-normal">
                          {i.status === 'active' ? (
                            <StatusBadge
                              status={i.online ? 'healthy' : 'offline'}
                              text={i.online ? 'Online' : 'Offline'}
                            />
                          ) : (
                            <>
                              <StatusBadge status="revoked" text="Revoked" />
                              {i.revokedAt && (
                                <span className="block tabular-nums text-muted-foreground">
                                  {when(i.revokedAt)}
                                </span>
                              )}
                            </>
                          )}
                        </TableCell>
                        <TableCell className="max-lg:hidden">
                          {i.lastSeenAt ? (
                            <span className="tabular-nums">{when(i.lastSeenAt)}</span>
                          ) : (
                            <span className="text-muted-foreground">Never</span>
                          )}
                        </TableCell>
                        <TableCell className="max-lg:hidden">
                          {i.status !== 'active' ? (
                            <span className="text-muted-foreground">Stopped by revocation</span>
                          ) : i.credentialExpiresAt ? (
                            <span className="tabular-nums">{when(i.credentialExpiresAt)}</span>
                          ) : (
                            <span className="text-muted-foreground">None</span>
                          )}
                        </TableCell>
                        <TableCell
                          className={`whitespace-normal max-sm:hidden ${list.changePermitted ? '' : 'pr-4'}`}
                        >
                          {i.heldLeases.length === 0 ? (
                            <span className="text-muted-foreground">None</span>
                          ) : (
                            i.heldLeases.map((l) => (
                              <span key={l.jobId} className="block">
                                Job <Mono>{l.jobId.slice(0, 8)}</Mono>{' '}
                                {i.status === 'revoked' ? 'runs out' : 'until'}{' '}
                                <span className="tabular-nums">{when(l.leaseExpiresAt)}</span>
                              </span>
                            ))
                          )}
                        </TableCell>
                        {list.changePermitted && (
                          <TableCell className="pr-4">
                            {i.status === 'active' && (
                              <div
                                role="group"
                                aria-label={`Revoke installation ${shortId(i.id)}`}
                                className="flex justify-end"
                              >
                                <ActionForm
                                  id={`revoke-installation-${i.id}`}
                                  action={revokeInstallationAction.bind(
                                    null,
                                    tenantId,
                                    companyId,
                                    pool.id,
                                    i.id,
                                    shortId(i.id),
                                    i.version,
                                  )}
                                  submit={
                                    <span>
                                      Revoke
                                      <span className="max-lg:sr-only"> this installation</span>
                                      <span className="sr-only">{` ${shortId(i.id)}`}</span>
                                    </span>
                                  }
                                  confirmSubmit="Revoke this installation"
                                  pending="Revoking…"
                                  destructive
                                  fields={[]}
                                />
                              </div>
                            )}
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {list.recentLeases.length > 0 && (
                <details className="px-4">
                  <summary className="cursor-pointer text-sm">
                    Who held the {list.recentLeases.length} most recent leases
                  </summary>
                  <ul className="m-0 mt-2 list-none p-0 text-sm">
                    {list.recentLeases.map((l) => (
                      <li key={`${l.jobId}-${l.attempt}`}>
                        Job <Mono>{l.jobId.slice(0, 8)}</Mono> attempt {l.attempt},{' '}
                        <span className="tabular-nums">{when(l.leasedAt)}</span>:{' '}
                        {l.installationId ? (
                          <>
                            installation <Mono>{shortId(l.installationId)}</Mono>
                          </>
                        ) : (
                          <span className="text-muted-foreground">{HOLDER[l.holder]}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          );
        })}
      </ul>
      <p className="m-0 border-t px-4 py-3 text-muted-foreground">
        Each installation enrolls once with the pool token and its own key, then signs in with
        credentials that last 15 minutes. Revoking one stops it at once; the others keep working.
        Once every machine enrolled, turn off the shared token for jobs, then close enrollment so a
        revoked machine cannot come back with a new key.
      </p>
    </Section>
  );
}
