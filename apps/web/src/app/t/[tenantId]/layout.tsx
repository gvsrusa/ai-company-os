import type { ReactNode } from 'react';
import { CompanyPage } from '@aicos/contracts';
import { TopBar, label } from '@/components/chrome';
import { RailNav, RailProvider } from '@/components/rail';
import { api } from '@/server/api';
import { loadTenant, must, sessionName } from '@/server/data';

export default async function TenantLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ tenantId: string }>;
}) {
  const { tenantId } = await params;
  const [tenant, name, companies] = await Promise.all([
    loadTenant(tenantId),
    sessionName(),
    api(CompanyPage, `/v1/tenants/${encodeURIComponent(tenantId)}/companies?limit=50`).then(must),
  ]);
  return (
    <>
      <TopBar userName={name} tenantName={tenant.name} role={label(tenant.role)} />
      <RailProvider>
        <div className="workbench">
          <div className="rail">
            <RailNav tenantId={tenantId} companies={companies.items} />
          </div>
          <main id="main" className="main">
            {children}
          </main>
        </div>
      </RailProvider>
    </>
  );
}
