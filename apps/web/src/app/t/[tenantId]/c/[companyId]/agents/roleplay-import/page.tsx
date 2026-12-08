import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { Company, ExecutionPolicy } from '@aicos/contracts';
import { PageHead, Section } from '@/components/bits';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';
import { CardImporter } from './importer';

export const metadata: Metadata = { title: 'Import a character card' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 05c (ADR-0240): import a roleplay character card (PNG or JSON) as a new assistant. The
 * card is decoded on the server; the person sees every extracted field, the world entries and
 * what is not imported before anything is created. Owners and admins create the assistant.
 */
export default async function RoleplayImport({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const T = { tenantId };
  const c = encodeURIComponent(companyId);
  const base = `/t/${tenantId}/c/${companyId}`;
  const [tenant, company, policy] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, T).then(must),
    api(ExecutionPolicy, `/v1/companies/${c}/execution-policy`, T).catch((e: unknown) => {
      unstable_rethrow(e);
      return null;
    }),
  ]);
  const canPreview = canCreateProjects(tenant.role);
  const canImport = canManageCompanies(tenant.role);
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={base}>{company.name}</Link> › <Link href={`${base}/agents`}>AI employees</Link>{' '}
        › <span aria-current="page">Import a character card</span>
      </nav>
      <PageHead
        title="Import a character card"
        lede="Read a PNG or JSON character card and its world information, check exactly what would be imported, then create it as a new assistant. Extensions are never run, links are never fetched and credentials are never kept."
        readOnly={
          canPreview
            ? canImport
              ? undefined
              : 'You can preview cards; owners and admins create assistants.'
            : 'Read-only: auditors do not import cards.'
        }
      />
      {policy && !policy.ok && (
        <p className="notice error" role="alert">
          The execution policy could not be read: {policy.problem.detail}
        </p>
      )}
      <Section id="card-h" title="Card">
        {canPreview ? (
          <CardImporter
            tenantId={tenantId}
            companyId={companyId}
            canImport={canImport}
            routes={policy?.ok ? policy.data.allowedModelRoutes : []}
          />
        ) : (
          <p className="m-0 px-4 text-[13px] text-muted-foreground">
            Auditors can review assistants on{' '}
            <Link href={`${base}/agents/installed`}>Manage assistants</Link>.
          </p>
        )}
      </Section>
    </>
  );
}
