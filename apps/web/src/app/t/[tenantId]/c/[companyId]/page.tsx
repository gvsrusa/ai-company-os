import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import type { Department } from '@aicos/contracts';
import { Company, DepartmentList, ObjectiveList, ProjectPage } from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { CompanyNav } from '@/components/catalog-bits';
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

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Company' };

type Dept = z.infer<typeof Department>;

export const dynamic = 'force-dynamic';

export default async function CompanyRecord({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const c = encodeURIComponent(companyId);
  const [tenant, company, projects, departments, objectives, people] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, { tenantId }).then(must),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, { tenantId }).then(must),
    api(DepartmentList, `/v1/companies/${c}/departments`, { tenantId }).then(must),
    api(ObjectiveList, `/v1/companies/${c}/objectives`, { tenantId }).then(must),
    loadPeople(tenantId),
  ]);
  const write = canCreateProjects(tenant.role);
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
      <ul>
        {level.map((d: Dept) => (
          <li key={d.id}>
            <strong>{d.name}</strong> <span className="slug">{d.slug}</span>
            {d.managerUserId
              ? `, managed by ${personLabel(d.managerUserId, people)}`
              : ', no manager'}
            {write && (
              <details>
                <summary>Edit {d.name}</summary>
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
              </details>
            )}
            {tree(d.id)}
          </li>
        ))}
      </ul>
    );
  };
  return (
    <>
      <CompanyNav tenantId={tenantId} companyId={companyId} current="record" />
      <div className="record-head">
        <div>
          <h1>{company.name}</h1>
          <p className="record-meta">
            URL name <strong>{company.slug}</strong>, status{' '}
            <strong>{label(company.status)}</strong>, last changed {when(company.updatedAt)}
          </p>
        </div>
        <VersionStamp version={company.version} />
      </div>

      <section className="section" aria-labelledby="objectives-h">
        <h2 id="objectives-h">Objectives</h2>
        {objectives.items.length === 0 ? (
          <p className="empty">No objectives yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Objective</th>
                  <th scope="col">Status</th>
                  <th scope="col">Owner</th>
                  <th scope="col">Target date</th>
                </tr>
              </thead>
              <tbody>
                {objectives.items.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <Link href={`/t/${tenantId}/o/${o.id}`}>{o.title}</Link>
                    </td>
                    <td>{label(o.status)}</td>
                    <td>{personLabel(o.ownerUserId, people)}</td>
                    <td>{o.targetDate ?? 'None'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {write && (
          <details>
            <summary>New objective</summary>
            <ActionForm
              id="objective"
              action={createObjectiveAction.bind(null, tenantId, companyId)}
              idempotencyKey={randomUUID()}
              submit="Create objective"
              pending="Creating…"
              fields={[
                {
                  kind: 'text',
                  name: 'title',
                  label: 'Objective title',
                  required: true,
                  maxLength: 300,
                },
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
          </details>
        )}
      </section>

      <section className="section" aria-labelledby="org-h">
        <h2 id="org-h">Departments</h2>
        {depts.length === 0 ? <p className="empty">No departments yet.</p> : tree(null)}
        {write && (
          <details>
            <summary>New department</summary>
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
          </details>
        )}
      </section>

      <section className="section" aria-labelledby="projects-h">
        <h2 id="projects-h">Projects</h2>
        {projects.items.length === 0 ? (
          <p className="empty">No projects in this company yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">URL name</th>
                  <th scope="col">Status</th>
                  <th scope="col">Created</th>
                </tr>
              </thead>
              <tbody>
                {projects.items.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link href={`/t/${tenantId}/p/${p.id}`}>{p.name}</Link>
                    </td>
                    <td className="slug">{p.slug}</td>
                    <td>{label(p.status)}</td>
                    <td>{when(p.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {canCreateProjects(tenant.role) && (
        <section className="section" aria-labelledby="new-project-h">
          <h2 id="new-project-h">New project</h2>
          <CreateProjectForm
            tenantId={tenantId}
            companyId={companyId}
            idempotencyKey={randomUUID()}
          />
        </section>
      )}

      {canManageCompanies(tenant.role) && (
        <section className="section" aria-labelledby="edit-h">
          <h2 id="edit-h">Edit company</h2>
          <p className="hint">
            You are editing version {company.version}. If someone saves first, you will see their
            changes before anything is overwritten.
          </p>
          <EditCompanyForm
            tenantId={tenantId}
            companyId={companyId}
            name={company.name}
            status={company.status}
            version={company.version}
          />
        </section>
      )}
    </>
  );
}
