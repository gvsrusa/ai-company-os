import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Boxes, Plus } from 'lucide-react';
import {
  ApplicationPage,
  BlockerImpact,
  Company,
  ProductPage,
  ProjectPage,
  ReleaseOverviewPage,
  RunnableBlockers,
} from '@aicos/contracts';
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
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { SLUG_HELP, SLUG_PATTERN } from '@/components/fields';
import { createApplicationAction, createProductAction } from '@/app/catalog-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { ReleaseCell } from '@/components/portfolio-bits';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import { HoldingUp } from './holding-up';
import { findBlockersHref, RunnableBlockersSection } from './runnable-blockers';
import { buttonVariants } from '@/components/ui/button';
import type { Metadata } from 'next';
import { Paged } from '@/components/paged';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Portfolio' };

export const dynamic = 'force-dynamic';

/**
 * ADR-0165: "Find runnable blockers", read only when asked (`?blockers=1`); a continuation the API
 * refuses (another scan, an altered cursor) starts a fresh scan instead.
 */
async function loadRunnableBlockers(c: string, t: { tenantId: string }, cursor?: string) {
  const path = `/v1/companies/${encodeURIComponent(c)}/runnable-blockers`;
  if (cursor && cursor.length <= 4096) {
    const more = await api(RunnableBlockers, `${path}?cursor=${encodeURIComponent(cursor)}`, t);
    if (more.ok) return more;
  }
  return api(RunnableBlockers, path, t);
}

export default async function Portfolio({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ blockers?: string; blockersCursor?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const query = await searchParams;
  const t = { tenantId };
  const here = `/t/${tenantId}/c/${companyId}/portfolio`;
  const runnable =
    query.blockers === '1' ? await loadRunnableBlockers(companyId, t, query.blockersCursor) : null;
  const [tenant, company, products, apps, projects, releases, impact, people] = await Promise.all([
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
    // Same order and page size as the applications list, so every row has its release status.
    api(
      ReleaseOverviewPage,
      `/v1/companies/${encodeURIComponent(companyId)}/release-overview?limit=100`,
      t,
    ).then(must),
    api(BlockerImpact, `/v1/companies/${encodeURIComponent(companyId)}/blocker-impact`, t).then(
      must,
    ),
    loadPeople(tenantId),
  ]);
  const release = new Map(releases.items.map((r) => [r.applicationId, r]));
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
        <HoldingUp
          tenantId={tenantId}
          impact={impact}
          people={people}
          action={
            impact.items.some((i) => i.blocker.kind === 'task') && (
              <Link
                data-slot="button"
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
                href={findBlockersHref(here)}
              >
                Find runnable blockers
              </Link>
            )
          }
        />
        {runnable && (
          <RunnableBlockersSection
            base={`/t/${tenantId}`}
            here={here}
            found={runnable.ok ? runnable.data : null}
          />
        )}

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
            <Paged
              label="applications"
              head={
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Application</TableHead>
                    <TableHead className="max-sm:hidden">Product</TableHead>
                    <TableHead className="max-sm:hidden">Owning project</TableHead>
                    <TableHead className="max-sm:pr-4">Lifecycle</TableHead>
                    <TableHead className="max-sm:hidden">Staging</TableHead>
                    <TableHead className="max-sm:hidden max-lg:pr-4">Production</TableHead>
                    <TableHead className="pr-4 max-lg:hidden">Registered</TableHead>
                  </TableRow>
                </TableHeader>
              }
              rows={apps.items.map((a) => {
                const r = release.get(a.id);
                return {
                  key: a.id,
                  text: `${a.name} ${productName.get(a.productId) ?? ''} ${projectName.get(a.owningProjectId) ?? ''}`,
                  node: (
                    <TableRow key={a.id}>
                      <TableCell className="pl-4 font-semibold max-sm:whitespace-normal">
                        <Link href={`/t/${tenantId}/a/${a.id}`}>{a.name}</Link>
                        <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                          {productName.get(a.productId) ?? 'Unknown product'} ·{' '}
                          {projectName.get(a.owningProjectId) ?? 'Unknown project'}
                        </span>
                        {r && (
                          <span className="mt-1 grid gap-1 text-[13px] font-normal whitespace-normal sm:hidden">
                            <span className="flex flex-wrap items-start gap-x-2">
                              <span className="text-muted-foreground">Staging</span>
                              <ReleaseCell
                                tenantId={tenantId}
                                environment="Staging"
                                release={r.staging}
                              />
                            </span>
                            <span className="flex flex-wrap items-start gap-x-2">
                              <span className="text-muted-foreground">Production</span>
                              <ReleaseCell
                                tenantId={tenantId}
                                environment="Production"
                                release={r.production}
                              />
                            </span>
                          </span>
                        )}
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
                      {(['staging', 'production'] as const).map((env) => (
                        <TableCell
                          key={env}
                          className={`max-sm:hidden ${env === 'production' ? 'max-lg:pr-4' : ''}`}
                        >
                          {r ? (
                            <ReleaseCell
                              tenantId={tenantId}
                              environment={env === 'staging' ? 'Staging' : 'Production'}
                              release={r[env]}
                            />
                          ) : (
                            <span className="text-muted-foreground">Unknown</span>
                          )}
                        </TableCell>
                      ))}
                      <TableCell className="pr-4 max-lg:hidden">
                        <span className="tabular-nums">{when(a.createdAt)}</span>
                      </TableCell>
                    </TableRow>
                  ),
                };
              })}
            />
          )}
          {/* The empty state already says "add a product first"; don't say it twice. */}
          {write && !canRegister && (apps.items.length > 0 || products.items.length > 0) && (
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
              <Paged
                label="products"
                className="m-0 list-none divide-y p-0"
                rows={products.items.map((p) => ({
                  key: p.id,
                  text: p.name,
                  node: (
                    <li
                      key={p.id}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3"
                    >
                      <span className="font-semibold">{p.name}</span>
                      <StatusBadge status={p.lifecycle} text={label(p.lifecycle)} />
                      {p.description && (
                        <span className="basis-full text-muted-foreground">{p.description}</span>
                      )}
                    </li>
                  ),
                }))}
              />
            )}
          </Section>
        </div>
      </div>
    </>
  );
}
