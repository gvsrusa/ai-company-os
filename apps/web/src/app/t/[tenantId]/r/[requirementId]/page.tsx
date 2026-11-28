import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  ApplicationDetail,
  ApplicationPage,
  Company,
  DesignBriefList,
  Project,
  RequirementTrace,
  TaskPage,
} from '@aicos/contracts';
import { RailPlace } from '@/components/rail';
import { Pencil } from 'lucide-react';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import {
  linkRequirementAction,
  unlinkRequirementAction,
  updateRequirementAction,
} from '@/app/work-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the requirement's key; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; requirementId: string }>;
}): Promise<Metadata> {
  const { tenantId, requirementId } = await params;
  // ponytail: a second read of the trace per request; share it with the page if it shows up in
  // timings.
  const r = await api(
    RequirementTrace,
    `/v1/requirements/${encodeURIComponent(requirementId)}/trace`,
    { tenantId },
  );
  return {
    title: r.ok ? `${r.data.requirement.key}: ${r.data.requirement.statement}` : 'Requirement',
  };
}

const ROW = 'flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5';
const NONE = 'm-0 px-4 py-5 text-muted-foreground';
const NOTE = 'm-0 border-b px-4 py-2 text-muted-foreground';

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
  // Names the company in the breadcrumb; the page renders without it.
  const company = await api(Company, `/v1/companies/${encodeURIComponent(project.companyId)}`, t);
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
  const unlink = (linkId: string | null, target: string) =>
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
        submit={
          <>
            Remove link<span className="sr-only"> to {target}</span>
          </>
        }
        pending="Removing…"
        fields={[]}
      />
    ) : null;
  const linkedTasks = new Set(tr.tasks.map((x) => x.id));
  const linkedBriefs = new Set(tr.designBriefs.map((x) => x.id));
  const canEdit = canCreateProjects(tenant.role);
  return (
    <>
      <RailPlace companyId={project.companyId} label={project.name} />
      <nav aria-label="Breadcrumb" className="crumbs">
        {company.ok && (
          <>
            <Link href={`/t/${tenantId}/c/${company.data.id}`}>{company.data.name}</Link> ›{' '}
          </>
        )}
        <Link href={`/t/${tenantId}/p/${project.id}`}>{project.name}</Link> › <span>{r.key}</span>
      </nav>
      <PageHead
        title={`${r.key}: ${r.statement}`}
        meta={
          <>
            <StatusBadge status={r.status} />
            <span className="inline-flex items-center gap-1.5">
              Trace <StatusBadge status={tr.status} />
            </span>
            <span>
              Changed <span className="tabular-nums">{when(r.updatedAt)}</span>
            </span>
            <span title="Record version. Edits must start from the latest version.">
              <Mono>v{r.version}</Mono>
            </span>
          </>
        }
        readOnly={
          write
            ? undefined
            : canEdit
              ? 'Read-only: this requirement is superseded.'
              : 'Read-only: owners, admins and members make changes.'
        }
        actions={
          write && (
            <FormOverlay
              kind="sheet"
              trigger={
                <>
                  <Pencil aria-hidden="true" />
                  Edit requirement
                </>
              }
              variant="default"
              title="Edit requirement"
              {...(r.status === 'agreed'
                ? {
                    description:
                      'The statement is agreed and frozen. Supersede this requirement and add a new one to change it.',
                  }
                : {})}
            >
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
            </FormOverlay>
          )
        }
      />

      <div className="grid gap-5 md:grid-cols-2">
        <Section id="why-h" title="Rationale" className="md:col-span-2">
          <div className="px-4 py-3">
            {r.rationale ? (
              <p className="m-0 whitespace-pre-wrap">{r.rationale}</p>
            ) : (
              <p className="m-0 text-muted-foreground">No rationale recorded.</p>
            )}
          </div>
        </Section>

        <Section
          id="trace-tasks-h"
          title="Tasks"
          count={tr.tasks.length}
          className="md:col-span-2"
          action={
            write &&
            tasks.items.some((x) => !linkedTasks.has(x.id)) && (
              <FormOverlay trigger="Link task" size="sm" title="Link task">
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
              </FormOverlay>
            )
          }
        >
          <p className={NOTE}>
            Verified needs at least one linked task accepted by its reviewer with recorded evidence.
          </p>
          {tr.tasks.length === 0 ? (
            <p className={NONE}>No linked tasks.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {tr.tasks.map((x) => (
                <li key={x.linkId} className={ROW}>
                  <Link
                    className="min-w-40 flex-1 font-semibold"
                    href={`/t/${tenantId}/task/${x.id}`}
                  >
                    {x.title}
                  </Link>
                  <span className="text-muted-foreground">
                    {x.evidenceCount} evidence record{x.evidenceCount === 1 ? '' : 's'}
                  </span>
                  <StatusBadge status={x.state} />
                  {unlink(x.linkId, x.title)}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section
          id="trace-briefs-h"
          title="Design briefs"
          count={tr.designBriefs.length}
          action={
            write &&
            briefs.items.some((b) => !linkedBriefs.has(b.id)) && (
              <FormOverlay trigger="Link design brief" size="sm" title="Link design brief">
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
              </FormOverlay>
            )
          }
        >
          {tr.designBriefs.length === 0 ? (
            <p className={NONE}>No linked design briefs.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {tr.designBriefs.map((b) => (
                <li key={b.linkId} className={ROW}>
                  <Link
                    className="min-w-40 flex-1 font-semibold"
                    href={`/t/${tenantId}/design/${b.id}`}
                  >
                    {b.title}
                  </Link>
                  <StatusBadge status={b.status} />
                  {unlink(b.linkId, b.title)}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section
          id="trace-prs-h"
          title="Pull requests"
          count={tr.pullRequests.length}
          action={
            write &&
            prOptions.length > 0 && (
              <FormOverlay
                trigger="Link pull request directly"
                size="sm"
                title="Link pull request directly"
              >
                <ActionForm
                  id="link-pr"
                  action={linkRequirementAction.bind(null, tenantId, requirementId, 'pull_request')}
                  idempotencyKey={randomUUID()}
                  submit="Link pull request directly"
                  pending="Linking…"
                  fields={[
                    {
                      kind: 'select',
                      name: 'subjectId',
                      label: 'Pull request',
                      options: prOptions,
                    },
                  ]}
                />
              </FormOverlay>
            )
          }
        >
          {tr.pullRequests.length === 0 ? (
            <p className={NONE}>No pull requests for the linked work.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {tr.pullRequests.map((x) => (
                <li key={x.id} className={ROW}>
                  <span className="min-w-40 flex-1">
                    <a className="font-semibold" href={x.url} rel="noreferrer">
                      #{x.number}
                    </a>{' '}
                    <span className="text-muted-foreground">
                      ({x.state}, checks {x.checksStatus})
                      {x.linkId ? ' linked directly' : ' through a linked task'}
                    </span>
                  </span>
                  {unlink(x.linkId, `pull request #${x.number}`)}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section
          id="trace-iv-h"
          title="Interface versions"
          count={tr.interfaceVersions.length}
          action={
            write &&
            versionOptions.length > 0 && (
              <FormOverlay
                trigger="Link interface version"
                size="sm"
                title="Link interface version"
              >
                <ActionForm
                  id="link-iv"
                  action={linkRequirementAction.bind(
                    null,
                    tenantId,
                    requirementId,
                    'interface_version',
                  )}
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
              </FormOverlay>
            )
          }
        >
          {tr.interfaceVersions.length === 0 ? (
            <p className={NONE}>No linked interface versions.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {tr.interfaceVersions.map((v) => (
                <li key={v.linkId} className={ROW}>
                  <Link
                    className="min-w-40 flex-1 font-semibold"
                    href={`/t/${tenantId}/i/${v.interfaceId}`}
                  >
                    <Mono>{v.semanticVersion}</Mono>
                  </Link>
                  {unlink(v.linkId, `version ${v.semanticVersion}`)}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section
          id="trace-ev-h"
          title="Evidence and tests"
          count={tr.evidence.length}
          action={
            write &&
            evidenceOptions.length > 0 && (
              <FormOverlay
                trigger="Link evidence directly"
                size="sm"
                title="Link evidence directly"
              >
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
              </FormOverlay>
            )
          }
        >
          <p className={NOTE}>
            Recorded on the linked tasks, their runs and pull requests, or linked directly.{' '}
            {tr.tests.length} of {tr.evidence.length} records are test results.
          </p>
          {tr.evidence.length === 0 ? (
            <p className={NONE}>No evidence recorded.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {tr.evidence.map((e) => (
                <li key={e.id} className={ROW}>
                  <span className="min-w-40 flex-1">
                    {e.evidenceType.replace(/_/g, ' ')} from {e.origin}, observed{' '}
                    <span className="tabular-nums">{when(e.observedAt)}</span> (on{' '}
                    {e.subjectType.replace(/_/g, ' ')})
                  </span>
                  {unlink(e.linkId, `${e.evidenceType.replace(/_/g, ' ')} from ${e.origin}`)}
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </>
  );
}
