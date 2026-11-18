import Link from 'next/link';
import type { ReactNode } from 'react';
import { CompanyPage } from '@aicos/contracts';
import { TopBar, label } from '@/components/chrome';
import { RailLinks } from '@/components/rail';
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
      <div className="workbench">
        <div className="rail">
          <nav aria-label="Workspace">
            <h2>
              <Link href={`/t/${tenantId}/approvals`}>Approvals</Link>
            </h2>
            <h2>
              <Link href={`/t/${tenantId}/operations`}>Operations</Link>
            </h2>
          </nav>
          <nav aria-label="Companies">
            <h2>
              <Link href={`/t/${tenantId}`}>Companies</Link>
            </h2>
            {companies.items.length === 0 ? (
              <p className="empty">None yet.</p>
            ) : (
              <RailLinks tenantId={tenantId} companies={companies.items} />
            )}
            {companies.nextCursor && (
              <p className="more">
                <Link href={`/t/${tenantId}`}>All companies</Link>
              </p>
            )}
          </nav>
        </div>
        <main id="main" className="main">
          {children}
        </main>
      </div>
    </>
  );
}
