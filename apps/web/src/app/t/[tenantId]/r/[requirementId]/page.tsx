import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  ApplicationDetail,
  ApplicationPage,
  DesignBriefList,
  Project,
  RequirementTrace,
  TaskPage,
} from '@aicos/contracts';
import { VersionStamp, label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import {
  linkRequirementAction,
  unlinkRequirementAction,
  updateRequirementAction,
} from '@/app/work-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Requirement' };

export const dynamic = 'force-dynamic';

/** Legal status moves offered by the form (the API and the database enforce the same rule). */
const MOVES: Record<string, { value: string; label: string }[]> = {
  draft: [
    { value: 'agreed', label: 'Agreed: the statement is settled' },
    { value: 'superseded', label: 'Superseded: replaced or dropped' },
  ],
  agreed: [{ value: 'superseded', label: 'Superseded: replaced or dropped' }],
  superseded: [],
};

/** One requirement and everything that realizes or proves it (WORK-004). */
export default async function RequirementRecord({
  params,
}: {
  params: Promise<{ tenantId: string; requirementId: string }>;
}) {
  const { tenantId, requirementId } = await params;
  const t = { tenantId };
  const [tenant, tr] = await Promise.all([
    loadTenant(tenantId),
    api(RequirementTrace, `/v1/requirements/${encodeURIComponent(requirementId)}/trace`, t).then(
      must,
    ),
  ]);
  const r = tr.requirement;
  const p = encodeURIComponent(r.projectId);
  const [project, tasks, briefs] = await Promise.all([
    api(Project, `/v1/projects/${p}`, t).then(must),
    api(TaskPage, `/v1/projects/${p}/tasks?limit=100`, t).then(must),
    api(DesignBriefList, `/v1/projects/${p}/design-briefs`, t).then(must),
  ]);
  // Interface versions of the project's applications, for linking a requirement to a contract.
  const projectApps = must(
    await api(
      ApplicationPage,
      `/v1/companies/${encodeURIComponent(project.companyId)}/applications?limit=100`,
      t,
    ),
  ).items.filter((a) => a.owningProjectId === project.id);
  const linkedVersions = new Set(tr.interfaceVersions.map((v) => v.id));
  const versionOptions = (
    await Promise.all(
      projectApps.slice(0, 20).map(async (a) =>
        must(
          await api(ApplicationDetail, `/v1/applications/${encodeURIComponent(a.id)}`, t),
        ).interfaces.flatMap((i) =>
          i.versions.map((v) => ({
            value: v.id,
            label: `${a.name}: ${i.name} ${v.semanticVersion}`,
          })),
        ),
      ),
    )
  )
    .flat()
    .filter((o) => !linkedVersions.has(o.value));
  // Pull requests and evidence reached only through a linked task can be linked directly.
  const prOptions = tr.pullRequests
    .filter((x) => x.linkId === null)
    .map((x) => ({ value: x.id, label: `#${x.number} (${x.state})` }));
  const evidenceOptions = tr.evidence
    .filter((e) => e.linkId === null)
    .map((e) => ({
      value: e.id,
      label: `${e.evidenceType.replace(/_/g, ' ')} from ${e.origin}, ${when(e.observedAt)}`,
    }));
  const open = r.status !== 'superseded';
  const write = canCreateProjects(tenant.role) && open;
  const unlink = (linkId: string | null) =>
    write && linkId ? (
      <ActionForm
        id={`unlink-${linkId}`}
        confirm={{
          title: 'Remove this link?',
          description: 'The requirement will no longer trace to this item.',
          action: 'Remove link',
        }}
        destructive
        action={unlinkRequirementAction.bind(null, tenantId, requirementId, linkId)}
        submit="Remove link"
        pending="Removing…"
        fields={[]}
      />
    ) : null;
  const linkedTasks = new Set(tr.tasks.map((x) => x.id));
  const linkedBriefs = new Set(tr.designBriefs.map((x) => x.id));
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/p/${project.id}`}>{project.name}</Link>
      </p>
      <div className="record-head">
        <div>
          <h1>
            {r.key}: {r.statement}
          </h1>
          <p className="record-meta">
            Status <strong>{label(r.status)}</strong>, trace{' '}
            <span className={`tag ${tr.status === 'verified' ? 'tag-verified' : ''}`}>
              {label(tr.status)}
            </span>
            , last changed {when(r.updatedAt)}
          </p>
        </div>
        <VersionStamp version={r.version} />
      </div>

      <section className="section" aria-labelledby="why-h">
        <h2 id="why-h">Rationale</h2>
        {r.rationale ? (
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{r.rationale}</p>
        ) : (
          <p className="empty">No rationale recorded.</p>
        )}
      </section>

      <section className="section" aria-labelledby="trace-tasks-h">
        <h2 id="trace-tasks-h">Tasks</h2>
        <p className="hint">
          Verified needs at least one linked task accepted by its reviewer with recorded evidence.
        </p>
        {tr.tasks.length === 0 ? (
          <p className="empty">No linked tasks.</p>
        ) : (
          <ul>
            {tr.tasks.map((x) => (
              <li key={x.linkId}>
                <Link href={`/t/${tenantId}/task/${x.id}`}>{x.title}</Link> (
                {x.state.replace('_', ' ')}, {x.evidenceCount} evidence record
                {x.evidenceCount === 1 ? '' : 's'}){unlink(x.linkId)}
              </li>
            ))}
          </ul>
        )}
        {write && tasks.items.some((x) => !linkedTasks.has(x.id)) && (
          <ActionForm
            id="link-task"
            action={linkRequirementAction.bind(null, tenantId, requirementId, 'task')}
            idempotencyKey={randomUUID()}
            submit="Link task"
            pending="Linking…"
            fields={[
              {
                kind: 'select',
                name: 'subjectId',
                label: 'Task',
                options: tasks.items
                  .filter((x) => !linkedTasks.has(x.id))
                  .map((x) => ({
                    value: x.id,
                    label: `${x.title} (${x.state.replace('_', ' ')})`,
                  })),
              },
            ]}
          />
        )}
      </section>

      <section className="section" aria-labelledby="trace-briefs-h">
        <h2 id="trace-briefs-h">Design briefs</h2>
        {tr.designBriefs.length === 0 ? (
          <p className="empty">No linked design briefs.</p>
        ) : (
          <ul>
            {tr.designBriefs.map((b) => (
              <li key={b.linkId}>
                <Link href={`/t/${tenantId}/design/${b.id}`}>{b.title}</Link> ({b.status})
                {unlink(b.linkId)}
              </li>
            ))}
          </ul>
        )}
        {write && briefs.items.some((b) => !linkedBriefs.has(b.id)) && (
          <ActionForm
            id="link-brief"
            action={linkRequirementAction.bind(null, tenantId, requirementId, 'design_brief')}
            idempotencyKey={randomUUID()}
            submit="Link design brief"
            pending="Linking…"
            fields={[
              {
                kind: 'select',
                name: 'subjectId',
                label: 'Design brief',
                options: briefs.items
                  .filter((b) => !linkedBriefs.has(b.id))
                  .map((b) => ({ value: b.id, label: b.title })),
              },
            ]}
          />
        )}
      </section>

      <section className="section" aria-labelledby="trace-prs-h">
        <h2 id="trace-prs-h">Pull requests</h2>
        {tr.pullRequests.length === 0 ? (
          <p className="empty">No pull requests for the linked work.</p>
        ) : (
          <ul>
            {tr.pullRequests.map((x) => (
              <li key={x.id}>
                <a href={x.url} rel="noreferrer">
                  #{x.number}
                </a>{' '}
                ({x.state}, checks {x.checksStatus})
                {x.linkId ? ' linked directly' : ' through a linked task'}
                {unlink(x.linkId)}
              </li>
            ))}
          </ul>
        )}
        {write && prOptions.length > 0 && (
          <ActionForm
            id="link-pr"
            action={linkRequirementAction.bind(null, tenantId, requirementId, 'pull_request')}
            idempotencyKey={randomUUID()}
            submit="Link pull request directly"
            pending="Linking…"
            fields={[
              { kind: 'select', name: 'subjectId', label: 'Pull request', options: prOptions },
            ]}
          />
        )}
      </section>

      <section className="section" aria-labelledby="trace-iv-h">
        <h2 id="trace-iv-h">Interface versions</h2>
        {tr.interfaceVersions.length === 0 ? (
          <p className="empty">No linked interface versions.</p>
        ) : (
          <ul>
            {tr.interfaceVersions.map((v) => (
              <li key={v.linkId}>
                <Link href={`/t/${tenantId}/i/${v.interfaceId}`}>{v.semanticVersion}</Link>
                {unlink(v.linkId)}
              </li>
            ))}
          </ul>
        )}
        {write && versionOptions.length > 0 && (
          <ActionForm
            id="link-iv"
            action={linkRequirementAction.bind(null, tenantId, requirementId, 'interface_version')}
            idempotencyKey={randomUUID()}
            submit="Link interface version"
            pending="Linking…"
            fields={[
              {
                kind: 'select',
                name: 'subjectId',
                label: 'Interface version',
                options: versionOptions,
              },
            ]}
          />
        )}
      </section>

      <section className="section" aria-labelledby="trace-ev-h">
        <h2 id="trace-ev-h">Evidence and tests</h2>
        <p className="coverage">
          Recorded on the linked tasks, their runs and pull requests, or linked directly.{' '}
          {tr.tests.length} of {tr.evidence.length} records are test results.
        </p>
        {tr.evidence.length === 0 ? (
          <p className="empty">No evidence recorded.</p>
        ) : (
          <ul>
            {tr.evidence.map((e) => (
              <li key={e.id}>
                {e.evidenceType.replace(/_/g, ' ')} from {e.origin}, observed {when(e.observedAt)}{' '}
                (on {e.subjectType.replace(/_/g, ' ')}){unlink(e.linkId)}
              </li>
            ))}
          </ul>
        )}
        {write && evidenceOptions.length > 0 && (
          <ActionForm
            id="link-evidence"
            action={linkRequirementAction.bind(null, tenantId, requirementId, 'evidence')}
            idempotencyKey={randomUUID()}
            submit="Link evidence directly"
            pending="Linking…"
            fields={[
              {
                kind: 'select',
                name: 'subjectId',
                label: 'Evidence record',
                options: evidenceOptions,
              },
            ]}
          />
        )}
      </section>

      {write && (
        <section className="section" aria-labelledby="edit-h">
          <h2 id="edit-h">Edit</h2>
          {r.status === 'agreed' && (
            <p className="hint">
              The statement is agreed and frozen. Supersede this requirement and add a new one to
              change it.
            </p>
          )}
          <ActionForm
            id="requirement-edit"
            action={updateRequirementAction.bind(null, tenantId, requirementId, r.version)}
            submit="Save requirement"
            pending="Saving…"
            fields={[
              ...(r.status === 'draft'
                ? [
                    {
                      kind: 'textarea' as const,
                      name: 'statement',
                      label: 'Requirement statement',
                      maxLength: 2000,
                      defaultValue: r.statement,
                    },
                  ]
                : []),
              {
                kind: 'textarea',
                name: 'rationale',
                label: 'Rationale',
                maxLength: 5000,
                defaultValue: r.rationale,
              },
              {
                kind: 'select',
                name: 'status',
                label: 'Status',
                defaultValue: '',
                options: [{ value: '', label: `Keep ${r.status}` }, ...(MOVES[r.status] ?? [])],
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
