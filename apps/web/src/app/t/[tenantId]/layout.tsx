import type { ReactNode } from 'react';
import { cookies } from 'next/headers';
import { WorkspaceBar } from '@/components/workspace-bar';
import { ApprovalList, CompanyPage } from '@aicos/contracts';
import { label } from '@/components/chrome';
import { RailNav, RailProvider } from '@/components/rail';
import { ListKeys, TabBar } from '@/components/panes-client';
import { api } from '@/server/api';
import { loadTenant, must, sessionName } from '@/server/data';

/** Signed-in shell: sidebar + content (docs/design/visual-refresh.md). No top bar. */
export default async function TenantLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ tenantId: string }>;
}) {
  const { tenantId } = await params;
  const t = encodeURIComponent(tenantId);
  const [tenant, name, companies, approvals] = await Promise.all([
    loadTenant(tenantId),
    sessionName(),
    api(CompanyPage, `/v1/tenants/${t}/companies?limit=50`).then(must),
    api(ApprovalList, `/v1/tenants/${t}/approvals`, { tenantId }).then(must),
  ]);
  const collapsed = (await cookies()).get('aicos_rail')?.value === 'collapsed';
  return (
    <RailProvider>
      <div className="workbench" data-rail-collapsed={collapsed || undefined}>
        <div className="rail" id="workspace-navigation">
          <RailNav
            tenantId={tenantId}
            tenantName={tenant.name}
            role={label(tenant.role)}
            userName={name}
            waiting={approvals.items.filter((a) => a.canDecide).length}
            companies={companies.items}
          />
        </div>
        <main id="main" className="main" tabIndex={-1}>
          <WorkspaceBar key={tenantId} tenantId={tenantId} collapsed={collapsed} />
          <div className="main-inner">{children}</div>
        </main>
        <TabBar tenantId={tenantId} waiting={approvals.items.filter((a) => a.canDecide).length} />
        <ListKeys />
      </div>
    </RailProvider>
  );
}
