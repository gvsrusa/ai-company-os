import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Company, DesignSystemList } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { createDesignSystemAction } from '@/app/design-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Design systems' };

export const dynamic = 'force-dynamic';

/** DES-005: the company's design systems; versions and reuse are on each system's page. */
export default async function DesignSystemsPage({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, systems] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(DesignSystemList, `/v1/companies/${c}/design-systems`, t).then(must),
  ]);
  const write = canCreateProjects(tenant.role);
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Design systems"
      />
      <section className="section" aria-labelledby="ds-list-h">
        <h2 id="ds-list-h">Design systems</h2>
        <p className="hint">
          Versioned design tokens and components. Projects adopt a version; their design briefs
          render concepts and implementation reviews with its tokens.
        </p>
        {systems.items.length === 0 ? (
          <p className="empty">No design systems yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Latest version</th>
                  <th scope="col">Created</th>
                </tr>
              </thead>
              <tbody>
                {systems.items.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <Link href={`/t/${tenantId}/ds/${s.id}`}>{s.name}</Link>
                    </td>
                    <td>{s.latestVersion ?? 'None published'}</td>
                    <td>{when(s.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {write && (
        <section className="section" aria-labelledby="ds-new-h">
          <h2 id="ds-new-h">New design system</h2>
          <ActionForm
            id="ds-new"
            action={createDesignSystemAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Create design system"
            pending="Creating…"
            fields={[
              {
                kind: 'text',
                name: 'name',
                label: 'Design system name',
                required: true,
                maxLength: 200,
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
