import type { Metadata } from 'next';
import Link from 'next/link';
import { CompanyPage } from '@aicos/contracts';
import { label } from '@/components/chrome';
import { PageHead } from '@/components/bits';
import { api } from '@/server/api';
import { appearancePersonKey } from '@/server/appearance';
import { loadTenant, must, sessionName } from '@/server/data';
import { AppearanceEditor } from './appearance-editor';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Appearance' };

export const dynamic = 'force-dynamic';

/**
 * Appearance (Cowork slice 24): this person's colour mode, density and sidebar on this device.
 * Reads only what the signed-in shell already shows (organization, role, the person's name and
 * the companies they can open) to preview the choices on real records; writes nothing to the
 * API. The editor keeps choices in this browser only.
 */
export default async function AppearancePage({
  params,
}: {
  params: Promise<{ tenantId: string }>;
}) {
  const { tenantId } = await params;
  const [tenant, name, companies, personKey] = await Promise.all([
    loadTenant(tenantId),
    sessionName(),
    api(CompanyPage, `/v1/tenants/${encodeURIComponent(tenantId)}/companies?limit=5`).then(must),
    appearancePersonKey(),
  ]);
  return (
    <>
      <PageHead
        title="Appearance"
        meta={<span className="appearance-scope-label">On this device</span>}
        lede="These choices apply to you in this browser only. Other people and your other devices are unchanged."
      />
      <p className="appearance-subnav">
        <Link href={`/t/${encodeURIComponent(tenantId)}/settings/appearance/typography`}>
          Zoom and text size
        </Link>
      </p>
      <AppearanceEditor
        personKey={personKey}
        sample={{
          organization: tenant.name,
          role: label(tenant.role),
          person: name,
          companies: companies.items.map((c) => ({ id: c.id, name: c.name })),
        }}
      />
    </>
  );
}
