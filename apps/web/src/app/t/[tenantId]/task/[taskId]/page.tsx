import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  AgentList,
  ApplicationDetail,
  ApplicationPage,
  Project,
  TaskDetail,
  TaskEvidence,
  TaskPage,
  TrackerConflictList,
  TrackerLink,
} from '@aicos/contracts';
import { TrackerSection } from '@/components/tracker';
import { VersionStamp, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { RailPlace } from '@/components/rail';
import { personFields, personLabel } from '@/components/person';
import { startRunAction } from '@/app/runtime-actions';
import {
  addDependencyAction,
  removeDependencyAction,
  setReviewerAction,
  transitionTaskAction,
} from '@/app/work-actions';
import { refreshPullRequestAction } from '@/app/engineering-actions';
import { requestMergeAction } from '@/app/approval-actions';
import { api } from '@/server/api';
import {
  canCreateProjects,
  canManageCompanies,
  canSelfReview,
  loadPeople,
  loadTenant,
  must,
} from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Task' };

export const dynamic = 'force-dynamic';

const SOURCE_TEXT: Record<string, string> = {
  human: 'created by a person',
  capability_request: 'cross-team capability request',
  change_proposal: 'contract change impact',
  incident: 'incident',
  tracker: 'external tracker',
  blueprint: 'blueprint',
};
const OUTCOME_TEXT: Record<string, string> = {
  open: 'Open: no decision yet',
  awaiting_review: 'Awaiting review',
  accepted: 'Accepted',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** Human transitions the UI offers per state (the API enforces the same rules). */
const HUMAN_MOVES: Record<string, { to: string; label: string }[]> = {
  proposed: [
    { to: 'ready', label: 'Ready for work: scope and criteria are agreed' },
    { to: 'cancelled', label: 'Cancel this task' },
  ],
  ready: [
    { to: 'blocked', label: 'Mark blocked' },
    { to: 'cancelled', label: 'Cancel this task' },
  ],
  blocked: [
    { to: 'ready', label: 'Unblock: ready for work' },
    { to: 'cancelled', label: 'Cancel this task' },
  ],
  in_review: [
    { to: 'accepted', label: 'Accept: the result meets the criteria' },
    { to: 'ready', label: 'Request rework' },
  ],
  failed: [
    { to: 'ready', label: 'Retry: ready for another run' },
    { to: 'cancelled', label: 'Cancel this task' },
  ],
};

export default async function TaskRecord({
  params,
}: {
  params: Promise<{ tenantId: string; taskId: string }>;
}) {
  const { tenantId, taskId } = await params;
  const t = { tenantId };
  const [tenant, d, people] = await Promise.all([
    loadTenant(tenantId),
    api(TaskDetail, `/v1/tasks/${encodeURIComponent(taskId)}`, t).then(must),
    loadPeople(tenantId),
  ]);
  const siblings = must(
    await api(TaskPage, `/v1/projects/${encodeURIComponent(d.task.projectId)}/tasks?limit=100`, t),
  ).items.filter((x) => x.id !== taskId && !d.dependsOn.some((dep) => dep.taskId === x.id));
  // Accepted work is done and cancelled work is withdrawn; anything else still holds this task.
  const waitingOn = d.dependsOn.filter((x) => x.state !== 'accepted' && x.state !== 'cancelled');
  const reviewerIsOther = d.task.reviewerUserId !== null && d.task.reviewerUserId !== people.me.id;
  const project = must(
    await api(Project, `/v1/projects/${encodeURIComponent(d.task.projectId)}`, t),
  );
  const agents = must(
    await api(AgentList, `/v1/companies/${encodeURIComponent(d.task.companyId)}/agents`, t),
  ).items.filter((a) => a.status === 'active');
  const evidence = must(
    await api(TaskEvidence, `/v1/tasks/${encodeURIComponent(taskId)}/evidence`, t),
  );
  const write = canCreateProjects(tenant.role);
  // Issue tracker link (404 = not linked) and its conflicts; GitHub repositories of the
  // project's applications are the ones a new link may use.
  const linkRes = await api(TrackerLink, `/v1/tasks/${encodeURIComponent(taskId)}/tracker-link`, t);
  if (!linkRes.ok && linkRes.status !== 404) must(linkRes);
  const link = linkRes.ok ? linkRes.data : null;
  const conflicts = link
    ? must(
        await api(
          TrackerConflictList,
          `/v1/tracker-links/${encodeURIComponent(link.id)}/conflicts`,
          t,
        ),
      ).items
    : [];
  const repositories = link
    ? []
    : (
        await Promise.all(
          must(
            await api(
              ApplicationPage,
              `/v1/companies/${encodeURIComponent(d.task.companyId)}/applications?limit=100`,
              t,
            ),
          )
            .items.filter((a) => a.owningProjectId === d.task.projectId)
            .slice(0, 20)
            .map(async (a) =>
              must(
                await api(ApplicationDetail, `/v1/applications/${encodeURIComponent(a.id)}`, t),
              ).repositories.filter((r) => r.provider === 'github'),
            ),
        )
      ).flat();
  const moves = HUMAN_MOVES[d.task.state] ?? [];
  const live = d.runs.find((r) => r.state === 'queued' || r.state === 'running');
  return (
    <>
      <RailPlace companyId={d.task.companyId} label={project.name} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/p/${project.id}`}>{project.name}</Link> › Tasks
      </nav>
      <div className="record-head">
        <div>
          <h1>{d.task.title}</h1>
          <p className="record-meta">
            State <strong>{label(d.task.state.replace('_', ' '))}</strong>, last changed{' '}
            {when(d.task.updatedAt)}
          </p>
          <p className="record-meta">
            Source <strong>{SOURCE_TEXT[d.task.source] ?? d.task.source}</strong>
            {d.task.sourceRef ? (
              <>
                {' '}
                (<span className="digest">{d.task.sourceRef}</span>)
              </>
            ) : null}
            , created by {personLabel(d.task.createdBy, people)}, reviewer{' '}
            <strong>
              {d.task.reviewerUserId
                ? personLabel(d.task.reviewerUserId, people)
                : 'anyone who may review'}
            </strong>
          </p>
        </div>
        <VersionStamp version={d.task.version} />
      </div>

      {d.task.state === 'in_review' && (
        <p className="notice ok">
          An agent finished this task. Its output is unverified until a person checks it against the
          acceptance criteria and accepts it.
          {reviewerIsOther && ' Only the assigned reviewer can accept it.'}
        </p>
      )}
      {waitingOn.length > 0 && !['accepted', 'cancelled'].includes(d.task.state) && (
        <p className="notice">
          Waiting on{' '}
          {waitingOn.map((x) => `"${x.title}" (${x.state.replace('_', ' ')})`).join(', ')}. This
          task cannot become ready or run until those are accepted.
        </p>
      )}

      <section className="section" aria-labelledby="outcome-h">
        <h2 id="outcome-h">Outcome</h2>
        <p>
          <strong>{OUTCOME_TEXT[d.outcome.status]}</strong>
          {d.outcome.decidedAt && d.outcome.decidedBy && (
            <>
              {' '}
              by{' '}
              {d.outcome.decidedByType === 'agent'
                ? 'an agent run'
                : personLabel(d.outcome.decidedBy, people)}{' '}
              on {when(d.outcome.decidedAt)}: “{d.outcome.reason}”
            </>
          )}
          .{' '}
          {d.outcome.evidenceCount === 0
            ? 'No recorded evidence backs this task.'
            : `${d.outcome.evidenceCount} evidence record${d.outcome.evidenceCount === 1 ? '' : 's'} recorded.`}
        </p>
      </section>

      <section className="section" aria-labelledby="deps-h">
        <h2 id="deps-h">Dependencies</h2>
        <h3>Waits for</h3>
        {d.dependsOn.length === 0 ? (
          <p className="empty">Nothing. This task does not wait on other work.</p>
        ) : (
          <ul>
            {d.dependsOn.map((x) => (
              <li key={x.taskId}>
                <Link href={`/t/${tenantId}/task/${x.taskId}`}>{x.title}</Link>:{' '}
                <span className={`tag state-${x.state}`}>{label(x.state.replace('_', ' '))}</span>,
                “{x.reason}”
                {write && (
                  <ActionForm
                    id={`undep-${x.taskId}`}
                    action={removeDependencyAction.bind(null, tenantId, taskId, x.taskId)}
                    submit="Remove dependency"
                    pending="Removing…"
                    fields={[]}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        <h3>Blocks</h3>
        {d.blocks.length === 0 ? (
          <p className="empty">No other task waits for this one.</p>
        ) : (
          <ul>
            {d.blocks.map((x) => (
              <li key={x.taskId}>
                <Link href={`/t/${tenantId}/task/${x.taskId}`}>{x.title}</Link>:{' '}
                <span className={`tag state-${x.state}`}>{label(x.state.replace('_', ' '))}</span>,
                “{x.reason}”
              </li>
            ))}
          </ul>
        )}
        {write && siblings.length > 0 && !['accepted', 'cancelled'].includes(d.task.state) && (
          <details>
            <summary>Add a dependency</summary>
            <div style={{ marginTop: '1rem' }}>
              <ActionForm
                id="dep"
                action={addDependencyAction.bind(null, tenantId, taskId)}
                idempotencyKey={randomUUID()}
                submit="Add dependency"
                pending="Adding…"
                fields={[
                  {
                    kind: 'select',
                    name: 'dependsOnTaskId',
                    label: 'Waits for',
                    options: siblings.map((x) => ({
                      value: x.id,
                      label: `${x.title} (${x.state.replace('_', ' ')})`,
                    })),
                  },
                  {
                    kind: 'text',
                    name: 'reason',
                    label: 'Why',
                    required: true,
                    maxLength: 500,
                  },
                ]}
              />
            </div>
          </details>
        )}
      </section>

      <div className="grid-2">
        <section className="section" aria-labelledby="desc-h">
          <h2 id="desc-h">What needs doing</h2>
          {d.task.description ? (
            <p style={{ whiteSpace: 'pre-wrap' }}>{d.task.description}</p>
          ) : (
            <p className="empty">No description.</p>
          )}
          <h3>Acceptance criteria</h3>
          {d.task.acceptanceCriteria.length ? (
            <ol>
              {d.task.acceptanceCriteria.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ol>
          ) : (
            <p className="empty">None recorded.</p>
          )}
        </section>
        <section className="section" aria-labelledby="runs-h">
          <h2 id="runs-h">Agent runs</h2>
          {d.runs.length === 0 ? (
            <p className="empty">No runs yet.</p>
          ) : (
            <ul>
              {d.runs.map((r) => (
                <li key={r.id}>
                  <Link href={`/t/${tenantId}/run/${r.id}`}>
                    {r.agentName}, {when(r.createdAt)}
                  </Link>
                  : {label(r.state)}
                  {r.outcome ? ` (${r.outcome.replace('_', ' ')})` : ''}
                </li>
              ))}
            </ul>
          )}
          {write &&
            d.task.state === 'ready' &&
            !live &&
            (agents.length === 0 ? (
              <p className="empty">Add an AI employee to this company to run tasks.</p>
            ) : (
              <ActionForm
                id="run"
                action={startRunAction.bind(null, tenantId, taskId)}
                idempotencyKey={randomUUID()}
                submit="Start run"
                pending="Starting…"
                fields={[
                  {
                    kind: 'select',
                    name: 'agentId',
                    label: 'AI employee',
                    options: agents.map((a) => ({
                      value: a.id,
                      label: `${a.name} (${a.roleTitle})`,
                    })),
                  },
                ]}
              />
            ))}
          {d.task.state === 'proposed' && (
            <p className="coverage">Mark the task ready before an agent can work on it.</p>
          )}
        </section>
      </div>

      {write && moves.length > 0 && (
        <section className="section" aria-labelledby="decide-h">
          <h2 id="decide-h">{d.task.state === 'in_review' ? 'Review' : 'Change state'}</h2>
          <ActionForm
            id="move"
            action={transitionTaskAction.bind(null, tenantId, taskId, d.task.version)}
            submit={d.task.state === 'in_review' ? 'Record decision' : 'Change state'}
            pending="Saving…"
            fields={[
              {
                kind: 'select',
                name: 'to',
                label: 'Decision',
                options: moves.map((m) => ({ value: m.to, label: m.label })),
              },
              {
                kind: 'textarea',
                name: 'reason',
                label: 'Reason',
                help: 'Recorded in the task history.',
                maxLength: 2000,
              },
            ]}
          />
        </section>
      )}

      {write && !['accepted', 'cancelled'].includes(d.task.state) && (
        <section className="section" aria-labelledby="reviewer-h">
          <h2 id="reviewer-h">Reviewer</h2>
          <p className="hint">
            When a reviewer is named, only that person can accept the task. Once named, only the
            reviewer or an owner/admin can hand the review to someone else. Members cannot name
            themselves.
          </p>
          <ActionForm
            id="reviewer"
            action={setReviewerAction.bind(null, tenantId, taskId, d.task.version)}
            submit="Save reviewer"
            pending="Saving…"
            fields={personFields('reviewerUserId', 'Reviewer', people, d.task.reviewerUserId, {
              noneLabel: 'No named reviewer',
              excludeSelf: !canSelfReview(tenant.role),
            })}
          />
        </section>
      )}

      <TrackerSection
        tenantId={tenantId}
        taskId={taskId}
        link={link}
        conflicts={conflicts}
        repositories={repositories}
        write={write}
        resolve={canManageCompanies(tenant.role)}
      />

      <section className="section" aria-labelledby="evidence-h">
        <h2 id="evidence-h">Evidence</h2>
        <p className="coverage">
          Links to the real sources behind this task. Anything not listed here has not been
          verified.
        </p>
        <dl className="kv">
          <dt>Repository</dt>
          <dd>
            {evidence.repository ? (
              <>
                <a href={evidence.repository.sourceUri} rel="noreferrer noopener">
                  {evidence.repository.ownerName}/{evidence.repository.repoName}
                </a>{' '}
                ({evidence.repository.verificationStatus})
              </>
            ) : (
              'None'
            )}
          </dd>
          <dt>Design</dt>
          <dd>
            {evidence.designBrief ? (
              <>
                <Link href={`/t/${tenantId}/design/${evidence.designBrief.id}`}>
                  {evidence.designBrief.title}
                </Link>
                {evidence.approvedConcept
                  ? `, approved concept "${evidence.approvedConcept.title}"`
                  : ', no approved concept yet'}
              </>
            ) : (
              'None'
            )}
          </dd>
        </dl>
        {evidence.pullRequests.map((pr) => (
          <div key={pr.id} className="conn">
            <h3>
              <a href={pr.url} rel="noreferrer noopener">
                Pull request #{pr.number}
              </a>
              : {pr.state}
            </h3>
            <dl className="kv">
              <dt>Branch</dt>
              <dd>
                <code>{pr.headBranch}</code> into <code>{pr.baseBranch}</code> at{' '}
                <span className="digest">{pr.headSha.slice(0, 12)}</span>
              </dd>
              <dt>Checks</dt>
              <dd>
                <span
                  className={`tag ${pr.checksStatus === 'success' ? 'tag-verified' : pr.checksStatus === 'failure' ? 'tag-stale' : ''}`}
                >
                  {pr.checksStatus}
                </span>
                {pr.checks.length > 0 &&
                  ` (${pr.checks.map((c) => `${c.name}: ${c.conclusion ?? c.status}`).join(', ')})`}
              </dd>
              <dt>Read from GitHub</dt>
              <dd>
                {when(pr.observedAt)}
                {pr.needsRefresh ? '. GitHub reported a change since then.' : ''}
              </dd>
            </dl>
            {write && (
              <ActionForm
                id={`pr-${pr.id}`}
                action={refreshPullRequestAction.bind(null, tenantId, taskId, pr.id)}
                submit="Refresh from GitHub"
                pending="Reading GitHub…"
                fields={[]}
              />
            )}
            {write && pr.state === 'open' && (
              <ActionForm
                id={`merge-${pr.id}`}
                action={requestMergeAction.bind(
                  null,
                  tenantId,
                  d.task.companyId,
                  pr.id,
                  pr.headSha,
                )}
                submit="Ask for merge approval"
                pending="Requesting…"
                idempotencyKey={randomUUID()}
                fields={[
                  {
                    kind: 'textarea',
                    name: 'reason',
                    label: `Why #${pr.number} is ready to merge at ${pr.headSha.slice(0, 12)}`,
                    help: 'Merging needs the approvals the company policy requires; you cannot approve your own request.',
                    maxLength: 2000,
                  },
                ]}
              />
            )}
          </div>
        ))}
        {evidence.evidence.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Evidence</th>
                  <th scope="col">Source</th>
                  <th scope="col">Digest</th>
                  <th scope="col">Observed</th>
                </tr>
              </thead>
              <tbody>
                {evidence.evidence.map((e) => (
                  <tr key={e.id}>
                    <td>{e.evidenceType.replace('_', ' ')}</td>
                    <td>
                      {e.artifactUri?.startsWith('https://') ? (
                        <a href={e.artifactUri} rel="noreferrer noopener">
                          {e.origin}
                        </a>
                      ) : e.artifactUri?.startsWith('artifact:') ? (
                        <a href={`/artifact/${tenantId}/${e.artifactUri.slice(9)}`}>
                          {e.origin} log
                        </a>
                      ) : (
                        e.origin
                      )}
                    </td>
                    <td className="digest">
                      {e.contentSha256 ? `${e.contentSha256.slice(0, 15)}…` : ''}
                    </td>
                    <td>{when(e.observedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="history-h">
        <h2 id="history-h">History</h2>
        {d.transitions.length === 0 ? (
          <p className="empty">Created {when(d.task.createdAt)}. No changes yet.</p>
        ) : (
          <ol>
            {d.transitions.map((x) => (
              <li key={x.id}>
                {when(x.createdAt)}: {label(x.fromState.replace('_', ' '))} to{' '}
                {x.toState.replace('_', ' ')} by{' '}
                {x.actorType === 'agent' ? 'an agent run' : 'a person'}, “{x.reason}”
              </li>
            ))}
          </ol>
        )}
      </section>
    </>
  );
}
