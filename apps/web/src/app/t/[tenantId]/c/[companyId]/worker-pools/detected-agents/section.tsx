import Link from 'next/link';
import {
  CLI_PROBE_NAMES,
  InstallationCliInventory,
  WorkerInstallationList,
  type WorkerPool,
} from '@aicos/contracts';
import type { z } from 'zod';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';
import { availability, detectedHref, detectedNow } from './states';

const LEDE =
  'Allowlisted, metadata-only probes on enrolled installations report which CLI agents are installed. Detection only reports what is installed: an agent runs only when it is certified and eligible now, and detection alone never enables launch.';

/**
 * Cowork 11 / ADR-0220: the CLI agents each enrolled installation of an active pool detected,
 * one line per installation with a link to its record. Owners and admins only; everyone else is
 * told so (the API refuses them too).
 */
export async function DetectedAgentsSection({
  tenantId,
  companyId,
  pools,
  manage,
}: {
  tenantId: string;
  companyId: string;
  pools: z.infer<typeof WorkerPool>[];
  manage: boolean;
}) {
  const active = pools.filter((p) => p.status === 'active');
  if (active.length === 0) return null;
  if (!manage)
    return (
      <Section id="detected-agents-h" title="Detected agents">
        <p className="notice m-0 mx-4">
          Read-only: detected agents are shown to owners and admins only.
        </p>
      </Section>
    );
  const t = { tenantId };
  const lists = await Promise.all(
    active.map(async (pool) => {
      const list = await api(
        WorkerInstallationList,
        `/v1/worker-pools/${encodeURIComponent(pool.id)}/installations`,
        t,
      );
      const items = list.ok ? list.data.items : [];
      const reads = await Promise.all(
        items
          .filter((i) => i.status === 'active')
          .map(async (i) => ({
            installation: i,
            read: await api(
              InstallationCliInventory,
              `/v1/worker-pools/${encodeURIComponent(pool.id)}/installations/${encodeURIComponent(i.id)}/cli-inventory`,
              t,
            ),
          })),
      );
      return { pool, ok: list.ok, reads, revoked: items.filter((i) => i.status !== 'active') };
    }),
  );
  const none = lists.every((l) => l.ok && l.reads.length === 0 && l.revoked.length === 0);
  return (
    <Section id="detected-agents-h" title="Detected agents">
      <p className="m-0 mb-3 max-w-[72ch] px-4 text-muted-foreground">{LEDE}</p>
      {none ? (
        <p className="m-0 px-4 text-muted-foreground">
          No installation is enrolled, so nothing has been probed. Probes cover{' '}
          {Object.values(CLI_PROBE_NAMES).join(', ')}.
        </p>
      ) : (
        <ul className="m-0 list-none divide-y p-0">
          {lists.map(({ pool, ok, reads, revoked }) => (
            <li key={pool.id} className="grid gap-2 py-3">
              <h3 className="m-0 px-4 text-base font-medium">{pool.name}</h3>
              {!ok ? (
                <p className="notice error m-0 mx-4" role="alert">
                  This pool’s installations could not be read; nothing is shown as detected.
                </p>
              ) : reads.length === 0 ? (
                <p className="m-0 px-4 text-muted-foreground">No active installation.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Installation</TableHead>
                      <TableHead>Inventory</TableHead>
                      <TableHead className="max-md:hidden">Detected now</TableHead>
                      <TableHead className="max-lg:hidden">Last report</TableHead>
                      <TableHead className="pr-4">
                        <span className="sr-only">Record</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {reads.map(({ installation: i, read }) => {
                      const inv = read.ok ? read.data : null;
                      const state = inv
                        ? availability(inv)
                        : { text: 'Unavailable', badge: 'failed' };
                      const found = inv ? detectedNow(inv) : [];
                      return (
                        <TableRow key={i.id}>
                          <TableCell className="pl-4">
                            <Mono>{i.id.slice(0, 8)}</Mono>
                          </TableCell>
                          <TableCell>
                            <StatusBadge status={state.badge} text={state.text} />
                          </TableCell>
                          <TableCell className="whitespace-normal max-md:hidden">
                            {found.length ? (
                              found.join(', ')
                            ) : (
                              <span className="text-muted-foreground">None</span>
                            )}
                          </TableCell>
                          <TableCell className="max-lg:hidden">
                            {inv?.latestReport ? (
                              <span className="tabular-nums">
                                {when(inv.latestReport.receivedAt)}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">Never</span>
                            )}
                          </TableCell>
                          <TableCell className="pr-4 text-right">
                            <Link href={detectedHref(tenantId, companyId, pool.id, i.id)}>
                              Detected agents
                              <span className="sr-only"> on installation {i.id.slice(0, 8)}</span>
                            </Link>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
              {revoked.length > 0 && (
                <p className="m-0 px-4 text-[13px] text-muted-foreground">
                  Revoked installations keep what they last reported:{' '}
                  {revoked.slice(0, 10).map((i, n) => (
                    <span key={i.id}>
                      {n > 0 && ', '}
                      <Link href={detectedHref(tenantId, companyId, pool.id, i.id)}>
                        <Mono>{i.id.slice(0, 8)}</Mono>
                      </Link>
                    </span>
                  ))}
                  {revoked.length > 10 && ` and ${revoked.length - 10} more`}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
