import type { ReactNode } from 'react';
import { cookies } from 'next/headers';
import { WorkspaceBar } from '@/components/workspace-bar';
import { ApprovalList, CompanyPage } from '@aicos/contracts';
import { label } from '@/components/chrome';
import { RailNav, RailProvider } from '@/components/rail';
import { ListKeys, TabBar } from '@/components/panes-client';
import { api } from '@/server/api';
import { loadTenant, must, sessionName } from '@/server/data';
import { AppearanceInitializer } from '@/components/appearance-initializer';
import { appearanceBootScript } from '@/components/appearance';
import { appearancePersonKey } from '@/server/appearance';

/** Signed-in shell: sidebar + content. No top bar. */
export default async function TenantLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ tenantId: string }>;
}) {
  const { tenantId } = await params;
  const t = encodeURIComponent(tenantId);
  const [tenant, name, companies, approvals, personKey] = await Promise.all([
    loadTenant(tenantId),
    sessionName(),
    api(CompanyPage, `/v1/tenants/${t}/companies?limit=50`).then(must),
    api(ApprovalList, `/v1/tenants/${t}/approvals`, { tenantId }).then(must),
    appearancePersonKey(),
  ]);
  const collapsed = (await cookies()).get('aicos_rail')?.value === 'collapsed';
  const bootScript = appearanceBootScript(personKey);
  return (
    <RailProvider>
      {bootScript && (
        <script id="aicos-appearance-boot" dangerouslySetInnerHTML={{ __html: bootScript }} />
      )}
      <AppearanceInitializer personKey={personKey} />
      <div className="workbench" data-rail-collapsed={collapsed || undefined}>
        {/* The rail is the shell's banner: organization identity, navigation and the signed-in
            person sit in a landmark, so no page content is outside one (axe "region"). */}
        <header className="rail" id="workspace-navigation">
          <RailNav
            tenantId={tenantId}
            tenantName={tenant.name}
            role={label(tenant.role)}
            userName={name}
            waiting={approvals.items.filter((a) => a.canDecide).length}
            companies={companies.items}
          />
        </header>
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
