import Link from 'next/link';
import {
  ApplicationDetail,
  CapabilityQuestion,
  CapabilityRequest,
  Company,
} from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { PageHead, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Badge } from '@/components/ui/badge';
import { ActionForm } from '@/components/action-form';
import { RailPlace } from '@/components/rail';
import {
  assignQuestionAction,
  capabilityStepAction,
  deliverCapabilityAction,
  escalateCapabilityAction,
  verifyCapabilityAction,
} from '@/app/reuse-actions';
import { consolidateCapabilityAction, scheduleCapabilityAction } from '@/app/portfolio-actions';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadMe, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';
import type { z } from 'zod';

/** Page title (WCAG 2.4.2): the request's title; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; requestId: string }>;
}): Promise<Metadata> {
  const { tenantId, requestId } = await params;
  // ponytail: a second read of the request per request; share it with the page if it shows up
  // in timings.
  const r = await api(
    CapabilityRequest,
    `/v1/capability-requests/${encodeURIComponent(requestId)}`,
    { tenantId },
  );
  return { title: r.ok ? r.data.title : 'Capability request' };
}

const label = (s: string) => cap(s.replace(/_/g, ' '));

export const dynamic = 'force-dynamic';

/** Steps each state allows; the API enforces who may take them (provider vs requester). */
const STEPS: Record<string, { value: string; label: string }[]> = {
  submitted: [
    { value: 'triage', label: 'Start triage' },
    { value: 'cancel', label: 'Cancel request' },
  ],
  triage: [
    { value: 'accept', label: 'Accept and create provider task' },
    { value: 'clarify', label: 'Ask for clarification' },
    { value: 'reject', label: 'Reject' },
    { value: 'alternative', label: 'Point to an existing alternative' },
    { value: 'cancel', label: 'Cancel request' },
  ],
  needs_clarification: [
    { value: 'clarified', label: 'Clarification given' },
    { value: 'cancel', label: 'Cancel request' },
  ],
  accepted: [
    { value: 'start', label: 'Start provider work' },
    { value: 'cancel', label: 'Cancel request' },
  ],
  provider_in_progress: [
    { value: 'submit_review', label: 'Submit for provider review' },
    { value: 'cancel', label: 'Cancel request' },
  ],
  provider_review: [{ value: 'rework', label: 'Send back for rework' }],
};

/** Why the question's holder cannot answer now (ADR-0125). */
const STRANDED: Record<NonNullable<z.infer<typeof CapabilityQuestion>['stranded']>, string> = {
  not_a_member: 'no longer a member',
  suspended: 'suspended',
  invited: 'not yet joined',
  role_cannot_answer: 'their role cannot write the catalog',
};

export default async function CapabilityRequestPage({
  params,
}: {
  params: Promise<{ tenantId: string; requestId: string }>;
}) {
  const { tenantId, requestId } = await params;
  const t = { tenantId };
  const [tenant, me, r] = await Promise.all([
    loadTenant(tenantId),
    loadMe(),
    api(CapabilityRequest, `/v1/capability-requests/${encodeURIComponent(requestId)}`, t).then(
      must,
    ),
  ]);
  const [consumer, provider] = await Promise.all([
    api(
      ApplicationDetail,
      `/v1/applications/${encodeURIComponent(r.consumerApplicationId)}`,
      t,
    ).then(must),
    api(
      ApplicationDetail,
      `/v1/applications/${encodeURIComponent(r.providerApplicationId)}`,
      t,
    ).then(must),
  ]);
  const companyId = consumer.application.companyId;
  // Only the breadcrumb needs the company's name; the page still renders without it.
  const [company, questionRes] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t),
    // ADR-0125: the open question and who answers it (the requester, or whom it was handed to).
    r.state === 'needs_clarification'
      ? api(CapabilityQuestion, `/v1/capability-requests/${encodeURIComponent(r.id)}/question`, t)
      : null,
  ]);
  const question = questionRes?.ok ? questionRes.data : null;
  const versions = provider.interfaces.flatMap((i) =>
    i.versions
      .filter((v) => v.environments.includes(r.targetEnvironment))
      .map((v) => ({ value: v.id, label: `${i.name} ${v.semanticVersion}` })),
  );
  const write = canCreateProjects(tenant.role);
  const manage = canManageCompanies(tenant.role);
  // The API's rule: provider steps need an owner/admin who did not ask (nor answered for the
  // asking side); answering a clarification is its holder's (ADR-0125); cancelling is the
  // requester's or a manager's.
  const requester = r.requestedBy === me.id;
  const steps = (STEPS[r.state] ?? []).filter((s) =>
    s.value === 'clarified'
      ? question
        ? question.you.mayAnswer
        : requester
      : s.value === 'cancel'
        ? requester || manage
        : manage && !requester,
  );
  const holder = question
    ? question.assignee.userId === me.id
      ? 'you'
      : question.assignee.displayName
    : 'the requester';
  const waitingOn =
    r.state === 'needs_clarification'
      ? question?.stranded
        ? `${holder}, who cannot answer now (${STRANDED[question.stranded]})`
        : holder
      : 'the provider team’s owner or admin';
  const assignTo = question && (question.you.mayHandOff || question.you.mayRecover);
  // Steps the API allows someone else to take here (provider decisions, or the clarification).
  const othersDecide = (STEPS[r.state] ?? []).some(
    (s) => !steps.includes(s) && s.value !== 'cancel',
  );
  const open = r.state !== 'verified_closed' && r.state !== 'cancelled';
  const providerOpen = [
    'submitted',
    'triage',
    'needs_clarification',
    'accepted',
    'provider_in_progress',
    'provider_review',
  ].includes(r.state);
  const consolidatable =
    !r.consolidatedIntoId &&
    r.consolidatedRequestIds.length === 0 &&
    ['submitted', 'triage', 'needs_clarification'].includes(r.state);
  const duplicates = r.possibleDuplicates ?? [];
  const delivering = manage && r.state === 'provider_review';
  const companyHref = `/t/${tenantId}/c/${companyId}`;
  return (
    <>
      <RailPlace companyId={companyId} label="Cross-team requests" section="requests" />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={companyHref}>{company.ok ? company.data.name : 'Company'}</Link> ›{' '}
        <Link href={`${companyHref}/requests`}>Cross-team requests</Link> › <span>{r.title}</span>
      </nav>
      <PageHead
        title={r.title}
        meta={
          <>
            <StatusBadge status={r.state} text={label(r.state)} />
            {r.escalatedAt && (
              <Badge variant="outline" className="border-warning/40 bg-warning/10 text-warning">
                Escalated {when(r.escalatedAt)}
              </Badge>
            )}
          </>
        }
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write && (
            <>
              {delivering && versions.length > 0 && (
                <FormOverlay trigger="Record delivery" variant="default" title="Record delivery">
                  <ActionForm
                    id="deliver"
                    action={deliverCapabilityAction.bind(null, tenantId, r.id, r.version)}
                    submit="Record delivery"
                    pending="Recording…"
                    fields={[
                      {
                        kind: 'select',
                        name: 'interfaceVersionId',
                        label: 'Published version',
                        options: versions,
                      },
                      {
                        kind: 'textarea',
                        name: 'providerEvidenceIds',
                        label: 'Provider evidence',
                        help: 'Evidence record ids (pull request, test results), one per line.',
                        maxLength: 800,
                      },
                      { kind: 'textarea', name: 'reason', label: 'Notes', maxLength: 2000 },
                    ]}
                  />
                </FormOverlay>
              )}
              {(r.state === 'published' || r.state === 'consumer_integration') && (
                <FormOverlay
                  trigger="Verify on the consumer side"
                  variant="default"
                  title="Verify on the consumer side"
                  description="Record what you actually ran against the delivered version. A failure keeps the request open."
                >
                  <ActionForm
                    id="verify"
                    action={verifyCapabilityAction.bind(null, tenantId, r.id, r.version)}
                    submit="Record verification"
                    pending="Recording…"
                    fields={[
                      {
                        kind: 'select',
                        name: 'result',
                        label: 'Result',
                        options: [
                          { value: 'passed', label: 'Passed' },
                          { value: 'failed', label: 'Failed' },
                        ],
                      },
                      {
                        kind: 'text',
                        name: 'origin',
                        label: 'What ran',
                        help: 'For example ci:analytics-contract-tests.',
                        required: true,
                        maxLength: 200,
                      },
                      {
                        kind: 'text',
                        name: 'artifactUri',
                        label: 'Link to results',
                        maxLength: 500,
                      },
                      { kind: 'textarea', name: 'reason', label: 'Notes', maxLength: 2000 },
                    ]}
                  />
                </FormOverlay>
              )}
              {manage && providerOpen && !r.consolidatedIntoId && (
                <FormOverlay
                  trigger="Schedule (provider)"
                  title="Schedule (provider)"
                  description="The owning team’s priority, planned date and capacity. Each change is kept in the history."
                >
                  <ActionForm
                    id="schedule"
                    action={scheduleCapabilityAction.bind(null, tenantId, r.id, r.version)}
                    submit="Record schedule"
                    pending="Recording…"
                    fields={[
                      {
                        kind: 'select',
                        name: 'providerPriority',
                        label: 'Provider priority',
                        defaultValue: String(r.providerPriority ?? 3),
                        options: [1, 2, 3, 4].map((n) => ({
                          value: String(n),
                          label: n === 1 ? '1 (highest)' : n === 4 ? '4 (lowest)' : String(n),
                        })),
                      },
                      {
                        kind: 'text',
                        name: 'scheduledFor',
                        label: 'Planned for',
                        help: 'Optional date, YYYY-MM-DD.',
                        pattern: '\\d{4}-\\d{2}-\\d{2}',
                        maxLength: 10,
                        defaultValue: r.scheduledFor ?? '',
                      },
                      {
                        kind: 'textarea',
                        name: 'capacityNote',
                        label: 'Capacity note',
                        maxLength: 2000,
                        defaultValue: r.capacityNote ?? '',
                      },
                      { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                    ]}
                  />
                </FormOverlay>
              )}
              {open && (
                <FormOverlay trigger="Escalate" title="Escalate">
                  <ActionForm
                    id="esc"
                    action={escalateCapabilityAction.bind(null, tenantId, r.id)}
                    submit="Escalate"
                    pending="Escalating…"
                    fields={[
                      {
                        kind: 'textarea',
                        name: 'reason',
                        label: 'Why this needs attention',
                        maxLength: 2000,
                      },
                    ]}
                  />
                </FormOverlay>
              )}
            </>
          )
        }
      />

      {delivering && versions.length === 0 && (
        <p className="notice">
          Publish a version of {provider.application.name} for {label(r.targetEnvironment)} first.
        </p>
      )}

      {write && steps.length === 0 && (STEPS[r.state] ?? []).length > 0 && (
        <p className="notice">Waiting for {waitingOn}.</p>
      )}

      {question && (
        <Section
          id="question-h"
          title="Provider question"
          className="mb-5"
          action={
            write &&
            assignTo && (
              <FormOverlay
                trigger={question.you.mayRecover ? 'Recover question' : 'Hand off question'}
                size="sm"
                title={question.you.mayRecover ? 'Recover the question' : 'Hand off the question'}
                description="The teammate becomes the only person who can answer it. The request stays yours, and a later question comes back to the person who asked for the capability."
              >
                {question.eligibleAssignees.length === 0 ? (
                  <p className="m-0 text-muted-foreground">
                    Nobody else can take it: a teammate must be an active member who may write the
                    catalog and who made no provider decision on this request.
                  </p>
                ) : (
                  <ActionForm
                    id="handoff"
                    action={assignQuestionAction.bind(
                      null,
                      tenantId,
                      r.id,
                      question.requestVersion,
                      question.decisionId,
                    )}
                    submit={question.you.mayRecover ? 'Recover question' : 'Hand off'}
                    pending="Handing off…"
                    fields={[
                      {
                        kind: 'select',
                        name: 'assigneeId',
                        label: 'Teammate',
                        options: question.eligibleAssignees.map((p) => ({
                          value: p.userId,
                          label: p.displayName,
                        })),
                      },
                      { kind: 'textarea', name: 'reason', label: 'Why', maxLength: 500 },
                    ]}
                  />
                )}
              </FormOverlay>
            )
          }
        >
          <dl className="kv px-4 py-3">
            <dt>Asked</dt>
            <dd>
              <span className="break-words whitespace-pre-wrap">{question.text}</span>
              <span className="block text-[13px] text-muted-foreground">
                {question.askedBy.displayName}, {when(question.askedAt)}
              </span>
            </dd>
            <dt>Answered by</dt>
            <dd>
              {holder === 'you' ? 'You' : holder}
              {question.stranded && (
                <span className="block text-[13px] text-muted-foreground">
                  Cannot answer now: {STRANDED[question.stranded]}.
                  {question.you.mayRecover
                    ? ' As an owner you can recover the question for an eligible teammate.'
                    : ' An owner can recover the question for an eligible teammate.'}
                </span>
              )}
            </dd>
            <dt>Requested by</dt>
            <dd>{question.requestedBy.displayName}</dd>
            {question.assignments.length > 0 && (
              <>
                <dt>Handoffs</dt>
                <dd>
                  <ol className="m-0 list-none p-0">
                    {question.assignments.map((a) => (
                      <li key={a.id} className="break-words">
                        {a.kind === 'recovery' ? 'Recovered' : 'Handed'} from {a.from.displayName}{' '}
                        to {a.assignee.displayName} by {a.assignedBy.displayName},{' '}
                        <span className="tabular-nums">{when(a.assignedAt)}</span>: {a.reason}
                      </li>
                    ))}
                  </ol>
                </dd>
              </>
            )}
          </dl>
        </Section>
      )}

      {write && steps.length > 0 && (
        <section
          aria-labelledby="step-h"
          className="mb-5 grid gap-3 border-l-2 border-border-strong py-1 pl-4"
        >
          <div>
            <h2 id="step-h" className="m-0 text-sm font-medium">
              Next step
            </h2>
            <p className="m-0 text-muted-foreground">
              {othersDecide
                ? `Waiting for ${waitingOn}. You can still cancel the request.`
                : 'Decisions on the provider side are made by the owning team’s owner or admin, never by the person who asked.'}
            </p>
          </div>
          <div className="max-w-xl">
            <ActionForm
              id="step"
              action={capabilityStepAction.bind(null, tenantId, r.id, r.version)}
              submit="Record step"
              pending="Recording…"
              fields={[
                { kind: 'select', name: 'action', label: 'Step', options: steps },
                { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                ...(r.state === 'triage'
                  ? [
                      {
                        kind: 'select' as const,
                        name: 'alternativeVersionId',
                        label: 'Alternative (only for “Point to an existing alternative”)',
                        options: [{ value: '', label: 'None' }, ...versions],
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        </section>
      )}

      <div className="grid gap-5 md:grid-cols-2">
        <Section id="facts-h" title="Details" className="md:col-span-2">
          <dl className="kv px-4 py-3">
            <dt>Requested by</dt>
            <dd>
              <Link href={`/t/${tenantId}/a/${consumer.application.id}`}>
                {consumer.application.name}
              </Link>{' '}
              ({consumer.owningProject.name})
            </dd>
            <dt>Owning team</dt>
            <dd>
              <Link href={`/t/${tenantId}/a/${provider.application.id}`}>
                {provider.application.name}
              </Link>{' '}
              ({provider.owningProject.name})
            </dd>
            <dt>Needed in</dt>
            <dd>{label(r.targetEnvironment)}</dd>
            <dt>Provider schedule</dt>
            <dd>
              {r.providerPriority === null
                ? 'Not scheduled by the provider'
                : `Priority ${r.providerPriority}${r.scheduledFor ? `, planned for ${r.scheduledFor}` : ''}`}
              {r.capacityNote && <span className="text-muted-foreground"> — {r.capacityNote}</span>}
            </dd>
            {r.consolidatedIntoId && (
              <>
                <dt>Consolidated into</dt>
                <dd>
                  <Link href={`/t/${tenantId}/cr/${r.consolidatedIntoId}`}>Primary request</Link>{' '}
                  (shared provider task and delivery; this request keeps its own verification)
                </dd>
              </>
            )}
            {r.consolidatedRequestIds.length > 0 && (
              <>
                <dt>Also serves</dt>
                <dd>
                  {r.consolidatedRequestIds.map((c, n) => (
                    <span key={c}>
                      {n > 0 && ', '}
                      <Link href={`/t/${tenantId}/cr/${c}`}>request {n + 1}</Link>
                    </span>
                  ))}
                </dd>
              </>
            )}
            <dt>Data</dt>
            <dd>{label(r.dataClassification)}</dd>
            {r.providerTaskId && (
              <>
                <dt>Provider task</dt>
                <dd>
                  <Link href={`/t/${tenantId}/task/${r.providerTaskId}`}>Open task</Link>
                </dd>
              </>
            )}
          </dl>
        </Section>

        <Section id="need-h" title="What is needed" className="md:col-span-2">
          <div className="grid gap-2 px-4 py-3">
            <p className="m-0">{r.requestedOutcome}</p>
            <ul className="m-0 list-disc pl-5">
              {r.acceptanceCriteria.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
            <h3 className="mt-2 mb-0 text-sm font-medium">
              Why the current interface is not enough
            </h3>
            <p className="m-0">{r.gapEvidence}</p>
          </div>
        </Section>

        {r.blockedTasks.length === 0 && duplicates.length === 0 ? (
          <p className="m-0 px-1 text-[13px] text-muted-foreground">
            No tasks are waiting on this request, and there are no similar open requests.
          </p>
        ) : (
          <>
            <Section id="blocked-h" title="Blocked work" count={r.blockedTasks.length}>
              {r.blockedTasks.length === 0 ? (
                <p className="m-0 px-4 py-5 text-muted-foreground">
                  No tasks are waiting on this request.
                </p>
              ) : (
                <ul className="m-0 list-none divide-y p-0">
                  {r.blockedTasks.map((b) => (
                    <li key={b.id} className="px-4 py-2">
                      <Link className="font-medium" href={`/t/${tenantId}/task/${b.id}`}>
                        {b.title}
                      </Link>{' '}
                      — {label(b.state)}
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section
              id="dup-h"
              title="Possible duplicates"
              count={duplicates.length}
              action={
                manage &&
                consolidatable &&
                duplicates.length > 0 && (
                  <FormOverlay trigger="Consolidate" size="sm" title="Consolidate">
                    <ActionForm
                      id="consolidate"
                      action={consolidateCapabilityAction.bind(null, tenantId, r.id, r.version)}
                      submit="Consolidate"
                      pending="Consolidating…"
                      fields={[
                        {
                          kind: 'select',
                          name: 'intoRequestId',
                          label: 'Serve this request through',
                          options: duplicates.map((d) => ({ value: d.id, label: d.title })),
                        },
                        { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                      ]}
                    />
                  </FormOverlay>
                )
              }
            >
              <p className="m-0 border-b px-4 py-3 text-muted-foreground">
                Open requests to the same application with a similar title and similar outcomes. A
                hint for the owning team, never merged automatically.
              </p>
              {duplicates.length === 0 ? (
                <p className="m-0 px-4 py-5 text-muted-foreground">None found.</p>
              ) : (
                <ul className="m-0 list-none divide-y p-0">
                  {duplicates.map((d) => (
                    <li key={d.id} className="px-4 py-2">
                      <Link className="font-medium" href={`/t/${tenantId}/cr/${d.id}`}>
                        {d.title}
                      </Link>{' '}
                      — {label(d.state)}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </>
        )}

        <Section id="hist-h" title="History" className="md:col-span-2">
          <ol className="m-0 list-none divide-y p-0">
            {r.decisions.map((d) => (
              <li key={d.id} className="px-4 py-2">
                <strong>{label(d.kind)}</strong>{' '}
                <span className="tabular-nums">{when(d.createdAt)}</span>: {d.reason}
                {d.kind === 'scheduled' &&
                  ` (priority ${d.providerPriority}${d.scheduledFor ? `, for ${d.scheduledFor}` : ''})`}
                {d.relatedRequestId && (
                  <>
                    {' '}
                    (<Link href={`/t/${tenantId}/cr/${d.relatedRequestId}`}>related request</Link>)
                  </>
                )}
              </li>
            ))}
          </ol>
        </Section>
      </div>
    </>
  );
}
