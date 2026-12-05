import Link from 'next/link';
import { ListPane } from '@/components/list-pane';
import { Fragment } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { randomUUID } from 'node:crypto';
import {
  ApprovalList,
  CompanyPage,
  FirstDeliverableResume,
  ObjectiveList,
  Project,
  ProjectPage,
  PushSubscriptionList,
  WorkQueuePage,
} from '@aicos/contracts';
import { Building2, ChevronRight, Plus } from 'lucide-react';
import { ago, label, when } from '@/components/chrome';
import { PageHead, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  QUEUE_KINDS,
  queueActorLabel,
  queueHref,
  queueKindLabel,
  queueOutcomeNote,
  queueReworkLines,
  queueRoutedFrom,
  queueTrackerRef,
} from '@/components/attention';
import { personLabel, type People } from '@/components/person';
import { elapsed } from '@/components/time';
import { PushOptIn, type PushState } from '@/components/push-optin';
import { ReviewFollowUps } from '@/components/review-follow-ups';
import { CreateCompanyForm } from '@/components/forms';
import { ActionForm } from '@/components/action-form';
import { inviteAction } from '@/app/people-actions';
import { dismissFailedPlanAction, dismissPlanAction, retryPlanAction } from '@/app/queue-actions';
import { setDesignRolesAction } from '@/app/design-actions';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadPeople, loadTenant, must } from '@/server/data';
import { FirstDeliverableSection } from './first-deliverable';
import type { Metadata } from 'next';
import type { z } from 'zod';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Home' };

const DESIGN_ROLE: Record<string, string> = {
  creative_director: 'Creative director',
  product_designer: 'Product designer',
};
const designRoles = (roles: readonly string[]) =>
  roles.length ? roles.map((r) => DESIGN_ROLE[r]).join(', ') : 'No design role';
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Queue = z.infer<typeof WorkQueuePage>;

/** Companies to filter by: this page's, plus the selected one and any named in the queue. */
function companyOptions(
  listed: { id: string; name: string }[],
  items: Queue['items'],
  selected: string | undefined,
) {
  const all = new Map(listed.map((c) => [c.id, c.name]));
  for (const i of items) all.set(i.company.id, i.company.name);
  if (selected && !all.has(selected)) all.set(selected, 'Selected company');
  return [...all].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * ADR-0138: projects to filter by. With a company chosen, its projects (by name); otherwise the
 * projects named on this page of the queue, with their company. Plus the selected one.
 */
function projectOptions(
  listed: { id: string; name: string }[] | null,
  items: Queue['items'],
  selected: string | undefined,
) {
  const all = new Map((listed ?? []).map((p) => [p.id, p.name]));
  for (const i of items)
    if (i.project && !all.has(i.project.id))
      all.set(i.project.id, listed ? i.project.name : `${i.company.name} › ${i.project.name}`);
  if (selected && !all.has(selected)) all.set(selected, 'Selected project');
  return [...all].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * "Needs attention" (ADR-0051): one queue across companies of what the signed-in person can act
 * on now — approvals they may decide, reviews, failed runs and blocked tasks that wait for them.
 */
function NeedsAttention({
  tenantId,
  queue,
  companies,
  projects,
  company,
  project,
  kind,
  next,
  push,
  people,
  openKey,
}: {
  tenantId: string;
  queue: Queue;
  companies: { id: string; name: string }[];
  /** ADR-0138: projects to filter by. */
  projects: { id: string; name: string }[];
  company: string | undefined;
  project: string | undefined;
  kind: string | undefined;
  next: string | undefined;
  /** Browser push state (ADR-0058); null when it could not be loaded. */
  push: PushState | null;
  /** Names for items that fell to admins from a stranded person (ADR-0098). */
  people: People;
  /** Panes: the item shown open beside the list pane from 1280 px. */
  openKey?: string | undefined;
}) {
  const filtered = Boolean(company || project || kind);
  const keep = (extra: Record<string, string>) => {
    const sp = new URLSearchParams();
    if (company) sp.set('company', company);
    if (project) sp.set('project', project);
    if (kind) sp.set('kind', kind);
    for (const [k, v] of Object.entries(extra)) sp.set(k, v);
    const s = sp.toString();
    return `/t/${tenantId}${s ? `?${s}` : ''}#attention-h`;
  };
  return (
    <Section
      id="attention-h"
      title="Needs attention"
      {...(next || queue.nextCursor ? {} : { count: queue.items.length })}
      className="mb-5"
    >
      {/* Panes: filters fold away until asked for, so the queue itself leads. */}
      <details open={filtered} className="group border-b">
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-4 text-[13px] text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="size-3.5 group-open:rotate-90" />
          {filtered ? 'Filters on' : 'Filter'}
        </summary>
        <form
          method="get"
          action={`/t/${tenantId}#attention-h`}
          aria-label="Filter what needs attention"
          className="flex flex-wrap items-end gap-3 px-4 pt-1 pb-3"
        >
          <div className="field min-w-44 flex-1 sm:max-w-64">
            <label htmlFor="attention-company">Company</label>
            <select id="attention-company" name="company" defaultValue={company ?? ''}>
              <option value="">All companies</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field min-w-44 flex-1 sm:max-w-64">
            <label htmlFor="attention-project">Project</label>
            <select id="attention-project" name="project" defaultValue={project ?? ''}>
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field min-w-44 flex-1 sm:max-w-56">
            <label htmlFor="attention-kind">Kind</label>
            <select id="attention-kind" name="kind" defaultValue={kind ?? ''}>
              <option value="">All kinds</option>
              {QUEUE_KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.label}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" variant="outline" size="lg">
            Apply filters
          </Button>
          {filtered && (
            <Link className="self-center" href={`/t/${tenantId}#attention-h`}>
              Clear filters
            </Link>
          )}
        </form>
      </details>
      <PushOptIn tenantId={tenantId} push={push} />
      {queue.items.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">
          {next
            ? 'Nothing more needs you right now.'
            : filtered
              ? 'Nothing matching these filters needs you right now.'
              : 'Nothing needs you right now.'}
          {/* ADR-0110: what changed without needing anyone, per company. */}
          {!next && companies.length > 0 && (
            <span className="mt-1 block text-[13px]">
              Catch up on what changed:{' '}
              {(company ? companies.filter((c) => c.id === company) : companies)
                .slice(0, 5)
                .map((c, n) => (
                  <Fragment key={c.id}>
                    {n > 0 && ', '}
                    <Link href={`/t/${tenantId}/c/${c.id}/changes`}>
                      {c.name}
                      <span className="sr-only"> changes in the last 24 hours</span>
                    </Link>
                  </Fragment>
                ))}
            </span>
          )}
        </p>
      ) : (
        // Panes inbox (ADR-0213): the queue grouped by kind, in the server's order within a group.
        <div className="inbox">
          {[...new Set(queue.items.map(queueKindLabel))].map((kindLabel) => {
            const inGroup = queue.items.filter((i) => queueKindLabel(i) === kindLabel);
            return (
              <div key={kindLabel} className="list-group">
                <p className="list-group-head">
                  {kindLabel} <span className="tabular-nums">{inGroup.length}</span>
                </p>
                <ul>
                  {inGroup.map((i) => {
                    const where = i.project
                      ? `${i.company.name} › ${i.project.name}`
                      : i.company.name;
                    return (
                      <li
                        key={`${i.kind}-${i.record.type}-${i.record.id}`}
                        className="inbox-row"
                        data-open={
                          `${i.kind}-${i.record.type}-${i.record.id}` === openKey || undefined
                        }
                      >
                        <div className="min-w-0">
                          <Link className="inbox-title" href={queueHref(tenantId, i)}>
                            {i.record.title}
                          </Link>
                          <span className="block text-[13px] text-muted-foreground">
                            {i.detail}
                          </span>
                          {i.routedFrom && (
                            <span className="block text-[13px] text-muted-foreground">
                              {queueRoutedFrom(i, (id) => personLabel(id, people))}
                            </span>
                          )}
                          {i.outcome && (
                            <span className="block text-[13px] text-muted-foreground tabular-nums">
                              {queueOutcomeNote(i, when)}
                            </span>
                          )}
                          {i.rework && (
                            <>
                              <span className="block text-[13px] break-words line-clamp-3">
                                <span className="text-muted-foreground">
                                  {personLabel(i.rework.reviewerUserId, people)} asked:
                                </span>{' '}
                                “{i.rework.note}”
                              </span>
                              {queueReworkLines(i).map((line) => (
                                <span
                                  key={line}
                                  className="block text-[13px] text-muted-foreground"
                                >
                                  {line}
                                </span>
                              ))}
                              <div className="mt-1.5">
                                <Link
                                  href={queueHref(tenantId, i)}
                                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                                >
                                  Start requested rework
                                  <span className="sr-only"> for {i.record.title}</span>
                                </Link>
                              </div>
                            </>
                          )}
                          {i.question && (
                            <>
                              <span className="block text-[13px] break-words line-clamp-3">
                                <span className="text-muted-foreground">
                                  {personLabel(i.question.askedBy, people)} for{' '}
                                  {i.question.providerProject.name} asked:
                                </span>{' '}
                                “{i.question.text}”
                              </span>
                              <span className="block text-[13px] text-muted-foreground">
                                Requested by {i.question.requesterProject.name} from{' '}
                                {i.question.providerProject.name}
                              </span>
                              {i.question.assignment && !i.question.stranded && (
                                <span className="block text-[13px] break-words text-muted-foreground">
                                  {i.question.assignment.kind === 'recovery'
                                    ? 'Recovered'
                                    : 'Handed'}{' '}
                                  to you by {personLabel(i.question.assignment.assignedBy, people)}:{' '}
                                  {i.question.assignment.reason}
                                </span>
                              )}
                              {/* ADR-0130: recovering lets an owner choose who answers; only that
                            teammate can answer it. With nobody eligible there is nothing to pick. */}
                              {(!i.question.stranded ||
                                i.question.stranded.eligibleRecipients > 0) && (
                                <div className="mt-1.5">
                                  <Link
                                    href={queueHref(tenantId, i)}
                                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                                  >
                                    {i.question.stranded
                                      ? 'Recover provider question'
                                      : 'Answer provider question'}
                                    <span className="sr-only"> for {i.record.title}</span>
                                  </Link>
                                </div>
                              )}
                            </>
                          )}
                          {i.tracker && (
                            <>
                              <span className="block text-[13px] text-muted-foreground">
                                GitHub issue{' '}
                                <a
                                  href={i.tracker.issueUrl}
                                  rel="noreferrer noopener"
                                  target="_blank"
                                >
                                  {queueTrackerRef(i)}
                                </a>
                              </span>
                              <div className="mt-1.5">
                                <Link
                                  href={queueHref(tenantId, i)}
                                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                                >
                                  Compare and resolve
                                  <span className="sr-only">
                                    {' '}
                                    the sync conflict for {i.record.title}
                                  </span>
                                </Link>
                              </div>
                            </>
                          )}
                          {/* ADR-0174: an authorization that expired while its blocker is open. */}
                          {i.authorization && (
                            <>
                              <span className="block text-[13px] text-muted-foreground">
                                Waits for{' '}
                                <Link
                                  href={`/t/${tenantId}/task/${i.authorization.blocker.taskId}`}
                                >
                                  {i.authorization.blocker.title}
                                </Link>{' '}
                                ({i.authorization.blocker.state.replace('_', ' ')})
                                {i.authorization.openBlockers > 1
                                  ? ` and ${i.authorization.openBlockers - 1} more`
                                  : ''}
                                {', '}
                                {i.authorization.agentName}, authorized by{' '}
                                {personLabel(i.authorization.authorizedBy, people)}, expired{' '}
                                <span className="tabular-nums">
                                  {when(i.authorization.expiredAt)}
                                </span>
                              </span>
                              <div className="mt-1.5">
                                <Link
                                  href={queueHref(tenantId, i)}
                                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                                >
                                  Review terms and renew
                                  <span className="sr-only">
                                    {' '}
                                    the authorization for {i.record.title}
                                  </span>
                                </Link>
                              </div>
                            </>
                          )}
                          {/* ADR-0181: accepted work nobody has reviewed for this correction. */}
                          {i.knowledgeCorrection && (
                            <>
                              <span className="block text-[13px] text-muted-foreground">
                                {i.knowledgeCorrection.correction === 'invalidated'
                                  ? 'Invalidated'
                                  : 'Superseded'}{' '}
                                <span className="tabular-nums">
                                  {when(i.knowledgeCorrection.correctedAt)}
                                </span>
                                {', '}
                                {i.knowledgeCorrection.outstanding} not reviewed yet
                              </span>
                              <div className="mt-1.5">
                                <Link
                                  href={queueHref(tenantId, i)}
                                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                                >
                                  Review {i.knowledgeCorrection.outstanding} accepted{' '}
                                  {i.knowledgeCorrection.outstanding === 1 ? 'task' : 'tasks'}
                                  <span className="sr-only"> for {i.record.title}</span>
                                </Link>
                              </div>
                            </>
                          )}
                          {/* ADR-0172: answers ready and stranded questions of this review. */}
                          {i.reviewQuestions && (
                            <ReviewFollowUps tenantId={tenantId} item={i} people={people} />
                          )}
                          {i.evidenceLink && (
                            <Link className="block text-[13px]" href={queueHref(tenantId, i, true)}>
                              Open the staging evidence
                              <span className="sr-only"> for {i.record.title}</span>
                            </Link>
                          )}
                          {i.kind === 'plan_ready' &&
                            i.dismissVersion !== undefined &&
                            i.dismissRevision !== undefined && (
                              <div className="mt-1.5">
                                <ActionForm
                                  id={`dismiss-${i.record.id}`}
                                  action={dismissPlanAction.bind(
                                    null,
                                    tenantId,
                                    i.record.id,
                                    i.dismissVersion,
                                    i.dismissRevision,
                                  )}
                                  fields={[]}
                                  submit={
                                    <>
                                      Dismiss
                                      <span className="sr-only"> {i.record.title}</span>
                                    </>
                                  }
                                  pending="Dismissing…"
                                  secondary
                                  compact
                                  confirm={{
                                    title: 'Dismiss this plan from your list?',
                                    description:
                                      'It leaves only your Needs attention list, for this version of the plan. The plan stays ready on its objective and nothing is applied or started. Others it waits for still see it, and it returns if the plan is edited.',
                                    action: 'Dismiss',
                                  }}
                                />
                              </div>
                            )}
                          {i.kind === 'plan_failed' && i.dismissVersion !== undefined && (
                            <div className="mt-1.5 flex flex-wrap gap-2">
                              <ActionForm
                                id={`retry-${i.record.id}`}
                                action={retryPlanAction.bind(
                                  null,
                                  tenantId,
                                  i.record.id,
                                  i.dismissVersion,
                                  i.link.id,
                                )}
                                idempotencyKey={randomUUID()}
                                fields={[]}
                                submit={
                                  <>
                                    Generate again
                                    <span className="sr-only"> {i.record.title}</span>
                                  </>
                                }
                                pending="Starting…"
                                secondary
                                compact
                              />
                              <ActionForm
                                id={`dismiss-${i.record.id}`}
                                action={dismissFailedPlanAction.bind(
                                  null,
                                  tenantId,
                                  i.record.id,
                                  i.dismissVersion,
                                )}
                                fields={[]}
                                submit={
                                  <>
                                    Dismiss
                                    <span className="sr-only"> {i.record.title}</span>
                                  </>
                                }
                                pending="Dismissing…"
                                secondary
                                compact
                                confirm={{
                                  title: 'Dismiss this failed plan from your list?',
                                  description:
                                    'It leaves only your Needs attention list. The failed plan stays on its objective, where it can still be generated again, and nothing is started.',
                                  action: 'Dismiss',
                                }}
                              />
                            </div>
                          )}
                          <span className="block text-[13px] text-faint">
                            {where}, {queueActorLabel(i)}
                          </span>
                        </div>
                        <span className="inbox-age">
                          <span className="sr-only">Waiting </span>
                          {elapsed(i.waitingSince)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      )}
      {(next || queue.nextCursor) && (
        <p className="m-0 flex gap-4 border-t px-4 py-2">
          {next && <Link href={keep({})}>First page</Link>}
          {queue.nextCursor && <Link href={keep({ next: queue.nextCursor })}>More</Link>}
        </p>
      )}
    </Section>
  );
}

export const dynamic = 'force-dynamic';

/** Organization home (docs/design/enterprise-ui.md): what waits for you, companies, people. */
export default async function TenantPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{
    cursor?: string;
    joined?: string;
    company?: string;
    project?: string;
    kind?: string;
    next?: string;
    /** ADR-0138: the project in setup to continue the first deliverable of. */
    setup?: string;
    /** ADR-0171: the company without a project to offer the first project of. */
    firstProject?: string;
    suspended?: string;
    reinstated?: string;
    /** Panes: the queue item open beside the list (its key). */
    open?: string;
  }>;
}) {
  const { tenantId } = await params;
  const {
    cursor,
    joined,
    company: askedCompany,
    project: askedProject,
    kind: askedKind,
    next,
    setup: askedSetup,
    firstProject: askedFirst,
    suspended,
    reinstated,
    open,
  } = await searchParams;
  const t = encodeURIComponent(tenantId);
  const q = new URLSearchParams({ limit: '25' });
  if (cursor) q.set('cursor', cursor);
  // Unknown filter values are dropped rather than sent: the list then shows everything.
  const company = askedCompany && UUID.test(askedCompany) ? askedCompany : undefined;
  const kind = QUEUE_KINDS.find((k) => k.value === askedKind)?.value;
  const project = askedProject && UUID.test(askedProject) ? askedProject : undefined;
  const setup = askedSetup && UUID.test(askedSetup) ? askedSetup : undefined;
  const firstProject = askedFirst && UUID.test(askedFirst) ? askedFirst : undefined;
  const rq = new URLSearchParams();
  if (setup) rq.set('project', setup);
  if (firstProject) rq.set('company', firstProject);
  const wq = new URLSearchParams({ limit: '25' });
  if (company) wq.set('company', company);
  if (project) wq.set('project', project);
  if (kind) wq.set('kind', kind);
  if (next) wq.set('cursor', next);
  const [tenant, page, people, approvals, queue, pushList, resume, listed] = await Promise.all([
    loadTenant(tenantId),
    api(CompanyPage, `/v1/tenants/${t}/companies?${q}`).then(must),
    loadPeople(tenantId),
    api(ApprovalList, `/v1/tenants/${t}/approvals`, { tenantId }).then(must),
    api(WorkQueuePage, `/v1/tenants/${t}/work-queue?${wq}`).then(must),
    // Optional: the page works without it (the control then says so).
    api(PushSubscriptionList, '/v1/me/push-subscriptions', { tenantId }).catch((e: unknown) => {
      unstable_rethrow(e); // sign-in redirects still happen
      return null;
    }),
    // ADR-0138: a project asked for that is not found (another tenant's, or deleted) falls back
    // to the default choice; so does a company asked for (ADR-0171). Reading it starts nothing.
    api(
      FirstDeliverableResume,
      `/v1/tenants/${t}/first-deliverable${rq.size ? `?${rq}` : ''}`,
    ).then(async (r) =>
      !r.ok && r.status === 404 && rq.size
        ? must(await api(FirstDeliverableResume, `/v1/tenants/${t}/first-deliverable`))
        : must(r),
    ),
    company
      ? api(ProjectPage, `/v1/companies/${encodeURIComponent(company)}/projects?limit=100`, {
          tenantId,
        }).then((r) => (r.ok ? r.data.items : null))
      : null,
  ]);
  // ADR-0188: the offered company's real objectives for the first project's optional link, and
  // the objective a teammate's first project (created while the form was open) actually has.
  const offered = resume.firstProject.chosen;
  const offering =
    offered && canCreateProjects(tenant.role) && (!resume.selected || firstProject === offered.id);
  const won = resume.firstProject.created;
  const objectivesOf = (companyId: string) =>
    api(ObjectiveList, `/v1/companies/${encodeURIComponent(companyId)}/objectives`, {
      tenantId,
    }).then((r) => (r.ok ? r.data.items : null));
  const [offeredObjectives, wonProject, wonObjectives] = await Promise.all([
    offering ? objectivesOf(offered.id) : null,
    won
      ? api(Project, `/v1/projects/${encodeURIComponent(won.project.id)}`, { tenantId }).then(
          (r) => (r.ok ? r.data : null),
        )
      : null,
    won ? objectivesOf(won.company.id) : null,
  ]);
  const wonObjective = !wonProject
    ? undefined
    : wonProject.objectiveId === null
      ? null
      : wonObjectives?.find((o) => o.id === wonProject.objectiveId);
  const manage = canManageCompanies(tenant.role);
  // Only an owner suspends a membership (ADR-0096).
  const owner = tenant.role === 'owner';
  const nameOf = (id: string) =>
    people.members.find((m) => m.userId === id)?.displayName ?? 'an owner';
  const suspendedName =
    suspended && UUID.test(suspended)
      ? people.members.find((m) => m.userId === suspended && m.state === 'suspended')?.displayName
      : undefined;
  const reinstatedName =
    reinstated && UUID.test(reinstated)
      ? people.members.find((m) => m.userId === reinstated && m.state === 'active')?.displayName
      : undefined;
  const paged = Boolean(cursor || page.nextCursor);
  const empty = page.items.length === 0 && !cursor;
  const yours = approvals.items.filter((a) => a.canDecide);
  const waitingIn = (companyId: string) => yours.filter((a) => a.companyId === companyId).length;
  const keys = queue.items.map((i) => `${i.kind}-${i.record.type}-${i.record.id}`);
  const openKey = open && keys.includes(open) ? open : keys[0];
  const newCompany = (text: string, quiet = false) => (
    <FormOverlay
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
        </>
      }
      variant={quiet ? 'outline' : 'default'}
      title={empty ? 'Create the first company' : 'New company'}
    >
      <CreateCompanyForm tenantId={tenantId} idempotencyKey={randomUUID()} />
    </FormOverlay>
  );
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <span>{tenant.name}</span>
      </nav>
      <div className="pane-split">
        <div className="pane-record">
          <PageHead
            title={tenant.name}
            meta={
              <>
                {!paged && (
                  <span>
                    {empty ? 'No companies yet' : count(page.items.length, 'company', 'companies')}
                  </span>
                )}
                <span>{count(people.members.length, 'person', 'people')}</span>
              </>
            }
            readOnly={
              manage
                ? undefined
                : tenant.role === 'auditor'
                  ? 'Read-only: owners and admins make changes.'
                  : 'Read-only: owners and admins manage companies and people.'
            }
            actions={manage && !empty && newCompany('New company', true)}
          />
          {joined !== undefined && (
            <p className="notice" role="status">
              You joined {tenant.name} as {label(tenant.role)}.
            </p>
          )}
          {suspendedName && (
            <p className="notice ok" role="status">
              {suspendedName} is suspended. Their access ended; their work history is kept.
            </p>
          )}
          {reinstatedName && (
            <p className="notice ok" role="status">
              {reinstatedName} is reinstated. Their access returns at their next request.
            </p>
          )}

          <FirstDeliverableSection
            tenantId={tenantId}
            resume={resume}
            people={people}
            canCreate={canCreateProjects(tenant.role)}
            askedCompany={firstProject}
            objectives={(offeredObjectives ?? []).map((o) => ({ id: o.id, title: o.title }))}
            createdObjective={wonObjective}
            keep={Object.fromEntries(
              Object.entries({ company, project, kind }).filter(
                (e): e is [string, string] => e[1] !== undefined,
              ),
            )}
          />

          <NeedsAttention
            tenantId={tenantId}
            queue={queue}
            openKey={openKey}
            people={people}
            companies={companyOptions(page.items, queue.items, company)}
            projects={projectOptions(listed, queue.items, project)}
            company={company}
            project={project}
            kind={kind}
            next={next}
            push={
              pushList?.ok
                ? {
                    available: pushList.data.available,
                    publicKey: pushList.data.publicKey,
                    subscriptions: pushList.data.items.map((s) => ({
                      id: s.id,
                      label: s.label,
                      endpointDigest: s.endpointDigest,
                      kinds: s.kinds,
                      // ADR-0193: the end of a pause still in effect (the API's null otherwise).
                      pausedUntil: s.pausedUntil,
                      createdAt: s.createdAt,
                      lastDelivery: s.lastDelivery,
                    })),
                  }
                : null
            }
          />

          <div className="grid gap-5">
            <Section
              id="companies-h"
              title="Companies"
              {...(paged ? {} : { count: page.items.length })}
            >
              {page.items.length === 0 ? (
                manage && empty ? (
                  <Empty>
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Building2 aria-hidden="true" />
                      </EmptyMedia>
                      <EmptyTitle>No companies yet</EmptyTitle>
                      <EmptyDescription>Each company owns its projects.</EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent>{newCompany('Create the first company')}</EmptyContent>
                  </Empty>
                ) : (
                  <p className="m-0 px-4 py-5 text-muted-foreground">
                    {cursor
                      ? 'No more companies on this page.'
                      : 'No companies yet. An owner or admin can create one.'}
                  </p>
                )
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Company</TableHead>
                      <TableHead className="max-sm:hidden">Waiting for you</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="pr-4 max-sm:hidden">Changed</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {page.items.map((c) => {
                      const n = waitingIn(c.id);
                      return (
                        <TableRow key={c.id}>
                          <TableCell className="pl-4 font-medium">
                            <Link className="text-foreground" href={`/t/${tenantId}/c/${c.id}`}>
                              {c.name}
                            </Link>
                            <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                              {n > 0
                                ? `${count(n, 'approval', 'approvals')} waiting for you, `
                                : ''}
                              Changed {ago(c.updatedAt)}
                            </span>
                          </TableCell>
                          <TableCell className="text-muted-foreground max-sm:hidden">
                            {n > 0
                              ? `${count(n, 'approval', 'approvals')} waiting for you`
                              : 'Nothing'}
                          </TableCell>
                          <TableCell>
                            <StatusBadge status={c.status} />
                          </TableCell>
                          <TableCell className="pr-4 text-muted-foreground max-sm:hidden">
                            {ago(c.updatedAt)}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
              {paged && (
                <p className="m-0 flex gap-4 border-t px-4 py-2">
                  {cursor && <Link href={`/t/${tenantId}`}>First page</Link>}
                  {page.nextCursor && (
                    <Link href={`/t/${tenantId}?cursor=${encodeURIComponent(page.nextCursor)}`}>
                      Next page
                    </Link>
                  )}
                </p>
              )}
            </Section>

            <Section
              id="people-h"
              title="People"
              count={people.members.length}
              action={
                manage && (
                  <span className="flex flex-wrap gap-2">
                    <FormOverlay
                      trigger={
                        <>
                          <Plus aria-hidden="true" />
                          Invite a person
                        </>
                      }
                      size="sm"
                      title="Invite a person"
                      description="Creates a single-use link. The person signs in and joins with the role you choose. Only owners and admins can invite."
                    >
                      <ActionForm
                        id="invite"
                        action={inviteAction.bind(null, tenantId)}
                        submit="Create invitation link"
                        pending="Creating…"
                        fields={[
                          {
                            kind: 'select',
                            name: 'role',
                            label: 'Role',
                            defaultValue: 'member',
                            options: [
                              {
                                value: 'member',
                                label: 'Member: works on tasks, catalog and designs',
                              },
                              {
                                value: 'admin',
                                label: 'Admin: also manages companies, agents and integrations',
                              },
                              { value: 'auditor', label: 'Auditor: read-only' },
                            ],
                          },
                          {
                            kind: 'text',
                            name: 'note',
                            label: 'Note for yourself',
                            help: 'Optional, e.g. who the link is for.',
                            maxLength: 200,
                          },
                          {
                            kind: 'number',
                            name: 'expiresInHours',
                            label: 'Expires after (hours)',
                            min: 1,
                            max: 336,
                            defaultValue: 72,
                          },
                        ]}
                      />
                    </FormOverlay>
                    <Link
                      className="self-center text-[13px]"
                      href={`/t/${tenantId}/people/invitations`}
                    >
                      Outstanding invitations
                    </Link>
                    <FormOverlay
                      trigger="Change design roles"
                      size="sm"
                      title="Change design roles"
                      description="Product designers and creative directors submit design concepts; creative directors (and owners and admins) approve designs and decide design re-reviews. Nobody approves their own work."
                    >
                      <ActionForm
                        id="design-roles"
                        action={setDesignRolesAction.bind(null, tenantId)}
                        submit="Save design roles"
                        pending="Saving…"
                        fields={[
                          {
                            kind: 'select',
                            name: 'userId',
                            label: 'Person',
                            options: people.members
                              .filter((m) => m.state === 'active')
                              .map((m) => ({ value: m.userId, label: m.displayName })),
                          },
                          {
                            kind: 'checkboxes',
                            name: 'roles',
                            label: 'Design roles (the selection replaces their current roles)',
                            options: [
                              { value: 'product_designer', label: 'Product designer' },
                              { value: 'creative_director', label: 'Creative director' },
                            ],
                          },
                        ]}
                      />
                    </FormOverlay>
                  </span>
                )
              }
            >
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Name</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead className="max-sm:hidden">Membership</TableHead>
                    <TableHead className={`max-sm:hidden ${owner ? '' : 'pr-4'}`}>
                      Design roles
                    </TableHead>
                    {owner && (
                      <TableHead className="pr-4">
                        <span className="sr-only">Access</span>
                      </TableHead>
                    )}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {people.members.map((m) => (
                    <TableRow key={m.userId}>
                      <TableCell className="pl-4 font-medium">
                        {m.displayName}
                        <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                          {label(m.state)}, {designRoles(m.designRoles)}
                        </span>
                        {m.suspension && (
                          <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground">
                            Suspended by {nameOf(m.suspension.by)} {ago(m.suspension.at)}:{' '}
                            <span className="[overflow-wrap:anywhere]">{m.suspension.reason}</span>
                          </span>
                        )}
                        {m.reinstatement && (
                          <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground">
                            Reinstated by {nameOf(m.reinstatement.by)} {ago(m.reinstatement.at)}:{' '}
                            <span className="[overflow-wrap:anywhere]">
                              {m.reinstatement.reason}
                            </span>
                          </span>
                        )}
                      </TableCell>
                      <TableCell>{label(m.role)}</TableCell>
                      <TableCell className="max-sm:hidden">
                        <StatusBadge status={m.state} />
                      </TableCell>
                      <TableCell
                        className={`text-muted-foreground max-sm:hidden ${owner ? '' : 'pr-4'}`}
                      >
                        {designRoles(m.designRoles)}
                      </TableCell>
                      {owner && (
                        <TableCell className="pr-4 text-right">
                          {m.state === 'active' && m.userId !== people.me.id && (
                            <Link
                              href={`/t/${tenantId}/people/${m.userId}/suspend`}
                              aria-label={`Suspend ${m.displayName}`}
                            >
                              Suspend
                            </Link>
                          )}
                          {m.state === 'suspended' && (
                            <Link
                              href={`/t/${tenantId}/people/${m.userId}/reinstate`}
                              aria-label={`Reinstate ${m.displayName}`}
                            >
                              Reinstate
                            </Link>
                          )}
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          </div>
        </div>
        {queue.items.length > 0 && (
          <ListPane
            label="Needs attention"
            title="Needs attention"
            href={`/t/${tenantId}#attention-h`}
            count={queue.items.length}
            currentId={openKey}
            groups={[...new Set(queue.items.map(queueKindLabel))].map((name) => ({
              name,
              items: queue.items
                .filter((i) => queueKindLabel(i) === name)
                .map((i) => {
                  const key = `${i.kind}-${i.record.type}-${i.record.id}`;
                  const sp = new URLSearchParams({
                    ...(company ? { company } : {}),
                    ...(project ? { project } : {}),
                    ...(kind ? { kind } : {}),
                    ...(next ? { next } : {}),
                    open: key,
                  });
                  return {
                    id: key,
                    href: `/t/${tenantId}?${sp.toString()}#attention-h`,
                    title: i.record.title,
                    state: 'pending',
                    right: elapsed(i.waitingSince),
                  };
                }),
            }))}
          />
        )}
      </div>
    </>
  );
}
