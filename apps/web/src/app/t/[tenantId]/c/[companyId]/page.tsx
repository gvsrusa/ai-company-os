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
} from '@aicos/contracts';
import { VersionStamp, ago, label } from '@/components/chrome';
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
  const [tenant, company, projects, departments, objectives, people, approvals] = await Promise.all(
    [
      loadTenant(tenantId),
      api(Company, `/v1/companies/${c}`, { tenantId }).then(must),
      api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, { tenantId }).then(must),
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
  const empty = projects.items.length === 0;
  const yours = approvals.items.filter((a) => a.canDecide && a.companyId === companyId);
  const objectiveTitle = new Map(objectives.items.map((o) => [o.id, o.title]));
  const projectsFor = (objectiveId: string) => {
    const n = projects.items.filter((p) => p.objectiveId === objectiveId).length;
    return n === 0 ? 'No projects' : `${n} ${n === 1 ? 'project' : 'projects'}`;
  };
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
              <details className="dept-edit">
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
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> › Companies
      </nav>
      <div className="record-head">
        <div>
          <h1>{company.name}</h1>
          <p className="record-meta">
            {label(company.status)} · <VersionStamp version={company.version} /> ·{' '}
            {manage ? (
              <a id="open-edit-company" href="#edit-company">
                Edit company
              </a>
            ) : (
              `Changed ${ago(company.updatedAt)}`
            )}
          </p>
        </div>
        {write && !empty && (
          <div className="head-actions">
            {/* Plain anchor: the form below is revealed by :target, no script needed. */}
            <a className="btn" id="open-new-project" href="#new-project">
              New project
            </a>
          </div>
        )}
        {!write && (
          <div className="head-actions">
            <p className="readonly-note">
              You have read-only access. Owners, admins and members make changes.
            </p>
          </div>
        )}
      </div>

      <Waiting tenantId={tenantId} items={yours} />

      {write && (
        <section
          className={`band composer${empty ? '' : ' on-demand'}`}
          id="new-project"
          tabIndex={-1}
          aria-labelledby="new-project-h"
        >
          <h2 id="new-project-h">{empty ? 'Create the first project' : 'New project'}</h2>
          <CreateProjectForm
            tenantId={tenantId}
            companyId={companyId}
            idempotencyKey={randomUUID()}
          />
          {!empty && (
            <a className="cancel" href="#open-new-project">
              Cancel
            </a>
          )}
        </section>
      )}

      {(!empty || !write) && (
        <section className="band" aria-labelledby="projects-h">
          <h2 id="projects-h">Projects ({projects.items.length})</h2>
          {empty ? (
            <p className="band-empty">
              No projects in this company yet. An owner, admin or member can create one.
            </p>
          ) : (
            <ul className="rows">
              {projects.items.map((p) => (
                <li key={p.id}>
                  <Link href={`/t/${tenantId}/p/${p.id}`}>{p.name}</Link>
                  <span className="meta facts">
                    {p.objectiveId && objectiveTitle.has(p.objectiveId)
                      ? `Objective: ${objectiveTitle.get(p.objectiveId)}`
                      : 'No objective linked'}
                  </span>
                  <span>
                    <span className="tag">{label(p.status)}</span>
                  </span>
                  <span className="meta r-time">Changed {ago(p.updatedAt)}</span>
                </li>
              ))}
            </ul>
          )}
          {projects.nextCursor && <p className="band-more hint">Showing the first 100 projects.</p>}
        </section>
      )}

      <div className="cols">
        <section className="band" aria-labelledby="objectives-h">
          <div className="band-head">
            <h2 id="objectives-h">Objectives ({objectives.items.length})</h2>
            {write && (
              <a className="row-link" id="open-new-objective" href="#new-objective">
                New objective
              </a>
            )}
          </div>
          {objectives.items.length === 0 ? (
            <p className="band-empty">No objectives yet.</p>
          ) : (
            <ul className="rows two">
              {objectives.items.map((o) => (
                <li key={o.id}>
                  <Link href={`/t/${tenantId}/o/${o.id}`}>{o.title}</Link>
                  <span className="meta">
                    {projectsFor(o.id)} · {label(o.status)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="band" aria-labelledby="org-h">
          <div className="band-head">
            <h2 id="org-h">Departments ({depts.length})</h2>
            {write && (
              <a className="row-link" id="open-new-department" href="#new-department">
                New department
              </a>
            )}
          </div>
          {depts.length === 0 ? <p className="band-empty">No departments yet.</p> : tree(null)}
        </section>
      </div>

      {write && (
        <section
          className="band composer on-demand"
          id="new-objective"
          tabIndex={-1}
          aria-labelledby="new-objective-h"
        >
          <h2 id="new-objective-h">New objective</h2>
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
          <a className="cancel" href="#open-new-objective">
            Cancel
          </a>
        </section>
      )}
      {write && (
        <section
          className="band composer on-demand"
          id="new-department"
          tabIndex={-1}
          aria-labelledby="new-department-h"
        >
          <h2 id="new-department-h">New department</h2>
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
          <a className="cancel" href="#open-new-department">
            Cancel
          </a>
        </section>
      )}
      {manage && (
        <section
          className="band composer on-demand"
          id="edit-company"
          tabIndex={-1}
          aria-labelledby="edit-company-h"
        >
          <h2 id="edit-company-h">Edit company</h2>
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
          <a className="cancel" href="#open-edit-company">
            Close
          </a>
        </section>
      )}
    </>
  );
}
