import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import type { Department } from '@aicos/contracts';
import {
  ApprovalList,
  Company,
  DepartmentList,
  ObjectiveList,
  ProjectPage,
  ProjectStatus,
} from '@aicos/contracts';
import { Building2, FolderOpen, Pencil, Plus } from 'lucide-react';
import { ago } from '@/components/chrome';
import { ListPages, Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Waiting } from '@/components/approvals';
import { ActionForm } from '@/components/action-form';
import { CreateProjectForm, EditCompanyForm } from '@/components/forms';
import { personFields, personLabel } from '@/components/person';
import {
  createDepartmentAction,
  createObjectiveAction,
  updateDepartmentAction,
} from '@/app/work-actions';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the company's name; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}): Promise<Metadata> {
  const { tenantId, companyId } = await params;
  // ponytail: a second read of the company per request; share it with the page if it shows up
  // in timings.
  const r = await api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, { tenantId });
  return { title: r.ok ? r.data.name : 'Company' };
}

type Dept = z.infer<typeof Department>;

export const dynamic = 'force-dynamic';

export default async function CompanyRecord({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { cursor } = await searchParams;
  const query = new URLSearchParams({ limit: '100' });
  if (cursor) query.set('cursor', cursor);
  const c = encodeURIComponent(companyId);
  const [tenant, company, projects, departments, objectives, people, approvals] = await Promise.all(
    [
      loadTenant(tenantId),
      api(Company, `/v1/companies/${c}`, { tenantId }).then(must),
      api(ProjectPage, `/v1/companies/${c}/projects?${query}`, { tenantId }).then(must),
      api(DepartmentList, `/v1/companies/${c}/departments`, { tenantId }).then(must),
      api(ObjectiveList, `/v1/companies/${c}/objectives`, { tenantId }).then(must),
      loadPeople(tenantId),
      api(ApprovalList, `/v1/tenants/${encodeURIComponent(tenantId)}/approvals`, { tenantId }).then(
        must,
      ),
    ],
  );
  const write = canCreateProjects(tenant.role);
  const manage = canManageCompanies(tenant.role);
  const paged = Boolean(cursor || projects.nextCursor);
  const empty = !cursor && projects.items.length === 0;
  const yours = approvals.items.filter((a) => a.canDecide && a.companyId === companyId);
  // Objectives in order, each with this page's projects; the unlinked group only when it has any.
  const known = new Set(objectives.items.map((o) => o.id));
  const groups = [
    ...objectives.items
      .map((o) => ({
        key: o.id,
        objective: o,
        items: projects.items.filter((p) => p.objectiveId === o.id),
      }))
      .filter((g) => !paged || g.items.length > 0),
    {
      key: 'none',
      objective: null,
      items: projects.items.filter((p) => !p.objectiveId || !known.has(p.objectiveId)),
    },
  ].filter((g) => g.objective || g.items.length > 0);
  const newObjective = write && (
    <FormOverlay
      trigger={
        <>
          <Plus aria-hidden="true" />
          New objective
        </>
      }
      size="sm"
      title="New objective"
    >
      <ActionForm
        id="objective"
        action={createObjectiveAction.bind(null, tenantId, companyId)}
        idempotencyKey={randomUUID()}
        submit="Create objective"
        pending="Creating…"
        fields={[
          { kind: 'text', name: 'title', label: 'Objective title', required: true, maxLength: 300 },
          {
            kind: 'textarea',
            name: 'description',
            label: 'What success looks like',
            maxLength: 5000,
          },
          {
            kind: 'text',
            name: 'targetDate',
            label: 'Objective target date',
            help: 'Optional, as YYYY-MM-DD.',
            pattern: '\\d{4}-\\d{2}-\\d{2}',
            maxLength: 10,
          },
        ]}
      />
    </FormOverlay>
  );
  const depts = departments.items;
  const parentOptions = (except?: string) => [
    { value: '', label: 'None (top level)' },
    ...depts.filter((d) => d.id !== except).map((d) => ({ value: d.id, label: d.name })),
  ];
  /** Departments as a nested list, children under their parent (ORG-002). */
  const tree = (parent: string | null): ReactNode => {
    const level = depts.filter((d) => d.parentDepartmentId === parent);
    if (level.length === 0) return null;
    return (
      <ul className="dept-tree">
        {level.map((d: Dept) => (
          <li key={d.id}>
            <div className="dept-row">
              <strong>{d.name}</strong>
              <span className="meta">
                {d.managerUserId
                  ? `Manager: ${personLabel(d.managerUserId, people)}`
                  : 'No manager'}
              </span>
            </div>
            {write && (
              <FormOverlay
                trigger={
                  <>
                    Edit<span className="sr-only"> {d.name}</span>
                  </>
                }
                variant="ghost"
                size="sm"
                title={`Edit ${d.name}`}
              >
                <ActionForm
                  id={`dept-${d.id}`}
                  action={updateDepartmentAction.bind(null, tenantId, companyId, d.id, d.version)}
                  submit="Save department"
                  pending="Saving…"
                  fields={[
                    {
                      kind: 'text',
                      name: 'name',
                      label: 'Department name',
                      required: true,
                      maxLength: 200,
                      defaultValue: d.name,
                    },
                    {
                      kind: 'select',
                      name: 'parentDepartmentId',
                      label: 'Part of',
                      defaultValue: d.parentDepartmentId ?? '',
                      options: parentOptions(d.id),
                    },
                    ...personFields('managerUserId', 'Manager', people, d.managerUserId, {
                      noneLabel: 'No manager',
                    }),
                  ]}
                />
              </FormOverlay>
            )}
            {tree(d.id)}
          </li>
        ))}
      </ul>
    );
  };
  const newProject = (text: string) => (
    <FormOverlay
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
        </>
      }
      variant="default"
      title={empty ? 'Create the first project' : 'New project'}
      description={`Created in ${company.name}.`}
    >
      <CreateProjectForm
        tenantId={tenantId}
        companyId={companyId}
        idempotencyKey={randomUUID()}
        objectives={objectives.items}
      />
    </FormOverlay>
  );
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> › <span>{company.name}</span>
      </nav>
      <PageHead
        title={company.name}
        icon={<Building2 />}
        meta={
          <>
            <StatusBadge status={company.status} />
            <span title="Record version. Edits must start from the latest version.">
              <Mono>v{company.version}</Mono>
            </span>
            <span>Changed {ago(company.updatedAt)}</span>
          </>
        }
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write && (
            <>
              {manage && (
                <FormOverlay
                  trigger={
                    <>
                      <Pencil aria-hidden="true" />
                      Edit company
                    </>
                  }
                  title="Edit company"
                  description={`You are editing version ${company.version}. If someone saves first, you will see their changes before anything is overwritten.`}
                >
                  <EditCompanyForm
                    tenantId={tenantId}
                    companyId={companyId}
                    name={company.name}
                    status={company.status}
                    version={company.version}
                  />
                </FormOverlay>
              )}
              {!empty && newProject('New project')}
            </>
          )
        }
      />

      <Waiting tenantId={tenantId} items={yours} />

      {!empty && (
        <p className="mt-0 mb-4 text-muted-foreground" data-testid="project-status-line">
          Projects:{' '}
          {ProjectStatus.options.map((st, i) => (
            <span key={st} className="whitespace-nowrap">
              {i > 0 && ' · '}
              <strong className="text-foreground tabular-nums">
                {projects.items.filter((p) => p.status === st).length}
              </strong>{' '}
              {st}
            </span>
          ))}
          {paged && (
            <span className="whitespace-nowrap"> ({projects.items.length} on this page)</span>
          )}
        </p>
      )}

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <Section
          id="projects-h"
          title={empty ? 'Projects' : 'Projects by objective'}
          action={newObjective}
        >
          {empty && (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderOpen aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No projects yet</EmptyTitle>
                <EmptyDescription>
                  {write
                    ? 'A project holds the tasks your AI employees work on.'
                    : 'An owner, admin or member can create one.'}
                </EmptyDescription>
              </EmptyHeader>
              {write && <EmptyContent>{newProject('Create the first project')}</EmptyContent>}
            </Empty>
          )}
          {!empty && !projects.items.length ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No more projects on this page.</p>
          ) : (
            groups.map(({ key, objective, items }) => (
              <section
                key={key}
                aria-labelledby={`g-${key}`}
                className="border-b border-border last:border-b-0"
              >
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 bg-muted/50 px-4 py-2">
                  <h3 id={`g-${key}`} className="m-0 text-sm font-semibold">
                    {objective ? (
                      <Link
                        className="text-foreground no-underline hover:underline focus-visible:underline"
                        href={`/t/${tenantId}/o/${objective.id}`}
                      >
                        {objective.title}
                      </Link>
                    ) : (
                      'Not linked to an objective'
                    )}
                  </h3>
                  {objective && <StatusBadge status={objective.status} />}
                  <span className="whitespace-nowrap text-muted-foreground">
                    {[
                      objective &&
                        (objective.targetDate ? `Due ${objective.targetDate}` : 'No target date'),
                      items.length === 0
                        ? 'No projects'
                        : `${items.length} ${items.length === 1 ? 'project' : 'projects'}${paged ? ' on this page' : ''}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
                {items.length > 0 && (
                  <ul className="m-0 list-none divide-y divide-border border-t border-border p-0">
                    {items.map((p) => (
                      <li
                        key={p.id}
                        className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 py-1.5 pr-4 pl-4 sm:pl-8"
                      >
                        <Link
                          className="min-w-0 flex-[1_1_100%] font-medium text-foreground no-underline hover:underline focus-visible:underline sm:flex-[1_1_12rem]"
                          href={`/t/${tenantId}/p/${p.id}`}
                        >
                          {p.name}
                        </Link>
                        <span className="inline-flex items-center gap-2.5 whitespace-nowrap">
                          <StatusBadge status={p.status} />
                          <time
                            dateTime={p.updatedAt}
                            className="text-xs text-muted-foreground tabular-nums sm:min-w-[8.5rem] sm:text-right"
                          >
                            {ago(p.updatedAt)}
                          </time>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ))
          )}
          <ListPages
            label="Project pages"
            base={`/t/${tenantId}/c/${companyId}`}
            anchor="projects-h"
            cursor={cursor}
            nextCursor={projects.nextCursor}
          />
        </Section>

        <Section
          id="org-h"
          title="Departments"
          count={depts.length}
          action={
            write && (
              <FormOverlay
                trigger={
                  <>
                    <Plus aria-hidden="true" />
                    Add<span className="sr-only"> department</span>
                  </>
                }
                size="sm"
                title="New department"
              >
                <ActionForm
                  id="department"
                  action={createDepartmentAction.bind(null, tenantId, companyId)}
                  idempotencyKey={randomUUID()}
                  submit="Add department"
                  pending="Adding…"
                  fields={[
                    {
                      kind: 'text',
                      name: 'slug',
                      label: 'Department URL name',
                      required: true,
                      pattern: '[a-z0-9][a-z0-9-]{2,62}',
                      maxLength: 63,
                    },
                    {
                      kind: 'text',
                      name: 'name',
                      label: 'Department name',
                      required: true,
                      maxLength: 200,
                    },
                    {
                      kind: 'select',
                      name: 'parentDepartmentId',
                      label: 'Part of',
                      defaultValue: '',
                      options: parentOptions(),
                    },
                    ...personFields('managerUserId', 'Manager', people, null, {
                      noneLabel: 'No manager',
                    }),
                  ]}
                />
              </FormOverlay>
            )
          }
        >
          {depts.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No departments yet.</p>
          ) : (
            <div className="px-4 py-2">{tree(null)}</div>
          )}
        </Section>
      </div>
    </>
  );
}
