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
import { VersionStamp, ago, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { CapabilityQueueSection } from '@/components/portfolio-bits';
import { createTaskAction } from '@/app/runtime-actions';
import { createBriefAction } from '@/app/engineering-actions';
import { adoptDesignSystemAction } from '@/app/design-actions';
import { createRequirementAction, linkObjectiveAction } from '@/app/work-actions';
import { personFields, personLabel } from '@/components/person';
import { MediaDetails, RailPlace } from '@/components/rail';
import { attentionItems, type AttentionItem } from '@/components/attention';
import { api } from '@/server/api';
import { canCreateProjects, canSelfReview, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Project' };

export const dynamic = 'force-dynamic';

const words = (s: string) => label(s.replace(/_/g, ' '));
const n = (v: number) => v.toLocaleString('en-US');
const plural = (c: number, one: string, many = `${one}s`) => `${n(c)} ${c === 1 ? one : many}`;

/** Active states, in the order people should look at them (failed and blocked first). */
const ACTIVE = ['failed', 'blocked', 'in_review', 'running', 'ready', 'proposed'] as const;
const stateWord = (s: string) => s.replace(/_/g, ' ');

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
  const base = `/t/${tenantId}`;
  const me = people.me.id;
  const empty = tasks.items.length === 0;

  // ---- Needs your attention: only items the signed-in person can act on (spec §2).
  const attention = attentionItems({ dash, me, canAct: write, projectId, base });
  const row = (i: AttentionItem) => (
    <li key={i.key}>
      <Link className="att-row" href={i.href}>
        <span className="what">
          <span className="kind-label">{i.kind}</span> · {i.title}
          <span className="facts">
            {' '}
            Owner: {i.owner} · Status: {i.status}.
          </span>
        </span>{' '}
        <span className="btn secondary att-action">{i.action}</span>
      </Link>
    </li>
  );

  // ---- Active tasks: failed and blocked first (spec §3).
  const rank = (s: string) => ACTIVE.indexOf(s as (typeof ACTIVE)[number]);
  const active = tasks.items
    .filter((x) => rank(x.state) >= 0)
    .sort((a, b) => rank(a.state) - rank(b.state) || b.updatedAt.localeCompare(a.updatedAt));
  const finished = tasks.items.filter((x) => rank(x.state) < 0);
  const byState = dash.counts.tasksByState;
  const activeTotal = ACTIVE.reduce((sum, s) => sum + (byState[s] ?? 0), 0);
  const counted = (states: readonly (typeof ACTIVE)[number][]) =>
    states.flatMap((s) => {
      const c = byState[s] ?? 0;
      return c > 0 ? [`${n(c)} ${stateWord(s)}`] : [];
    });
  const urgent = counted(['failed', 'blocked']);
  const calm = counted(['in_review', 'running', 'ready', 'proposed']);
  const blockerOf = new Map(dash.blockers.map((b) => [b.task.id, b]));
  const reasonLine = (taskId: string, state: string, updatedAt: string) => {
    const r = blockerOf.get(taskId)?.reasons[0];
    if (r?.kind === 'failed_run')
      return (
        <>
          <strong>Run failed</strong>
          {r.run?.endedAt ? ` ${ago(r.run.endedAt)}` : ''}
          {r.run?.failureReason ? ` · ${r.run.failureReason}` : ''}
        </>
      );
    if (r?.kind === 'manual')
      return (
        <>
          <strong>Blocked:</strong> {r.reason}
        </>
      );
    if (r?.kind === 'dependency')
      return (
        <>
          <strong>Waiting on</strong> “{r.task.title}” ({stateWord(r.task.state)})
        </>
      );
    if (r?.kind === 'capability_request')
      return (
        <>
          <strong>
            Blocked by {r.owner.type === 'project' ? r.owner.projectName : 'a request'}:
          </strong>{' '}
          “{r.request.title}” ({stateWord(r.request.state)})
        </>
      );
    return state === 'failed' || state === 'blocked' ? (
      <>
        <strong>{label(state)}</strong> · updated {ago(updatedAt)}
      </>
    ) : (
      <>Updated {ago(updatedAt)}</>
    );
  };
  const taskRow = (x: (typeof tasks.items)[number]) => (
    <li
      key={x.id}
      className={x.state === 'failed' || x.state === 'blocked' ? 'needs-action' : undefined}
    >
      <Link href={`${base}/task/${x.id}`}>{x.title}</Link>
      <span className={`tag state-${x.state}`}>{label(stateWord(x.state))}</span>
      <span className="meta">{reasonLine(x.id, x.state, x.updatedAt)}</span>
    </li>
  );

  const verified = requirements.items.filter((r) => r.trace === 'verified').length;
  const asConsumer = dash.capabilityRequests.asConsumer;
  const asProvider = dash.capabilityRequests.asProvider;

  return (
    <>
      <RailPlace companyId={company.id} label={project.name} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`${base}/c/${company.id}`}>{company.name}</Link> › Projects
      </nav>
      <div className="record-head">
        <div>
          <h1>{project.name}</h1>
          <p className="record-meta">
            {label(project.status)} · <VersionStamp version={project.version} /> ·{' '}
            {objective ? (
              <>
                Objective <Link href={`${base}/o/${objective.id}`}>{objective.title}</Link>
              </>
            ) : (
              'No objective linked'
            )}
          </p>
          {project.description && <p className="lede">{project.description}</p>}
        </div>
        {write && !empty && (
          <div className="head-actions">
            {/* Plain anchor: the composer below is revealed by :target, no script needed. */}
            <a className="btn" href="#new-task">
              New task
            </a>
          </div>
        )}
        {!write && (
          <div className="head-actions">
            <p className="readonly-note">
              You have read-only access ({label(tenant.role)}). Owners, admins and members create
              tasks.
            </p>
          </div>
        )}
      </div>

      {attention.length > 0 && (
        <section className="section attention" aria-labelledby="att-h">
          <h2 id="att-h">Needs your attention ({n(attention.length)})</h2>
          <ol className="att-list">{attention.slice(0, 2).map(row)}</ol>
          {attention.length > 2 && (
            <MediaDetails
              openFrom={761}
              focusOnOpen
              className="att-more"
              summary={`Show ${n(attention.length - 2)} more`}
            >
              <ol className="att-list" start={3}>
                {attention.slice(2).map(row)}
              </ol>
            </MediaDetails>
          )}
        </section>
      )}

      {write && (
        <section
          className={`section composer${empty ? '' : ' on-demand'}`}
          id="new-task"
          aria-labelledby="new-task-h"
        >
          <h2 id="new-task-h">{empty ? 'Create the first task' : 'New task'}</h2>
          {empty && (
            <p className="hint">
              A task describes one piece of work for a person or an AI employee, and how a reviewer
              will judge the result.
            </p>
          )}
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
          {!empty && (
            // Clears the #new-task target, which hides the composer again (no script).
            <a className="cancel" href="#">
              Cancel
            </a>
          )}
        </section>
      )}

      {!empty && (
        <section className="section" aria-labelledby="tasks-h">
          <div className="section-head">
            <h2 id="tasks-h">Active tasks ({n(activeTotal)})</h2>
          </div>
          {(urgent.length > 0 || calm.length > 0) && (
            <p className="task-summary">
              {urgent.length > 0 && <strong className="alert-text">{urgent.join(' · ')}</strong>}
              {urgent.length > 0 && calm.length > 0 && ' · '}
              {calm.join(' · ')}
            </p>
          )}
          {active.length === 0 ? (
            <p className="empty">No active tasks.</p>
          ) : (
            <ul className="task-list">{active.map(taskRow)}</ul>
          )}
          {tasks.nextCursor && <p className="hint">Showing the 100 most recently changed tasks.</p>}
          {finished.length > 0 && (
            <details className="finished">
              <summary>Show {plural(finished.length, 'finished task')}</summary>
              <ul className="task-list">{finished.map(taskRow)}</ul>
            </details>
          )}
        </section>
      )}

      <div className="more-group">
        <details>
          <summary>
            <h2 id="plan-h">Plan</h2>
            <span className="sum">
              {objective ? 'Objective linked' : 'No objective'} ·{' '}
              {requirements.items.length === 0
                ? 'no requirements yet'
                : `${plural(requirements.items.length, 'requirement')}, ${n(verified)} verified`}
            </span>
          </summary>
          <div className="body">
            <h3>Objective</h3>
            {objective ? (
              <p>
                Serves <Link href={`${base}/o/${objective.id}`}>{objective.title}</Link> (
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
            <h3>Requirements</h3>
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
                          <Link href={`${base}/r/${r.id}`}>{r.key}</Link>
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
          </div>
        </details>

        <details>
          <summary>
            <h2 id="design-h">Design</h2>
            <span className="sum">
              {adoption.configured
                ? `${adoption.designSystemName} ${adoption.semver}`
                : 'No design system'}{' '}
              ·{' '}
              {briefs.items.length === 0
                ? 'no briefs yet'
                : plural(briefs.items.length, 'design brief')}
            </span>
          </summary>
          <div className="body">
            <h3>Design system</h3>
            {adoption.configured ? (
              <p>
                Uses{' '}
                <Link href={`${base}/ds/${adoption.designSystemId}`}>
                  {adoption.designSystemName} {adoption.semver}
                </Link>
                {adoption.adoptedAt && `, adopted ${when(adoption.adoptedAt)}`}. New design briefs
                render their concepts and implementation reviews with its tokens.
              </p>
            ) : (
              <p className="empty">
                No design system adopted. Concepts render without shared tokens.
              </p>
            )}
            {write &&
              (systemVersions.length === 0 ? (
                <p className="hint">
                  Publish a design system on the company&apos;s{' '}
                  <Link href={`${base}/c/${company.id}/design-systems`}>Design systems</Link> page
                  to adopt it here.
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
            <h3>Design briefs</h3>
            {briefs.items.length === 0 ? (
              <p className="empty">No design briefs yet.</p>
            ) : (
              <ul>
                {briefs.items.map((b) => (
                  <li key={b.id}>
                    <Link href={`${base}/design/${b.id}`}>{b.title}</Link> (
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
          </div>
        </details>

        {dash.counts.runs > 0 && (
          <details>
            <summary>
              <h2 id="runs-h">Agent activity</h2>
              <span className="sum">
                {plural(dash.counts.runs, 'run')} ·{' '}
                {n(dash.usage.promptTokens + dash.usage.completionTokens)} tokens
              </span>
            </summary>
            <div className="body">
              <p className="hint">
                All runs: {n(dash.usage.promptTokens)} prompt and {n(dash.usage.completionTokens)}{' '}
                completion tokens, {n(dash.usage.toolCalls)} tool calls.
              </p>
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
                          <Link href={`${base}/run/${r.id}`}>{r.agentName}</Link>
                        </td>
                        <td>
                          <Link href={`${base}/task/${r.taskId}`}>{r.taskTitle}</Link>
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
            </div>
          </details>
        )}

        {asConsumer.length > 0 && (
          <details>
            <summary>
              <h2 id="asked-h">Requests to other teams</h2>
              <span className="sum">{n(asConsumer.length)} open</span>
            </summary>
            <div className="body">
              <ul>
                {asConsumer.map((c) => (
                  <li key={c.id}>
                    <Link href={`${base}/cr/${c.id}`}>{c.title}</Link> ({stateWord(c.state)},
                    priority {c.priority}, provider{' '}
                    <Link href={`${base}/p/${c.counterpartProjectId}`}>
                      {c.counterpartProjectName}
                    </Link>
                    )
                  </li>
                ))}
              </ul>
            </div>
          </details>
        )}

        {asProvider.length > 0 && (
          <details>
            <summary>
              <h2 id="queue-h">Requests from other teams</h2>
              <span className="sum">{n(asProvider.length)} open</span>
            </summary>
            <div className="body">
              <CapabilityQueueSection tenantId={tenantId} projectId={projectId} bare />
            </div>
          </details>
        )}

        {(timeline.items.length > 0 || olderThan) && (
          <details open={Boolean(olderThan)}>
            <summary>
              <h2 id="timeline-h">Timeline</h2>
              <span className="sum">
                {timeline.items[0] && !olderThan
                  ? `Last change ${ago(timeline.items[0].at)}`
                  : 'Older changes'}
              </span>
            </summary>
            <div className="body">
              {timeline.items.length === 0 ? (
                <p className="empty">Nothing older.</p>
              ) : (
                <ol className="stack" style={{ listStyle: 'none', padding: 0 }}>
                  {timeline.items.map((i) => (
                    <li key={i.id}>
                      <span className="hint">{when(i.at)}</span>{' '}
                      {i.actorType === 'human' ? personLabel(i.actorId, people) : i.actorType}:{' '}
                      {i.summary}
                    </li>
                  ))}
                </ol>
              )}
              <p>
                {timeline.nextCursor && (
                  <Link
                    href={`${base}/p/${projectId}?timeline=${encodeURIComponent(timeline.nextCursor)}#timeline-h`}
                  >
                    Load older
                  </Link>
                )}{' '}
                {olderThan && (
                  <Link href={`${base}/p/${projectId}#timeline-h`}>Back to newest</Link>
                )}
              </p>
            </div>
          </details>
        )}
      </div>
      {empty && (
        <p className="later">
          Agent activity, requests between teams and the timeline appear here once work starts.
        </p>
      )}
    </>
  );
}
