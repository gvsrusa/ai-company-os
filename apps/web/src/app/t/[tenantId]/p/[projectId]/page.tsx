import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  ApplicationDetail,
  ApplicationPage,
  Company,
  DesignBriefList,
  DesignSystemDetail,
  DesignSystemList,
  ObjectiveList,
  Project,
  ProjectDesignSystem,
  ProjectDashboard,
  RequirementList,
  TaskPage,
  TimelinePage,
} from '@aicos/contracts';
import type { z } from 'zod';
import { VersionStamp, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { CapabilityQueueSection } from '@/components/portfolio-bits';
import { createTaskAction } from '@/app/runtime-actions';
import { createBriefAction } from '@/app/engineering-actions';
import { adoptDesignSystemAction } from '@/app/design-actions';
import { createRequirementAction, linkObjectiveAction } from '@/app/work-actions';
import { personFields, personLabel, type People } from '@/components/person';
import { api } from '@/server/api';
import { canCreateProjects, canSelfReview, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Project' };

export const dynamic = 'force-dynamic';

type Owner = z.infer<typeof ProjectDashboard>['blockers'][number]['reasons'][number]['owner'];
const words = (s: string) => label(s.replace(/_/g, ' '));
const n = (v: number) => v.toLocaleString('en-US');

function OwnerName({
  owner,
  tenantId,
  people,
}: {
  owner: Owner;
  tenantId: string;
  people: People;
}) {
  return owner.type === 'user' ? (
    <strong>{personLabel(owner.userId, people)}</strong>
  ) : (
    <>
      the <Link href={`/t/${tenantId}/p/${owner.projectId}`}>{owner.projectName}</Link> team
    </>
  );
}

export default async function ProjectRecord({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; projectId: string }>;
  searchParams: Promise<{ timeline?: string }>;
}) {
  const { tenantId, projectId } = await params;
  const { timeline: olderThan } = await searchParams;
  const t = { tenantId };
  const p = encodeURIComponent(projectId);
  const [tenant, project, tasks, briefs, dash, requirements, timeline, people] = await Promise.all([
    loadTenant(tenantId),
    api(Project, `/v1/projects/${encodeURIComponent(projectId)}`, t).then(must),
    api(TaskPage, `/v1/projects/${encodeURIComponent(projectId)}/tasks?limit=100`, t).then(must),
    api(DesignBriefList, `/v1/projects/${encodeURIComponent(projectId)}/design-briefs`, t).then(
      must,
    ),
    api(ProjectDashboard, `/v1/projects/${p}/dashboard`, t).then(must),
    api(RequirementList, `/v1/projects/${p}/requirements`, t).then(must),
    api(
      TimelinePage,
      `/v1/projects/${p}/timeline?limit=20${olderThan ? `&cursor=${encodeURIComponent(olderThan)}` : ''}`,
      t,
    ).then(must),
    loadPeople(tenantId),
  ]);
  const [company, apps, objectives, adoption, systems] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(project.companyId)}`, t).then(must),
    api(
      ApplicationPage,
      `/v1/companies/${encodeURIComponent(project.companyId)}/applications?limit=100`,
      t,
    ).then(must),
    api(ObjectiveList, `/v1/companies/${encodeURIComponent(project.companyId)}/objectives`, t).then(
      must,
    ),
    api(ProjectDesignSystem, `/v1/projects/${p}/design-system`, t).then(must),
    api(
      DesignSystemList,
      `/v1/companies/${encodeURIComponent(project.companyId)}/design-systems`,
      t,
    ).then(must),
  ]);
  const systemVersions = (
    await Promise.all(
      systems.items.map((ds) =>
        api(DesignSystemDetail, `/v1/design-systems/${ds.id}`, t).then(must),
      ),
    )
  ).flatMap((d) =>
    d.versions.map((v) => ({ value: v.id, label: `${d.designSystem.name} ${v.version}` })),
  );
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

      <section className="section" aria-labelledby="glance-h">
        <h2 id="glance-h">At a glance</h2>
        <dl className="kv">
          <dt>Tasks</dt>
          <dd>
            {Object.entries(dash.counts.tasksByState).length === 0
              ? 'none'
              : Object.entries(dash.counts.tasksByState)
                  .map(([s, c]) => `${n(c)} ${s.replace('_', ' ')}`)
                  .join(', ')}
          </dd>
          <dt>Blocked</dt>
          <dd>{n(dash.counts.blocked)}</dd>
          <dt>Pending reviews</dt>
          <dd>{n(dash.counts.pendingReviews)}</dd>
          <dt>Open capability requests</dt>
          <dd>{n(dash.counts.openCapabilityRequests)}</dd>
          <dt>Agent runs</dt>
          <dd>
            {n(dash.counts.runs)} ({n(dash.usage.promptTokens)} prompt and{' '}
            {n(dash.usage.completionTokens)} completion tokens, {n(dash.usage.toolCalls)} tool
            calls)
          </dd>
        </dl>
      </section>

      <CapabilityQueueSection tenantId={tenantId} projectId={projectId} />

      <section className="section" aria-labelledby="blockers-h">
        <h2 id="blockers-h">Blocked and waiting work</h2>
        {dash.blockers.length === 0 ? (
          <p className="empty">Nothing is blocked or waiting.</p>
        ) : (
          <ul>
            {dash.blockers.map((b) => (
              <li key={b.task.id}>
                <Link href={`/t/${tenantId}/task/${b.task.id}`}>{b.task.title}</Link> (
                {b.task.state === 'blocked' || b.task.state === 'failed'
                  ? b.task.state
                  : `${b.task.state.replace('_', ' ')}, waiting`}
                )
                <ul>
                  {b.reasons.map((r, i) => (
                    <li key={i}>
                      {r.kind === 'dependency' && (
                        <>
                          Waits on{' '}
                          <Link href={`/t/${tenantId}/task/${r.task.id}`}>{r.task.title}</Link> (
                          {r.task.state.replace('_', ' ')}).{' '}
                        </>
                      )}
                      {r.kind === 'capability_request' && (
                        <>
                          Waits on capability request{' '}
                          <Link href={`/t/${tenantId}/cr/${r.request.id}`}>{r.request.title}</Link>{' '}
                          ({r.request.state.replace(/_/g, ' ')}).{' '}
                        </>
                      )}
                      {r.kind === 'failed_run' && (
                        <>
                          {r.run ? (
                            <>
                              <Link href={`/t/${tenantId}/run/${r.run.id}`}>The last run</Link>{' '}
                              failed
                              {r.run.failureReason ? `: ${r.run.failureReason}` : ''}.{' '}
                            </>
                          ) : (
                            'The task failed. '
                          )}
                        </>
                      )}
                      {r.kind === 'manual' && (
                        <>
                          Marked blocked {when(r.since)}: {r.reason}.{' '}
                        </>
                      )}
                      Next: {r.nextAction} Owner:{' '}
                      <OwnerName owner={r.owner} tenantId={tenantId} people={people} />.
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="section" aria-labelledby="reviews-h">
        <h2 id="reviews-h">Pending reviews</h2>
        {dash.pendingReviews.length === 0 ? (
          <p className="empty">Nothing is waiting for a review.</p>
        ) : (
          <ul>
            {dash.pendingReviews.map((r) => (
              <li key={r.id}>
                <Link href={`/t/${tenantId}/${r.kind === 'task' ? 'task' : 'design'}/${r.id}`}>
                  {r.title}
                </Link>{' '}
                ({r.kind === 'task' ? 'task result' : 'design concepts'}, waiting since{' '}
                {when(r.since)}
                {r.reviewerUserId ? <>, reviewer {personLabel(r.reviewerUserId, people)}</> : ''})
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="section" aria-labelledby="requests-h">
        <h2 id="requests-h">Capability requests</h2>
        {(['asConsumer', 'asProvider'] as const).map((side) => (
          <div key={side}>
            <h3>{side === 'asConsumer' ? 'This team asked for' : 'Asked of this team'}</h3>
            {dash.capabilityRequests[side].length === 0 ? (
              <p className="empty">None open.</p>
            ) : (
              <ul>
                {dash.capabilityRequests[side].map((c) => (
                  <li key={c.id}>
                    <Link href={`/t/${tenantId}/cr/${c.id}`}>{c.title}</Link> (
                    {c.state.replace(/_/g, ' ')}, priority {c.priority},{' '}
                    {side === 'asConsumer' ? 'provider' : 'requested by'}{' '}
                    <Link href={`/t/${tenantId}/p/${c.counterpartProjectId}`}>
                      {c.counterpartProjectName}
                    </Link>
                    )
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </section>

      <section className="section" aria-labelledby="runs-h">
        <h2 id="runs-h">Recent runs</h2>
        {dash.recentRuns.length === 0 ? (
          <p className="empty">No agent runs yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">Task</th>
                  <th scope="col">Result</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Started</th>
                </tr>
              </thead>
              <tbody>
                {dash.recentRuns.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/t/${tenantId}/run/${r.id}`}>{r.agentName}</Link>
                    </td>
                    <td>
                      <Link href={`/t/${tenantId}/task/${r.taskId}`}>{r.taskTitle}</Link>
                    </td>
                    <td>
                      {words(r.state)}
                      {r.outcome ? ` (${r.outcome.replace(/_/g, ' ')})` : ''}
                    </td>
                    <td>{n(r.usage.promptTokens + r.usage.completionTokens)}</td>
                    <td>{when(r.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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

      <section className="section" aria-labelledby="req-h">
        <h2 id="req-h">Requirements</h2>
        <p className="hint">
          A requirement is verified once a linked task has been accepted with recorded evidence.
        </p>
        {requirements.items.length === 0 ? (
          <p className="empty">No requirements yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Key</th>
                  <th scope="col">Statement</th>
                  <th scope="col">Status</th>
                  <th scope="col">Links</th>
                  <th scope="col">Trace</th>
                </tr>
              </thead>
              <tbody>
                {requirements.items.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/t/${tenantId}/r/${r.id}`}>{r.key}</Link>
                    </td>
                    <td>{r.statement}</td>
                    <td>{label(r.status)}</td>
                    <td>{n(r.linkCount)}</td>
                    <td>
                      <span className={`tag ${r.trace === 'verified' ? 'tag-verified' : ''}`}>
                        {label(r.trace)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {write && (
          <details>
            <summary>New requirement</summary>
            <div style={{ marginTop: '1rem' }}>
              <ActionForm
                id="requirement"
                action={createRequirementAction.bind(null, tenantId, projectId)}
                idempotencyKey={randomUUID()}
                submit="Add requirement"
                pending="Adding…"
                fields={[
                  {
                    kind: 'textarea',
                    name: 'statement',
                    label: 'Requirement statement',
                    maxLength: 2000,
                  },
                  { kind: 'textarea', name: 'rationale', label: 'Rationale', maxLength: 5000 },
                ]}
              />
            </div>
          </details>
        )}
      </section>

      <section className="section" aria-labelledby="ds-h">
        <h2 id="ds-h">Design system</h2>
        {adoption.configured ? (
          <p>
            Uses{' '}
            <Link href={`/t/${tenantId}/ds/${adoption.designSystemId}`}>
              {adoption.designSystemName} {adoption.semver}
            </Link>
            {adoption.adoptedAt && `, adopted ${when(adoption.adoptedAt)}`}. New design briefs
            render their concepts and implementation reviews with its tokens.
          </p>
        ) : (
          <p className="empty">No design system adopted. Concepts render without shared tokens.</p>
        )}
        {write &&
          (systemVersions.length === 0 ? (
            <p className="hint">
              Publish a design system on the company&apos;s{' '}
              <Link href={`/t/${tenantId}/c/${company.id}/design-systems`}>Design systems</Link>{' '}
              page to adopt it here.
            </p>
          ) : (
            <ActionForm
              id="adopt"
              action={adoptDesignSystemAction.bind(null, tenantId, projectId, adoption.version)}
              submit={adoption.configured ? 'Change version' : 'Adopt'}
              pending="Saving…"
              fields={[
                {
                  kind: 'select',
                  name: 'designSystemVersionId',
                  label: 'Design system version',
                  options: systemVersions,
                  ...(adoption.designSystemVersionId
                    ? { defaultValue: adoption.designSystemVersionId }
                    : {}),
                },
              ]}
            />
          ))}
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
                  {
                    kind: 'number',
                    name: 'deviationPercent',
                    label: 'Re-review threshold (% of pixels)',
                    help: 'An implementation that differs from the approved design by more than this needs a design re-review.',
                    min: 0,
                    max: 100,
                    defaultValue: 15,
                  },
                ]}
              />
            </div>
          </details>
        )}
      </section>

      <section className="section" aria-labelledby="timeline-h">
        <h2 id="timeline-h">Timeline</h2>
        {timeline.items.length === 0 ? (
          <p className="empty">{olderThan ? 'Nothing older.' : 'Nothing has happened yet.'}</p>
        ) : (
          <ol className="stack" style={{ listStyle: 'none', padding: 0 }}>
            {timeline.items.map((i) => (
              <li key={i.id}>
                <span className="hint">{when(i.at)}</span>{' '}
                {i.actorType === 'human' ? personLabel(i.actorId, people) : `${i.actorType}`}:{' '}
                {i.summary}
              </li>
            ))}
          </ol>
        )}
        <p>
          {timeline.nextCursor && (
            <Link
              href={`/t/${tenantId}/p/${projectId}?timeline=${encodeURIComponent(timeline.nextCursor)}#timeline-h`}
            >
              Load older
            </Link>
          )}{' '}
          {olderThan && (
            <Link href={`/t/${tenantId}/p/${projectId}#timeline-h`}>Back to newest</Link>
          )}
        </p>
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
              ...personFields('reviewerUserId', 'Reviewer', people, null, {
                noneLabel: 'No named reviewer',
                excludeSelf: !canSelfReview(tenant.role),
              }),
            ]}
          />
        </section>
      )}
    </>
  );
}
