import Link from 'next/link';
import { notFound } from 'next/navigation';
import { randomUUID } from 'node:crypto';
import { ApplicationPage, Company, ProductPage, Project, ProjectPage } from '@aicos/contracts';
import { label } from '@/components/chrome';
import { Section } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { ListPane } from '@/components/list-pane';
import { ActionForm } from '@/components/action-form';
import { SLUG_HELP, SLUG_PATTERN } from '@/components/fields';
import { registerProjectApplicationAction } from '@/app/catalog-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Register an application' };

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0158: register an application for the project a first-deliverable checklist named. The
 * project is read directly (however many projects the company has) and must be one of this
 * company's. A link without a project offers a picker. Submitting returns to that
 * project's checklist; the API rechecks the project and the caller's permission. What the project
 * already owns is listed, because a teammate may have registered one meanwhile and a project may
 * own several applications.
 */
export default async function RegisterProjectApplication({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ project?: string | string[]; cursor?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { project: asked, cursor } = await searchParams;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  if (asked === undefined || asked === '') {
    const portfolio = `/t/${tenantId}/c/${companyId}/portfolio`;
    const query = new URLSearchParams({ limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const [company, projects] = await Promise.all([
      api(Company, `/v1/companies/${c}`, t).then(must),
      api(ProjectPage, `/v1/companies/${c}/projects?${query}`, t).then(must),
    ]);
    const items = projects.items
      .filter((project) => project.status !== 'archived')
      .map((project) => ({
        id: project.id,
        title: project.name,
        href: `${portfolio}/register?project=${project.id}`,
      }));
    return (
      <>
        <SectionTitle
          tenantId={tenantId}
          companyId={companyId}
          companyName={company.name}
          title="Register an application"
          lede="Choose the project that will own the application."
        />
        <Section id="projects-h" title="Choose a project">
          {items.length > 0 ? (
            <div className="[&_.list-pane]:m-0 [&_.list-pane]:block [&_.list-pane]:min-h-0">
              <ListPane
                label="Choose an owning project"
                title="Portfolio"
                href={portfolio}
                groups={[{ name: 'Projects', items }]}
              />
            </div>
          ) : (
            <p className="m-0 px-4 py-4 text-muted-foreground">
              {projects.nextCursor || cursor
                ? 'No available projects on this page.'
                : 'No projects are available for registration.'}{' '}
              <Link href={portfolio}>Back to Portfolio</Link>
            </p>
          )}
          {projects.nextCursor && (
            <p className="m-0 px-4 py-3">
              <Link
                href={`${portfolio}/register?cursor=${encodeURIComponent(projects.nextCursor)}`}
              >
                More projects
              </Link>
            </p>
          )}
        </Section>
      </>
    );
  }
  if (typeof asked !== 'string' || !UUID.test(asked)) notFound();
  const [tenant, company, project] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(Project, `/v1/projects/${encodeURIComponent(asked)}`, t).then(must),
  ]);
  // A project of another company is not this company's to name.
  if (project.companyId !== company.id) notFound();
  const [products, owned] = await Promise.all([
    api(ProductPage, `/v1/companies/${c}/products?limit=100`, t).then(must),
    api(
      ApplicationPage,
      `/v1/companies/${c}/applications?${new URLSearchParams({ project: project.id, limit: '100' })}`,
      t,
    ).then(must),
  ]);
  const write = canCreateProjects(tenant.role);
  const checklist = `/t/${tenantId}/p/${project.id}?tab=tasks#setup-h`;
  const ownedNames = owned.items.map((a) => a.name);
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Register an application"
        lede={
          <>
            For <span className="font-medium text-foreground">{project.name}</span> in{' '}
            {company.name}. When it is registered you return to{' '}
            <Link href={checklist}>the project’s first-deliverable checklist</Link>.
          </>
        }
        readOnly={
          write ? undefined : 'Read-only: owners, admins and members register applications.'
        }
      />

      <div className="grid gap-5">
        {owned.items.length > 0 && (
          <p className="notice m-0" role="status">
            {project.name} already owns{' '}
            {owned.items.map((a, i) => (
              <span key={a.id}>
                {i > 0 && (i === owned.items.length - 1 ? ' and ' : ', ')}
                <Link href={`/t/${tenantId}/a/${a.id}`}>{a.name}</Link>
              </span>
            ))}
            {owned.nextCursor ? ' and more' : ''}. A project may own several applications; register
            another only if it is a separate one.
          </p>
        )}

        <Section id="register-h" title="Application">
          <div className="px-4 py-4">
            {!write ? (
              <p className="m-0 text-muted-foreground">
                Owners, admins and members register applications.{' '}
                <Link href={checklist}>Back to the checklist</Link>.
              </p>
            ) : products.items.length === 0 ? (
              <p className="m-0 text-muted-foreground">
                An application belongs to a product. Add one on the{' '}
                <Link href={`/t/${tenantId}/c/${companyId}/portfolio#products-h`}>Portfolio</Link>{' '}
                first, then come back.
              </p>
            ) : (
              <div className="grid max-w-xl gap-3">
                <dl className="kv m-0">
                  <dt>Owning project</dt>
                  <dd>{project.name}</dd>
                </dl>
                <ActionForm
                  id="register-application"
                  action={registerProjectApplicationAction.bind(
                    null,
                    tenantId,
                    companyId,
                    project.id,
                  )}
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
                      options: [
                        ...(products.items.length > 1
                          ? [{ value: '', label: 'Choose a product' }]
                          : []),
                        ...products.items.map((p) => ({ value: p.id, label: p.name })),
                      ],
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
                {ownedNames.length === 0 && (
                  <p className="m-0 text-[13px] text-muted-foreground">
                    Started somewhere else? The{' '}
                    <Link href={`/t/${tenantId}/c/${companyId}/portfolio`}>Portfolio</Link>{' '}
                    registers an application for any project.
                  </p>
                )}
              </div>
            )}
          </div>
        </Section>
      </div>
    </>
  );
}
