import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { AgentList, Project, TaskDetail, TaskEvidence } from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { startRunAction, transitionTaskAction } from '@/app/runtime-actions';
import { refreshPullRequestAction } from '@/app/engineering-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';

export const dynamic = 'force-dynamic';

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
  const [tenant, d] = await Promise.all([
    loadTenant(tenantId),
    api(TaskDetail, `/v1/tasks/${encodeURIComponent(taskId)}`, t).then(must),
  ]);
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
  const moves = HUMAN_MOVES[d.task.state] ?? [];
  const live = d.runs.find((r) => r.state === 'queued' || r.state === 'running');
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/p/${project.id}`}>{project.name}</Link>
      </p>
      <div className="record-head">
        <div>
          <h1>{d.task.title}</h1>
          <p className="record-meta">
            State <strong>{label(d.task.state.replace('_', ' '))}</strong>, last changed{' '}
            {when(d.task.updatedAt)}
          </p>
        </div>
        <VersionStamp version={d.task.version} />
      </div>

      {d.task.state === 'in_review' && (
        <p className="notice ok">
          An agent finished this task. Its output is unverified until a person checks it against the
          acceptance criteria and accepts it.
        </p>
      )}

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
