import Link from 'next/link';
import { Company, ObjectiveDetail, ProjectPage } from '@aicos/contracts';
import { Pencil } from 'lucide-react';
import { label, when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { personFields, personLabel } from '@/components/person';
import { linkProjectToObjectiveAction, updateObjectiveAction } from '@/app/work-actions';
import { RailPlace } from '@/components/rail';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';
import { PlanSection } from './plan-section';
import { ObjectiveTabs } from './objective-tabs';

/** Page title (WCAG 2.4.2): the objective's title; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
}): Promise<Metadata> {
  const { tenantId, objectiveId } = await params;
  // ponytail: a second read of the objective per request; share it with the page if it shows up
  // in timings.
  const r = await api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(objectiveId)}`, {
    tenantId,
  });
  return { title: r.ok ? r.data.objective.title : 'Objective' };
}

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
  searchParams,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
  searchParams: Promise<{ draft?: string | string[] }>;
}) {
  const { tenantId, objectiveId } = await params;
  const { draft } = await searchParams;
  const t = { tenantId };
  const [tenant, d, people] = await Promise.all([
    loadTenant(tenantId),
    api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(objectiveId)}`, t).then(must),
    loadPeople(tenantId),
  ]);
  const o = d.objective;
  const company = must(await api(Company, `/v1/companies/${encodeURIComponent(o.companyId)}`, t));
  const write = canCreateProjects(tenant.role);
  // Projects that could serve this objective: the company's open projects not already linked.
  const linkable = write
    ? must(
        await api(
          ProjectPage,
          `/v1/companies/${encodeURIComponent(o.companyId)}/projects?limit=100`,
          t,
        ),
      ).items.filter((p) => p.objectiveId !== o.id && p.status !== 'archived')
    : [];
  const closedObjective = o.status === 'achieved' || o.status === 'abandoned';
  return (
    <>
      <RailPlace companyId={company.id} label={o.title} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link> › <span>{o.title}</span>
      </nav>
      <PageHead
        title={o.title}
        meta={
          <>
            <StatusBadge status={o.status} />
            <span className="text-foreground">
              <span className="text-muted-foreground">Owner</span>{' '}
              {personLabel(o.ownerUserId, people)}
            </span>
            <span className="text-foreground">
              <span className="text-muted-foreground">Target date</span>{' '}
              {o.targetDate ? <Mono>{o.targetDate}</Mono> : 'None'}
            </span>
            <span className="text-foreground">
              <span className="text-muted-foreground">Changed</span>{' '}
              <span className="tabular-nums">{when(o.updatedAt)}</span>
            </span>
            <span title="Record version. Edits must start from the latest version.">
              <Mono>v{o.version}</Mono>
            </span>
          </>
        }
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write && (
            <FormOverlay
              kind="sheet"
              trigger={
                <>
                  <Pencil aria-hidden="true" />
                  Edit objective
                </>
              }
              variant="default"
              title="Edit objective"
              description={`You are editing version ${o.version}. If someone saves first, you will be asked to review their changes.`}
            >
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
            </FormOverlay>
          )
        }
      />
      <ObjectiveTabs
        tenantId={tenantId}
        objectiveId={objectiveId}
        current="overview"
        draftId={typeof draft === 'string' ? draft : undefined}
      />

      <div className="grid gap-5">
        <Section id="about-h" title="Description">
          <div className="px-4 py-3">
            {o.description ? (
              <p className="m-0 whitespace-pre-wrap">{o.description}</p>
            ) : (
              <p className="m-0 text-muted-foreground">No description.</p>
            )}
          </div>
        </Section>

        <Section
          id="projects-h"
          title="Projects serving this objective"
          count={d.projects.length}
          action={
            write &&
            !closedObjective &&
            linkable.length > 0 && (
              <FormOverlay
                trigger="Link a project"
                size="sm"
                title="Link a project"
                description="The project then serves this objective. A project serves one objective at a time; linking moves it here."
              >
                <ActionForm
                  id="link-project"
                  action={linkProjectToObjectiveAction.bind(null, tenantId, objectiveId)}
                  submit="Link project"
                  pending="Linking…"
                  fields={[
                    {
                      kind: 'select',
                      name: 'project',
                      label: 'Project',
                      options: linkable.map((p) => ({
                        value: `${p.id}:${p.version}`,
                        label: p.objectiveId ? `${p.name} (serves another objective)` : p.name,
                      })),
                    },
                  ]}
                />
              </FormOverlay>
            )
          }
        >
          {d.projects.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">
              No project is linked yet.
              {write && !closedObjective
                ? linkable.length > 0
                  ? ' Use “Link a project” to choose one.'
                  : ' This company has no other project to link.'
                : ''}
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Project</TableHead>
                  <TableHead className="max-sm:hidden">Status</TableHead>
                  <TableHead className="pr-4">Tasks by state</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.projects.map((p) => {
                  const counts = Object.entries(p.taskCounts);
                  return (
                    <TableRow key={p.id}>
                      <TableCell className="pl-4 font-medium whitespace-normal">
                        <Link href={`/t/${tenantId}/p/${p.id}`}>{p.name}</Link>
                        <span className="mt-1 block sm:hidden">
                          <StatusBadge status={p.status} />
                        </span>
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        <StatusBadge status={p.status} />
                      </TableCell>
                      <TableCell className="pr-4 whitespace-normal text-muted-foreground">
                        {counts.length === 0
                          ? 'No tasks'
                          : counts.map(([s, n]) => `${s.replace('_', ' ')}: ${n}`).join(', ')}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </Section>

        <PlanSection
          tenantId={tenantId}
          objectiveId={objectiveId}
          objectiveVersion={o.version}
          objectiveText={{ title: o.title, description: o.description }}
          companyId={company.id}
          linked={d.projects}
          write={write}
          closedObjective={closedObjective}
          draftId={typeof draft === 'string' ? draft : undefined}
          userId={people.me.id}
          role={tenant.role}
        />
      </div>
    </>
  );
}
