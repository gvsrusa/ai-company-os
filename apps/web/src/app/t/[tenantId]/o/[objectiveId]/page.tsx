import Link from 'next/link';
import { Company, ObjectiveDetail } from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { personFields, personLabel } from '@/components/person';
import { updateObjectiveAction } from '@/app/work-actions';
import { RailPlace } from '@/components/rail';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Objective' };

export const dynamic = 'force-dynamic';

/** Status moves an objective allows (the API and database enforce the same rule). */
const NEXT_STATUS: Record<string, string[]> = {
  proposed: ['active', 'abandoned'],
  active: ['achieved', 'abandoned'],
  achieved: [],
  abandoned: [],
};

/** One company objective with the projects that serve it and their task counts (ORG-003). */
export default async function ObjectiveRecord({
  params,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
}) {
  const { tenantId, objectiveId } = await params;
  const t = { tenantId };
  const [tenant, d, people] = await Promise.all([
    loadTenant(tenantId),
    api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(objectiveId)}`, t).then(must),
    loadPeople(tenantId),
  ]);
  const o = d.objective;
  const company = must(await api(Company, `/v1/companies/${encodeURIComponent(o.companyId)}`, t));
  const write = canCreateProjects(tenant.role);
  return (
    <>
      <RailPlace companyId={company.id} label={o.title} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link> › Objectives
      </nav>
      <div className="record-head">
        <div>
          <h1>{o.title}</h1>
          <p className="record-meta">
            Status <strong>{label(o.status)}</strong>, owner{' '}
            <strong>{personLabel(o.ownerUserId, people)}</strong>, target date{' '}
            <strong>{o.targetDate ?? 'none'}</strong>, last changed {when(o.updatedAt)}
          </p>
        </div>
        <VersionStamp version={o.version} />
      </div>
      <section className="section" aria-labelledby="about-h">
        <h2 id="about-h">Description</h2>
        {o.description ? (
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{o.description}</p>
        ) : (
          <p className="empty">No description.</p>
        )}
      </section>

      <section className="section" aria-labelledby="projects-h">
        <h2 id="projects-h">Projects serving this objective</h2>
        {d.projects.length === 0 ? (
          <p className="empty">No project is linked yet. Link one from its project page.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Project</th>
                  <th scope="col">Status</th>
                  <th scope="col">Tasks by state</th>
                </tr>
              </thead>
              <tbody>
                {d.projects.map((p) => {
                  const counts = Object.entries(p.taskCounts);
                  return (
                    <tr key={p.id}>
                      <td>
                        <Link href={`/t/${tenantId}/p/${p.id}`}>{p.name}</Link>
                      </td>
                      <td>{label(p.status)}</td>
                      <td>
                        {counts.length === 0
                          ? 'No tasks'
                          : counts.map(([s, n]) => `${s.replace('_', ' ')}: ${n}`).join(', ')}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {write && (
        <section className="section" aria-labelledby="edit-h">
          <h2 id="edit-h">Edit objective</h2>
          <p className="hint">
            You are editing version {o.version}. If someone saves first, you will be asked to review
            their changes.
          </p>
          <ActionForm
            id="objective"
            action={updateObjectiveAction.bind(null, tenantId, objectiveId, o.version)}
            submit="Save objective"
            pending="Saving…"
            fields={[
              {
                kind: 'text',
                name: 'title',
                label: 'Title',
                required: true,
                maxLength: 300,
                defaultValue: o.title,
              },
              {
                kind: 'textarea',
                name: 'description',
                label: 'Description',
                maxLength: 5000,
                defaultValue: o.description,
              },
              {
                kind: 'select',
                name: 'status',
                label: 'Status',
                defaultValue: o.status,
                options: [o.status, ...(NEXT_STATUS[o.status] ?? [])].map((s) => ({
                  value: s,
                  label: label(s),
                })),
              },
              {
                kind: 'text',
                name: 'targetDate',
                label: 'Target date',
                help: 'Optional, as YYYY-MM-DD.',
                pattern: '\\d{4}-\\d{2}-\\d{2}',
                maxLength: 10,
                defaultValue: o.targetDate ?? '',
              },
              ...personFields('ownerUserId', 'Owner', people, o.ownerUserId),
            ]}
          />
        </section>
      )}
    </>
  );
}
