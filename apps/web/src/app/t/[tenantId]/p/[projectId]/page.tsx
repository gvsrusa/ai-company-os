import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  ApplicationDetail,
  ApplicationPage,
  Company,
  DesignBriefList,
  ObjectiveList,
  Project,
  TaskPage,
} from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { createTaskAction } from '@/app/runtime-actions';
import { createBriefAction } from '@/app/engineering-actions';
import { linkObjectiveAction } from '@/app/work-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';

export const dynamic = 'force-dynamic';

export default async function ProjectRecord({
  params,
}: {
  params: Promise<{ tenantId: string; projectId: string }>;
}) {
  const { tenantId, projectId } = await params;
  const t = { tenantId };
  const [tenant, project, tasks, briefs] = await Promise.all([
    loadTenant(tenantId),
    api(Project, `/v1/projects/${encodeURIComponent(projectId)}`, t).then(must),
    api(TaskPage, `/v1/projects/${encodeURIComponent(projectId)}/tasks?limit=100`, t).then(must),
    api(DesignBriefList, `/v1/projects/${encodeURIComponent(projectId)}/design-briefs`, t).then(
      must,
    ),
  ]);
  const [company, apps, objectives] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(project.companyId)}`, t).then(must),
    api(
      ApplicationPage,
      `/v1/companies/${encodeURIComponent(project.companyId)}/applications?limit=100`,
      t,
    ).then(must),
    api(ObjectiveList, `/v1/companies/${encodeURIComponent(project.companyId)}/objectives`, t).then(
      must,
    ),
  ]);
  const objective = objectives.items.find((o) => o.id === project.objectiveId);
  // Repositories of the applications this project owns: the ones its tasks may change.
  const owned = apps.items.filter((a) => a.owningProjectId === projectId);
  const details = await Promise.all(
    owned.map((a) => api(ApplicationDetail, `/v1/applications/${a.id}`, t).then(must)),
  );
  const repos = details.flatMap((d) =>
    d.repositories.map((r) => ({
      value: r.id,
      label: `${r.ownerName}/${r.repoName}${r.verificationStatus === 'verified' ? '' : ' (not verified)'}`,
    })),
  );
  const write = canCreateProjects(tenant.role);
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link>
      </p>
      <div className="record-head">
        <div>
          <h1>{project.name}</h1>
          <p className="record-meta">
            URL name <strong>{project.slug}</strong>, status{' '}
            <strong>{label(project.status)}</strong>, created {when(project.createdAt)}
          </p>
        </div>
        <VersionStamp version={project.version} />
      </div>
      <section className="section" aria-labelledby="about-h">
        <h2 id="about-h">Description</h2>
        {project.description ? (
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{project.description}</p>
        ) : (
          <p className="empty">No description.</p>
        )}
      </section>

      <section className="section" aria-labelledby="objective-h">
        <h2 id="objective-h">Objective</h2>
        {objective ? (
          <p>
            Serves <Link href={`/t/${tenantId}/o/${objective.id}`}>{objective.title}</Link> (
            {objective.status})
          </p>
        ) : (
          <p className="empty">Not linked to a company objective.</p>
        )}
        {write && objectives.items.length > 0 && (
          <ActionForm
            id="objective"
            action={linkObjectiveAction.bind(null, tenantId, projectId, project.version)}
            submit="Save link"
            pending="Saving…"
            fields={[
              {
                kind: 'select',
                name: 'objectiveId',
                label: 'Objective',
                defaultValue: project.objectiveId ?? '',
                options: [
                  { value: '', label: 'None' },
                  ...objectives.items.map((o) => ({
                    value: o.id,
                    label: `${o.title} (${o.status})`,
                  })),
                ],
              },
            ]}
          />
        )}
      </section>

      <section className="section" aria-labelledby="tasks-h">
        <h2 id="tasks-h">Tasks</h2>
        {tasks.items.length === 0 ? (
          <p className="empty">No tasks yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Task</th>
                  <th scope="col">State</th>
                  <th scope="col">Last changed</th>
                </tr>
              </thead>
              <tbody>
                {tasks.items.map((x) => (
                  <tr key={x.id}>
                    <td>
                      <Link href={`/t/${tenantId}/task/${x.id}`}>{x.title}</Link>
                    </td>
                    <td>
                      <span className={`tag state-${x.state}`}>
                        {label(x.state.replace('_', ' '))}
                      </span>
                    </td>
                    <td>{when(x.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="briefs-h">
        <h2 id="briefs-h">Design briefs</h2>
        {briefs.items.length === 0 ? (
          <p className="empty">No design briefs yet.</p>
        ) : (
          <ul>
            {briefs.items.map((b) => (
              <li key={b.id}>
                <Link href={`/t/${tenantId}/design/${b.id}`}>{b.title}</Link> (
                {b.status === 'approved' ? 'design approved' : 'exploring'})
              </li>
            ))}
          </ul>
        )}
        {write && (
          <details>
            <summary>New design brief</summary>
            <div style={{ marginTop: '1rem' }}>
              <ActionForm
                id="brief"
                action={createBriefAction.bind(null, tenantId, projectId)}
                idempotencyKey={randomUUID()}
                submit="Create brief"
                pending="Creating…"
                fields={[
                  {
                    kind: 'text',
                    name: 'title',
                    label: 'Brief title',
                    required: true,
                    maxLength: 300,
                  },
                  { kind: 'textarea', name: 'problem', label: 'Problem', maxLength: 5000 },
                  {
                    kind: 'text',
                    name: 'audience',
                    label: 'Who it is for',
                    required: true,
                    maxLength: 2000,
                  },
                  {
                    kind: 'textarea',
                    name: 'journeys',
                    label: 'User journeys',
                    help: 'One per line.',
                    maxLength: 5000,
                  },
                  {
                    kind: 'textarea',
                    name: 'acceptanceCriteria',
                    label: 'Design acceptance criteria',
                    help: 'One per line.',
                    maxLength: 5000,
                  },
                ]}
              />
            </div>
          </details>
        )}
      </section>

      {write && (
        <section className="section" aria-labelledby="new-task-h">
          <h2 id="new-task-h">New task</h2>
          <ActionForm
            id="task"
            action={createTaskAction.bind(null, tenantId, projectId)}
            idempotencyKey={randomUUID()}
            submit="Create task"
            pending="Creating…"
            fields={[
              { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 300 },
              { kind: 'textarea', name: 'description', label: 'Description', maxLength: 10000 },
              {
                kind: 'textarea',
                name: 'acceptanceCriteria',
                label: 'Acceptance criteria',
                help: 'One per line. A reviewer checks the result against these before accepting.',
                maxLength: 10000,
              },
              {
                kind: 'select',
                name: 'repositoryId',
                label: 'Repository to change',
                defaultValue: '',
                options: [{ value: '', label: 'None (no code changes)' }, ...repos],
              },
              {
                kind: 'select',
                name: 'designBriefId',
                label: 'Design brief',
                defaultValue: '',
                options: [
                  { value: '', label: 'None' },
                  ...briefs.items.map((b) => ({ value: b.id, label: b.title })),
                ],
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
