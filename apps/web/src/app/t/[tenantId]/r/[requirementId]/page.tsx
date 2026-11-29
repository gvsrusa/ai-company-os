import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { Company, Project, RequirementCarryForward, RequirementTrace } from '@aicos/contracts';
import { RailPlace } from '@/components/rail';
import { Pencil } from 'lucide-react';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { unlinkRequirementAction, updateRequirementAction } from '@/app/work-actions';
import { supersedeRequirementAction } from '@/app/requirement-supersede-actions';
import { carryForwardAction } from '@/app/requirement-carry-forward-actions';
import { createFollowUpAction } from '@/app/requirement-follow-up-actions';
import { RequirementLinkPicker } from '@/components/link-picker';
import { personLabel, type People } from '@/components/person';
import type { LinkCandidateType } from '@/app/requirement-link-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import {
  assessmentText,
  citationBreakdown,
  citedText,
  NOT_ASSESSED,
  traceReceiptText,
} from '@/components/acceptance-receipt';
import type { Metadata } from 'next';
import type { z } from 'zod';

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

/**
 * Legal status moves offered by the edit form (the API and the database enforce the same rule).
 * Superseding is Replace or Drop, each with a reason (ADR-0111).
 */
const MOVES: Record<string, { value: string; label: string }[]> = {
  draft: [{ value: 'agreed', label: 'Agreed: the statement is settled' }],
  agreed: [],
  superseded: [],
};

type Trace = z.infer<typeof RequirementTrace>;
type Coverage = NonNullable<Trace['tasks'][number]['acceptance']>['criterionCoverage'];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** ADR-0111: one acceptance's criterion coverage, in the reviewer's words. */
function coverageText(c: Coverage): string {
  if (c.state === 'not_recorded') return 'Criterion assessment never recorded';
  if (c.state === 'assessed')
    return `All ${plural(c.criteria, 'criterion', 'criteria')} assessed as supported`;
  return `${c.unassessed} of ${plural(c.criteria, 'criterion', 'criteria')} left unassessed, ${c.supported} supported`;
}

/** ADR-0111: why this requirement is closed, and what replaced it, if anything did. */
function Lineage({ tenantId, tr }: { tenantId: string; tr: Trace }) {
  const r = tr.requirement;
  const ref = (x: NonNullable<Trace['successor']>) => (
    <>
      <Link href={`/t/${tenantId}/r/${x.id}`}>
        <Mono>{x.key}</Mono>
      </Link>{' '}
      <span className="[overflow-wrap:anywhere]">{x.statement}</span>{' '}
      <StatusBadge status={x.status} />
    </>
  );
  if (!tr.predecessor && r.status !== 'superseded') return null;
  return (
    <Section id="lineage-h" title="Supersession" className="md:col-span-2">
      <dl className="kv px-4 py-3">
        {tr.predecessor && (
          <>
            <dt>Replaces</dt>
            <dd>{ref(tr.predecessor)}</dd>
          </>
        )}
        {r.status === 'superseded' && (
          <>
            <dt>Outcome</dt>
            <dd>
              {r.supersession === 'replaced'
                ? 'Replaced by a new requirement.'
                : r.supersession === 'dropped'
                  ? 'Dropped: nothing replaces it.'
                  : 'Superseded before the reason and any successor were recorded; both are unspecified.'}
            </dd>
            {tr.successor && (
              <>
                <dt>Replaced by</dt>
                <dd>{ref(tr.successor)}</dd>
              </>
            )}
            {r.supersessionReason && (
              <>
                <dt>Reason</dt>
                <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {r.supersessionReason}
                </dd>
              </>
            )}
          </>
        )}
      </dl>
    </Section>
  );
}

type Carry = z.infer<typeof RequirementCarryForward>;

/** ADR-0121: why a task of the predecessor cannot be carried forward, in a few words. */
const INELIGIBLE: Record<Carry['candidates'][number]['eligibility'], string | null> = {
  eligible: null,
  other_project: 'In another project',
  task_state: 'No longer proposed or ready',
  has_run: 'Already run',
  launch_authorized: 'A run is authorized to start',
};

type Candidate = Carry['candidates'][number];

/**
 * ADR-0126: for a task that can no longer be carried forward, a fresh backlog task on the
 * agreed successor. The form starts from the original's title, description and criteria, shows
 * the original and its acceptance for reference, and saves only what the person confirms.
 */
function FollowUpForm({
  tenantId,
  cf,
  prev,
  c,
  people,
}: {
  tenantId: string;
  cf: Carry;
  prev: NonNullable<Carry['predecessor']>;
  c: Candidate;
  people: People;
}) {
  const next = cf.successor;
  return (
    <FormOverlay
      trigger="Create follow-up task"
      size="sm"
      variant="outline"
      title={`Follow up “${c.title}” on ${next.key}`}
      description={`A new backlog task in this project, linked to ${next.key}. The original stays linked to ${prev.key} with its runs, evidence and acceptance; none of it counts for ${next.key}.`}
    >
      <ActionForm
        id={`follow-up-${c.taskId}`}
        action={createFollowUpAction.bind(null, tenantId, next.id, next.version, c.taskId)}
        idempotencyKey={randomUUID()}
        submit="Create task"
        pending="Creating…"
        afterField={{
          name: 'reference',
          node: (
            <dl className="kv m-0">
              <dt>Follows</dt>
              <dd className="[overflow-wrap:anywhere]">
                <Link href={`/t/${tenantId}/task/${c.taskId}`}>{c.title}</Link>{' '}
                <StatusBadge status={c.state} />
              </dd>
              <dt>Its criteria</dt>
              <dd>
                {c.acceptanceCriteria.length === 0 ? (
                  'None recorded'
                ) : (
                  <ul className="m-0 list-disc pl-5">
                    {c.acceptanceCriteria.map((x, i) => (
                      <li key={i} className="[overflow-wrap:anywhere]">
                        {x}
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
              <dt>Its acceptance</dt>
              <dd>{c.acceptance ? traceReceiptText(c.acceptance, people) : 'Never accepted'}</dd>
              <dt>
                <Mono>{next.key}</Mono> agreed <Mono>v{next.version}</Mono>
              </dt>
              <dd className="[overflow-wrap:anywhere]">{next.statement}</dd>
            </dl>
          ),
        }}
        fields={[
          { kind: 'hidden', name: 'reference', value: '' },
          {
            kind: 'text',
            name: 'title',
            label: 'Title',
            required: true,
            maxLength: 300,
            defaultValue: c.title,
          },
          {
            kind: 'textarea',
            name: 'description',
            label: 'Description',
            maxLength: 10000,
            defaultValue: c.description,
          },
          {
            kind: 'textarea',
            name: 'acceptanceCriteria',
            label: 'Acceptance criteria',
            help: `One per line, up to 20. Write them for ${next.key}.`,
            defaultValue: c.acceptanceCriteria.join('\n'),
          },
        ]}
      />
    </FormOverlay>
  );
}

/**
 * ADR-0121: on a successor, the tasks still linked only to the requirement it replaces. The
 * person compares both statements and links chosen unstarted tasks to this one as well; the
 * links to the predecessor, and anything recorded against it, stay.
 */
function CarryForward({
  tenantId,
  cf,
  write,
  people,
  titles,
}: {
  tenantId: string;
  cf: Carry;
  write: boolean;
  people: People;
  titles: Map<string, string>;
}) {
  const prev = cf.predecessor;
  if (!prev || (cf.candidates.length === 0 && cf.records.length === 0 && cf.followUps.length === 0))
    return null;
  const next = cf.successor;
  const eligible = cf.candidates.filter((c) => c.eligibility === 'eligible');
  const agreed = next.status === 'agreed';
  return (
    <Section
      id="carry-h"
      title={`Tasks still on ${prev.key}`}
      count={cf.candidates.length}
      className="md:col-span-2"
      action={
        write &&
        agreed &&
        eligible.length > 0 && (
          <FormOverlay
            trigger="Carry tasks forward"
            size="sm"
            variant="outline"
            title={`Link tasks of ${prev.key} to ${next.key}`}
            description={`The chosen tasks are linked to ${next.key} as well. Their links to ${prev.key}, and what was recorded against it, stay. Only unstarted tasks of this project can be chosen.`}
          >
            <ActionForm
              id="carry-forward"
              action={carryForwardAction.bind(null, tenantId, next.id, next.version, next.key)}
              idempotencyKey={randomUUID()}
              submit={`Link to ${next.key}`}
              pending="Linking…"
              afterField={{
                name: 'statements',
                node: (
                  <dl className="kv m-0">
                    <dt>
                      <Mono>{prev.key}</Mono> replaced <Mono>v{prev.version}</Mono>
                    </dt>
                    <dd className="[overflow-wrap:anywhere]">{prev.statement}</dd>
                    <dt>
                      <Mono>{next.key}</Mono> agreed <Mono>v{next.version}</Mono>
                    </dt>
                    <dd className="[overflow-wrap:anywhere]">{next.statement}</dd>
                  </dl>
                ),
              }}
              fields={[
                { kind: 'hidden', name: 'statements', value: '' },
                {
                  kind: 'checkboxes',
                  name: 'taskIds',
                  label: `Tasks to link to ${next.key}`,
                  options: eligible.map((c) => ({
                    value: c.taskId,
                    label: `${c.title} (${c.state})`,
                  })),
                },
              ]}
            />
          </FormOverlay>
        )
      }
    >
      <p className={NOTE}>
        Linked to <Mono>{prev.key}</Mono>, which this requirement replaces, and not to{' '}
        <Mono>{next.key}</Mono>.{' '}
        {agreed
          ? 'Unstarted tasks of this project can be linked here too; for one that already started, create a follow-up task instead. Nothing recorded against the old requirement counts for this one.'
          : `Agree ${next.key} before carrying tasks forward or creating follow-up tasks.`}
      </p>
      {cf.candidates.length === 0 ? (
        <p className={NONE}>Every task of {prev.key} is linked here too.</p>
      ) : (
        <ul className="m-0 list-none divide-y p-0">
          {cf.candidates.map((c) => (
            <li key={c.taskId} className={ROW}>
              <Link
                className="min-w-40 flex-1 font-semibold"
                href={`/t/${tenantId}/task/${c.taskId}`}
              >
                {c.title}
              </Link>
              {INELIGIBLE[c.eligibility] && (
                <span className="text-muted-foreground">{INELIGIBLE[c.eligibility]}</span>
              )}
              <StatusBadge status={c.state} />
              {c.followUp ? (
                <span className="basis-full text-muted-foreground sm:basis-auto">
                  Follow-up:{' '}
                  <Link href={`/t/${tenantId}/task/${c.followUp.taskId}`}>{c.followUp.title}</Link>
                </span>
              ) : (
                write &&
                agreed &&
                c.eligibility !== 'eligible' &&
                c.eligibility !== 'other_project' && (
                  <FollowUpForm tenantId={tenantId} cf={cf} prev={prev} c={c} people={people} />
                )
              )}
            </li>
          ))}
        </ul>
      )}
      {cf.records.length > 0 && (
        <ul className="m-0 list-none divide-y border-t p-0" aria-label="Carried forward">
          {cf.records.map((x) => (
            <li key={x.id} className={`${ROW} text-muted-foreground`}>
              <span className="min-w-40 flex-1 [overflow-wrap:anywhere]">
                {personLabel(x.createdBy, people)} linked{' '}
                {x.taskIds.map((id) => titles.get(id) ?? 'a task').join(', ')} from{' '}
                <Mono>
                  {prev.key} v{x.predecessorVersion}
                </Mono>{' '}
                to{' '}
                <Mono>
                  {next.key} v{x.successorVersion}
                </Mono>
              </span>
              <span className="tabular-nums">{when(x.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
      {cf.followUps.length > 0 && (
        <ul className="m-0 list-none divide-y border-t p-0" aria-label="Follow-up tasks">
          {cf.followUps.map((f) => (
            <li key={f.id} className={`${ROW} text-muted-foreground`}>
              <span className="min-w-40 flex-1 [overflow-wrap:anywhere]">
                {personLabel(f.createdBy, people)} created{' '}
                <Link href={`/t/${tenantId}/task/${f.taskId}`}>{f.taskTitle}</Link> on{' '}
                <Mono>
                  {next.key} v{f.requirementVersion}
                </Mono>{' '}
                to follow{' '}
                <Link href={`/t/${tenantId}/task/${f.predecessorTaskId}`}>
                  {titles.get(f.predecessorTaskId) ??
                    cf.candidates.find((c) => c.taskId === f.predecessorTaskId)?.title ??
                    'a task'}
                </Link>
              </span>
              <span className="tabular-nums">{when(f.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** One requirement and everything that realizes or proves it (WORK-004). */
export default async function RequirementRecord({
  params,
}: {
  params: Promise<{ tenantId: string; requirementId: string }>;
}) {
  const { tenantId, requirementId } = await params;
  const t = { tenantId };
  const [tenant, people, tr] = await Promise.all([
    loadTenant(tenantId),
    loadPeople(tenantId),
    api(RequirementTrace, `/v1/requirements/${encodeURIComponent(requirementId)}/trace`, t).then(
      must,
    ),
  ]);
  const r = tr.requirement;
  const p = encodeURIComponent(r.projectId);
  const [project, carry] = await Promise.all([
    api(Project, `/v1/projects/${p}`, t).then(must),
    tr.predecessor
      ? api(
          RequirementCarryForward,
          `/v1/requirements/${encodeURIComponent(requirementId)}/carry-forward`,
          t,
        ).then(must)
      : null,
  ]);
  // Names the company in the breadcrumb; the page renders without it.
  const company = await api(Company, `/v1/companies/${encodeURIComponent(project.companyId)}`, t);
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
  /** Opens the searchable picker on one record type (the person can switch type inside). */
  const linkAction = (type: LinkCandidateType, label: string) =>
    write && (
      <FormOverlay
        trigger={label}
        size="sm"
        title={label}
        description="Search this project's records and link one to the requirement. You can switch the record type."
      >
        <RequirementLinkPicker
          tenantId={tenantId}
          requirementId={requirementId}
          initialType={type}
        />
      </FormOverlay>
    );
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
            {tr.acceptanceCitations.acceptedTasks > 0 && (
              <span className="tabular-nums">
                Reviewer cited {tr.acceptanceCitations.acceptedWithCitedEvidence} of{' '}
                {tr.acceptanceCitations.acceptedTasks} accepted
              </span>
            )}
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
        lede={
          tr.successor ? (
            <span>
              Superseded. Use{' '}
              <Link href={`/t/${tenantId}/r/${tr.successor.id}`}>
                <Mono>{tr.successor.key}</Mono>
              </Link>{' '}
              instead.
            </span>
          ) : undefined
        }
        actions={
          write && (
            <>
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
                        'The statement is agreed and frozen. Replace this requirement to change it.',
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
                    ...((MOVES[r.status] ?? []).length
                      ? [
                          {
                            kind: 'select' as const,
                            name: 'status',
                            label: 'Status',
                            defaultValue: '',
                            options: [
                              { value: '', label: `Keep ${r.status}` },
                              ...(MOVES[r.status] ?? []),
                            ],
                          },
                        ]
                      : []),
                  ]}
                />
              </FormOverlay>
              <FormOverlay
                kind="sheet"
                trigger="Replace requirement"
                title={`Replace ${r.key}`}
                description={`Creates a new draft requirement with its own key and supersedes ${r.key}. The new one needs its own agreement, links and evidence; tasks, receipts and plans keep pointing at ${r.key}.`}
              >
                <ActionForm
                  id="requirement-replace"
                  action={supersedeRequirementAction.bind(
                    null,
                    tenantId,
                    requirementId,
                    r.version,
                    'replace',
                  )}
                  idempotencyKey={randomUUID()}
                  submit="Replace requirement"
                  pending="Replacing…"
                  fields={[
                    {
                      kind: 'textarea',
                      name: 'statement',
                      label: 'New requirement statement',
                      required: true,
                      maxLength: 2000,
                      defaultValue: r.statement,
                    },
                    {
                      kind: 'textarea',
                      name: 'rationale',
                      label: 'Rationale for the new requirement',
                      maxLength: 5000,
                      defaultValue: r.rationale,
                    },
                    {
                      kind: 'textarea',
                      name: 'reason',
                      label: `Why ${r.key} is replaced`,
                      required: true,
                      maxLength: 2000,
                    },
                  ]}
                />
              </FormOverlay>
              <FormOverlay
                trigger="Drop requirement"
                variant="ghost"
                title={`Drop ${r.key}`}
                description={`Supersedes ${r.key} with nothing to replace it. Its links and receipts are kept; the trace closes.`}
              >
                <ActionForm
                  id="requirement-drop"
                  action={supersedeRequirementAction.bind(
                    null,
                    tenantId,
                    requirementId,
                    r.version,
                    'drop',
                  )}
                  idempotencyKey={randomUUID()}
                  destructive
                  confirm={{
                    title: `Drop ${r.key}?`,
                    description: 'A dropped requirement cannot be reopened or replaced later.',
                    action: 'Drop requirement',
                  }}
                  submit="Drop requirement"
                  pending="Dropping…"
                  fields={[
                    {
                      kind: 'textarea',
                      name: 'reason',
                      label: `Why ${r.key} is dropped`,
                      required: true,
                      maxLength: 2000,
                    },
                  ]}
                />
              </FormOverlay>
            </>
          )
        }
      />

      <div className="grid gap-5 md:grid-cols-2">
        <Lineage tenantId={tenantId} tr={tr} />
        {carry && (
          <CarryForward
            tenantId={tenantId}
            cf={carry}
            write={write}
            people={people}
            titles={new Map(tr.tasks.map((x) => [x.id, x.title]))}
          />
        )}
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
          action={linkAction('task', 'Link task')}
        >
          <p className={NOTE}>
            Verified needs at least one linked task accepted by its reviewer with recorded evidence.
            {tr.acceptanceCitations.acceptedTasks > 0 &&
              ` Separately, ${citedText(tr.acceptanceCitations)}, cited on the acceptance receipt. ${citationBreakdown(tr.acceptanceCitations)} A receipt shows what the reviewer consulted, not that every criterion passed.`}
            {tr.criterionCoverage.acceptances > 0 &&
              ` Criterion coverage, as each reviewer recorded it for the task's own criteria: ${plural(tr.criterionCoverage.fullyAssessed, 'acceptance', 'acceptances')} fully assessed, ${tr.criterionCoverage.withUnassessed} with criteria left unassessed, ${tr.criterionCoverage.notRecorded} never assessed (${plural(tr.criterionCoverage.criteriaSupported, 'criterion', 'criteria')} supported, ${tr.criterionCoverage.criteriaUnassessed} unassessed). This covers the tasks' criteria; it does not show that each criterion proves this requirement.`}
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
                  {x.acceptance && (
                    <div className="w-full text-muted-foreground">
                      <p className="m-0">
                        {traceReceiptText(x.acceptance, people)}{' '}
                        <Link href={`/t/${tenantId}/task/${x.id}#receipt-h`}>
                          Open receipt<span className="sr-only"> for {x.title}</span>
                        </Link>
                      </p>
                      {x.acceptance.citedEvidence.length > 0 && (
                        <ul className="m-0 list-disc pl-5">
                          {x.acceptance.citedEvidence.map((e) => (
                            <li key={e.evidenceId}>
                              Cited {e.evidenceType.replace(/_/g, ' ')} from {e.origin}
                              {e.contentSha256 && (
                                <>
                                  , digest <Mono>{e.contentSha256.slice(0, 19)}</Mono>
                                </>
                              )}
                              , observed{' '}
                              {e.observedAt ? (
                                <span className="tabular-nums">{when(e.observedAt)}</span>
                              ) : (
                                'at a time not kept'
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                      {x.acceptance.criterionAssessments ? (
                        <details className="mt-1">
                          <summary
                            className={
                              x.acceptance.criterionCoverage.state === 'unassessed'
                                ? 'cursor-pointer text-warning'
                                : 'cursor-pointer'
                            }
                          >
                            {coverageText(x.acceptance.criterionCoverage)}, as recorded by{' '}
                            {personLabel(x.acceptance.acceptedBy, people)}
                            <span className="sr-only"> of {x.title}</span>
                          </summary>
                          <ol
                            className="m-0 list-decimal pl-5"
                            aria-label={`Criteria of ${x.title}`}
                          >
                            {x.acceptance.criterionAssessments.map((a) => (
                              <li key={a.position} className="[overflow-wrap:anywhere]">
                                {a.criterion}:{' '}
                                {assessmentText(a, x.acceptance?.citedEvidence ?? [])}
                              </li>
                            ))}
                          </ol>
                        </details>
                      ) : (
                        <p className="m-0">{NOT_ASSESSED}</p>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section
          id="trace-briefs-h"
          title="Design briefs"
          count={tr.designBriefs.length}
          action={linkAction('design_brief', 'Link design brief')}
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
          action={linkAction('pull_request', 'Link pull request directly')}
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
                      ({x.state}, checks {x.checksStatus}
                      {x.checksCompleteness && x.checksCompleteness !== 'complete'
                        ? ', partial read'
                        : ''}
                      ){x.linkId ? ' linked directly' : ' through a linked task'}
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
          action={linkAction('interface_version', 'Link interface version')}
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
          action={linkAction('evidence', 'Link evidence directly')}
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
