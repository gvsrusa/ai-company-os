import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Boxes, Plus } from 'lucide-react';
import { ApplicationPage, Company, ProductPage, ProjectPage } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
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
  // An application needs a product and an owning project to point at.
  const canRegister = products.items.length > 0 && projects.items.length > 0;
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Portfolio"
        lede="The products this company runs and the applications that make them up. Each application is owned by one project."
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write &&
          canRegister && (
            <FormOverlay
              kind="sheet"
              trigger={
                <>
                  <Plus aria-hidden="true" />
                  Register an application
                </>
              }
              variant="default"
              title="Register an application"
            >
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
            </FormOverlay>
          )
        }
      />

      <div className="grid gap-5">
        <Section id="apps-h" title="Applications" count={apps.items.length}>
          {apps.items.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Boxes aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No applications registered yet.</EmptyTitle>
                {products.items.length === 0 && (
                  <EmptyDescription>
                    Add a product first, then register its applications.
                  </EmptyDescription>
                )}
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Application</TableHead>
                  <TableHead className="max-sm:hidden">Product</TableHead>
                  <TableHead className="max-sm:hidden">Owning project</TableHead>
                  <TableHead className="max-sm:pr-4">Lifecycle</TableHead>
                  <TableHead className="pr-4 max-sm:hidden">Registered</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {apps.items.map((a) => (
                  <TableRow key={a.id}>
                    <TableCell className="pl-4 font-semibold max-sm:whitespace-normal">
                      <Link href={`/t/${tenantId}/a/${a.id}`}>{a.name}</Link>
                      <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                        {productName.get(a.productId) ?? 'Unknown product'} ·{' '}
                        {projectName.get(a.owningProjectId) ?? 'Unknown project'}
                      </span>
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {productName.get(a.productId) ?? 'Unknown product'}
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {projectName.get(a.owningProjectId) ?? 'Unknown project'}
                    </TableCell>
                    <TableCell className="max-sm:pr-4">
                      <StatusBadge status={a.lifecycleState} text={label(a.lifecycleState)} />
                    </TableCell>
                    <TableCell className="pr-4 max-sm:hidden">
                      <span className="tabular-nums">{when(a.createdAt)}</span>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {write && !canRegister && (
            <p className="m-0 border-t px-4 py-3 text-muted-foreground">
              An application needs a product and an owning project. Add{' '}
              {products.items.length === 0 ? 'a product' : 'a project on the company page'} first.
            </p>
          )}
        </Section>

        <div id="products">
          <Section
            id="products-h"
            title="Products"
            count={products.items.length}
            action={
              write && (
                <FormOverlay
                  trigger={
                    <>
                      <Plus aria-hidden="true" />
                      New product
                    </>
                  }
                  size="sm"
                  title="New product"
                >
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
                </FormOverlay>
              )
            }
          >
            {products.items.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">No products yet.</p>
            ) : (
              <ul className="m-0 list-none divide-y p-0">
                {products.items.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                    <span className="font-semibold">{p.name}</span>
                    <StatusBadge status={p.lifecycle} text={label(p.lifecycle)} />
                    {p.description && (
                      <span className="basis-full text-muted-foreground">{p.description}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      </div>
    </>
  );
}
