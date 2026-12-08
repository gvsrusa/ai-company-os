import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { AgentList, ProjectPage } from '@aicos/contracts';
import { PageHead, Section } from '@/components/bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant } from '@/server/data';
import { RecurringEditor } from '../../recurring-editor';

export const metadata: Metadata = { title: 'Schedule recurring work' };
export const dynamic = 'force-dynamic';

const quiet = 'm-0 text-[13px] text-muted-foreground';

/** Cowork 19b (ADR-0231 addendum): preview and approve a recurring schedule. */
export default async function NewRecurring({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const tenant = await loadTenant(tenantId);
  const write = canCreateProjects(tenant.role);
  const [projects, agents] = write
    ? await Promise.all([
        api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t),
        api(AgentList, `/v1/companies/${c}/agents`, t),
      ])
    : [null, null];
  const open = projects?.ok ? projects.data.items.filter((p) => p.status !== 'archived') : [];
  const active = agents?.ok ? agents.data.items.filter((a) => a.status === 'active') : [];
  return (
    <>
      <p className={quiet}>
        <Link href={`/t/${tenantId}/c/${companyId}/routines`}>Routines</Link>
      </p>
      <PageHead
        title="Schedule recurring work"
        lede="Approve a schedule once: each instant it names starts at most one task, within the caps, until it ends, is paused or is cancelled."
        readOnly={
          write
            ? undefined
            : 'Read-only: approving a schedule needs an owner, admin or member role.'
        }
      />
      {write && (
        <Section id="recurring-new" title="Schedule">
          {!projects?.ok || !agents?.ok ? (
            <p className="notice m-0" role="alert">
              The projects and employees of this company could not be loaded:{' '}
              {(!projects?.ok ? projects?.problem.detail : undefined) ??
                (!agents?.ok ? agents?.problem.detail : undefined)}{' '}
              Reload the page to try again.
            </p>
          ) : open.length === 0 || active.length === 0 ? (
            <p className={quiet}>
              A schedule needs an open project and an active AI employee.{' '}
              <Link href={`/t/${tenantId}/c/${companyId}`}>Open the company overview</Link> to add
              them.
            </p>
          ) : (
            <RecurringEditor
              tenantId={tenantId}
              companyId={companyId}
              approvalKey={randomUUID()}
              projects={open.map((p) => ({ value: p.id, label: p.name }))}
              employees={active.map((a) => ({ value: a.id, label: `${a.name} (${a.roleTitle})` }))}
            />
          )}
        </Section>
      )}
    </>
  );
}
