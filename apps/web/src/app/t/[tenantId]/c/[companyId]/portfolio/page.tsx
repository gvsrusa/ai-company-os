import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { ApplicationPage, Company, ProductPage, ProjectPage } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { SLUG_HELP, SLUG_PATTERN } from '@/components/fields';
import { createApplicationAction, createProductAction } from '@/app/catalog-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Portfolio' };

export const dynamic = 'force-dynamic';

export default async function Portfolio({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const [tenant, company, products, apps, projects] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(ProductPage, `/v1/companies/${encodeURIComponent(companyId)}/products?limit=100`, t).then(
      must,
    ),
    api(
      ApplicationPage,
      `/v1/companies/${encodeURIComponent(companyId)}/applications?limit=100`,
      t,
    ).then(must),
    api(ProjectPage, `/v1/companies/${encodeURIComponent(companyId)}/projects?limit=100`, t).then(
      must,
    ),
  ]);
  const productName = new Map(products.items.map((p) => [p.id, p.name]));
  const projectName = new Map(projects.items.map((p) => [p.id, p.name]));
  const write = canCreateProjects(tenant.role);
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Portfolio"
      />
      <p className="hint">
        The products this company runs and the applications that make them up. Each application is
        owned by one project.
      </p>

      <section className="section" aria-labelledby="apps-h">
        <h2 id="apps-h">Applications</h2>
        {apps.items.length === 0 ? (
          <p className="empty">
            No applications registered yet.
            {products.items.length === 0
              ? ' Add a product first, then register its applications.'
              : ''}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Application</th>
                  <th scope="col">Product</th>
                  <th scope="col">Owning project</th>
                  <th scope="col">Lifecycle</th>
                  <th scope="col">Registered</th>
                </tr>
              </thead>
              <tbody>
                {apps.items.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <Link href={`/t/${tenantId}/a/${a.id}`}>{a.name}</Link>
                    </td>
                    <td>{productName.get(a.productId) ?? 'Unknown product'}</td>
                    <td>{projectName.get(a.owningProjectId) ?? 'Unknown project'}</td>
                    <td>{label(a.lifecycleState)}</td>
                    <td>{when(a.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="products-h" id="products">
        <h2 id="products-h">Products</h2>
        {products.items.length === 0 ? (
          <p className="empty">No products yet.</p>
        ) : (
          <ul>
            {products.items.map((p) => (
              <li key={p.id}>
                <strong>{p.name}</strong> ({label(p.lifecycle)})
                {p.description ? `: ${p.description}` : ''}
              </li>
            ))}
          </ul>
        )}
      </section>

      {write && (
        <div className="grid-2">
          <section className="section" aria-labelledby="new-product-h">
            <h2 id="new-product-h">New product</h2>
            <ActionForm
              id="product"
              action={createProductAction.bind(null, tenantId, companyId)}
              idempotencyKey={randomUUID()}
              submit="Add product"
              pending="Adding product…"
              fields={[
                {
                  kind: 'text',
                  name: 'name',
                  label: 'Product name',
                  required: true,
                  maxLength: 200,
                },
                {
                  kind: 'text',
                  name: 'slug',
                  label: 'URL name',
                  help: SLUG_HELP,
                  required: true,
                  pattern: SLUG_PATTERN,
                  maxLength: 63,
                },
                {
                  kind: 'select',
                  name: 'lifecycle',
                  label: 'Lifecycle',
                  defaultValue: 'building',
                  options: ['idea', 'building', 'live', 'maintained', 'retired'].map((v) => ({
                    value: v,
                    label: label(v),
                  })),
                },
                {
                  kind: 'textarea',
                  name: 'description',
                  label: 'Description',
                  help: 'Optional.',
                  maxLength: 2000,
                },
              ]}
            />
          </section>
          <section className="section" aria-labelledby="new-app-h">
            <h2 id="new-app-h">Register an application</h2>
            {products.items.length === 0 || projects.items.length === 0 ? (
              <p className="empty">
                An application needs a product and an owning project. Add{' '}
                {products.items.length === 0 ? 'a product' : 'a project on the company page'} first.
              </p>
            ) : (
              <ActionForm
                id="application"
                action={createApplicationAction.bind(null, tenantId, companyId)}
                idempotencyKey={randomUUID()}
                submit="Register application"
                pending="Registering…"
                fields={[
                  {
                    kind: 'text',
                    name: 'name',
                    label: 'Application name',
                    required: true,
                    maxLength: 200,
                  },
                  {
                    kind: 'text',
                    name: 'slug',
                    label: 'URL name',
                    help: SLUG_HELP,
                    required: true,
                    pattern: SLUG_PATTERN,
                    maxLength: 63,
                  },
                  {
                    kind: 'select',
                    name: 'productId',
                    label: 'Product',
                    options: products.items.map((p) => ({ value: p.id, label: p.name })),
                  },
                  {
                    kind: 'select',
                    name: 'owningProjectId',
                    label: 'Owning project',
                    options: projects.items.map((p) => ({ value: p.id, label: p.name })),
                  },
                  {
                    kind: 'select',
                    name: 'lifecycleState',
                    label: 'Lifecycle',
                    defaultValue: 'development',
                    options: ['planned', 'development', 'live', 'deprecated', 'retired'].map(
                      (v) => ({ value: v, label: label(v) }),
                    ),
                  },
                  {
                    kind: 'textarea',
                    name: 'description',
                    label: 'Description',
                    help: 'Optional.',
                    maxLength: 2000,
                  },
                ]}
              />
            )}
          </section>
        </div>
      )}
    </>
  );
}
