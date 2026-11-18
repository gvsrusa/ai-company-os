import Link from 'next/link';
import { ApplicationDetail, CapabilityRequest } from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Capability request' };

const label = (s: string) => cap(s.replace(/_/g, ' '));
import { ActionForm } from '@/components/action-form';
import {
  capabilityStepAction,
  deliverCapabilityAction,
  escalateCapabilityAction,
  verifyCapabilityAction,
} from '@/app/reuse-actions';
import { consolidateCapabilityAction, scheduleCapabilityAction } from '@/app/portfolio-actions';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';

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

export default async function CapabilityRequestPage({
  params,
}: {
  params: Promise<{ tenantId: string; requestId: string }>;
}) {
  const { tenantId, requestId } = await params;
  const t = { tenantId };
  const [tenant, r] = await Promise.all([
    loadTenant(tenantId),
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
  const versions = provider.interfaces.flatMap((i) =>
    i.versions
      .filter((v) => v.environments.includes(r.targetEnvironment))
      .map((v) => ({ value: v.id, label: `${i.name} ${v.semanticVersion}` })),
  );
  const write = canCreateProjects(tenant.role);
  const manage = canManageCompanies(tenant.role);
  const steps = STEPS[r.state] ?? [];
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
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/c/${consumer.application.companyId}/requests`}>
          Cross-team requests
        </Link>
      </p>
      <h1>{r.title}</h1>
      <dl className="kv">
        <dt>State</dt>
        <dd>
          <span className="tag">{label(r.state)}</span>
          {r.escalatedAt && <span className="tag tag-stale"> Escalated {when(r.escalatedAt)}</span>}
        </dd>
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
          {r.capacityNote && <span className="hint"> — {r.capacityNote}</span>}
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
      <section className="section" aria-labelledby="need-h">
        <h2 id="need-h">What is needed</h2>
        <p>{r.requestedOutcome}</p>
        <ul>
          {r.acceptanceCriteria.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
        <h3>Why the current interface is not enough</h3>
        <p>{r.gapEvidence}</p>
      </section>
      <section className="section" aria-labelledby="blocked-h">
        <h2 id="blocked-h">Blocked work</h2>
        {r.blockedTasks.length === 0 ? (
          <p className="empty">No tasks are waiting on this request.</p>
        ) : (
          <ul>
            {r.blockedTasks.map((b) => (
              <li key={b.id}>
                <Link href={`/t/${tenantId}/task/${b.id}`}>{b.title}</Link> — {label(b.state)}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="section" aria-labelledby="dup-h">
        <h2 id="dup-h">Possible duplicates</h2>
        <p className="hint">
          Open requests to the same application with a similar title and outcome (text similarity of
          0.45 or more). A hint for the owning team, never merged automatically.
        </p>
        {duplicates.length === 0 ? (
          <p className="empty">None found.</p>
        ) : (
          <ul>
            {duplicates.map((d) => (
              <li key={d.id}>
                <Link href={`/t/${tenantId}/cr/${d.id}`}>{d.title}</Link> — {label(d.state)},
                similarity {d.similarity.toFixed(2)}
              </li>
            ))}
          </ul>
        )}
        {manage && consolidatable && duplicates.length > 0 && (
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
        )}
      </section>
      {manage && providerOpen && !r.consolidatedIntoId && (
        <section className="section" aria-labelledby="sched-h">
          <h2 id="sched-h">Schedule (provider)</h2>
          <p className="hint">
            The owning team’s priority, planned date and capacity. Each change is kept in the
            history.
          </p>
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
        </section>
      )}
      {write && steps.length > 0 && (
        <section className="section" aria-labelledby="step-h">
          <h2 id="step-h">Next step</h2>
          <p className="hint">
            Decisions on the provider side are made by the owning team’s owner or admin, never by
            the person who asked.
          </p>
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
        </section>
      )}
      {manage && r.state === 'provider_review' && (
        <section className="section" aria-labelledby="deliver-h">
          <h2 id="deliver-h">Record delivery</h2>
          {versions.length === 0 ? (
            <p className="empty">
              Publish a version of {provider.application.name} for {label(r.targetEnvironment)}{' '}
              first.
            </p>
          ) : (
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
          )}
        </section>
      )}
      {write && (r.state === 'published' || r.state === 'consumer_integration') && (
        <section className="section" aria-labelledby="verify-h">
          <h2 id="verify-h">Verify on the consumer side</h2>
          <p className="hint">
            Record what you actually ran against the delivered version. A failure keeps the request
            open.
          </p>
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
              { kind: 'text', name: 'artifactUri', label: 'Link to results', maxLength: 500 },
              { kind: 'textarea', name: 'reason', label: 'Notes', maxLength: 2000 },
            ]}
          />
        </section>
      )}
      {write && open && (
        <section className="section" aria-labelledby="esc-h">
          <h2 id="esc-h">Escalate</h2>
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
        </section>
      )}
      <section className="section" aria-labelledby="hist-h">
        <h2 id="hist-h">History</h2>
        <ol className="timeline">
          {r.decisions.map((d) => (
            <li key={d.id}>
              <strong>{label(d.kind)}</strong> {when(d.createdAt)}: {d.reason}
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
      </section>
    </>
  );
}
