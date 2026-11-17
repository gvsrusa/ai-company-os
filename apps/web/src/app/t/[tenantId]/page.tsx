import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { CompanyPage } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { CreateCompanyForm } from '@/components/forms';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';

export const dynamic = 'force-dynamic';

export default async function TenantPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { tenantId } = await params;
  const { cursor } = await searchParams;
  const q = new URLSearchParams({ limit: '25' });
  if (cursor) q.set('cursor', cursor);
  const [tenant, page] = await Promise.all([
    loadTenant(tenantId),
    api(CompanyPage, `/v1/tenants/${encodeURIComponent(tenantId)}/companies?${q}`).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  return (
    <>
      <h1>{tenant.name}</h1>
      <p className="hint">Companies in this organization. Each company owns its projects.</p>
      <section className="section" aria-labelledby="companies-h">
        <h2 id="companies-h">Companies</h2>
        {page.items.length === 0 ? (
          <p className="empty">
            {manage
              ? 'No companies yet. Create the first one below.'
              : 'No companies yet. An owner or admin can create one.'}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">URL name</th>
                  <th scope="col">Status</th>
                  <th scope="col">Version</th>
                  <th scope="col">Last changed</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link href={`/t/${tenantId}/c/${c.id}`}>{c.name}</Link>
                    </td>
                    <td className="slug">{c.slug}</td>
                    <td>{label(c.status)}</td>
                    <td>{c.version}</td>
                    <td>{when(c.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {(cursor || page.nextCursor) && (
          <p>
            {cursor && <Link href={`/t/${tenantId}`}>First page</Link>}
            {cursor && page.nextCursor && ' '}
            {page.nextCursor && (
              <Link href={`/t/${tenantId}?cursor=${encodeURIComponent(page.nextCursor)}`}>
                Next page
              </Link>
            )}
          </p>
        )}
      </section>
      {manage ? (
        <section className="section" aria-labelledby="new-company-h">
          <h2 id="new-company-h">New company</h2>
          <CreateCompanyForm tenantId={tenantId} idempotencyKey={randomUUID()} />
        </section>
      ) : null}
    </>
  );
}
