import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import {
  ApplicationPage,
  CapabilityRequestList,
  Company,
  ProjectPage,
  ReuseCandidateList,
  ReuseProposalList,
} from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Capability requests' };

const label = (s: string) => cap(s.replace(/_/g, ' '));
import { ActionForm } from '@/components/action-form';
import { createCapabilityAction } from '@/app/reuse-actions';
import { proposeReuseAction } from '@/app/portfolio-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';

export const dynamic = 'force-dynamic';

export default async function Requests({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, list, apps, projects, candidates, proposals] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(CapabilityRequestList, `/v1/companies/${c}/capability-requests`, t).then(must),
    api(ApplicationPage, `/v1/companies/${c}/applications?limit=100`, t).then(must),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t).then(must),
    api(ReuseCandidateList, `/v1/companies/${c}/reuse-candidates`, t).then(must),
    api(ReuseProposalList, `/v1/companies/${c}/reuse-proposals`, t).then(must),
  ]);
  const projectName = new Map(projects.items.map((x) => [x.id, x.name]));
  const titleOf = new Map(list.items.map((r) => [r.id, r.title]));
  const appName = new Map(apps.items.map((a) => [a.id, a.name]));
  const appOptions = apps.items.map((a) => ({ value: a.id, label: a.name }));
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Cross-team requests"
      />
      <p className="hint">
        When your team needs something another team’s application does not offer, ask the owning
        team here. They decide and build it in their own repository; your blocked work resumes when
        they deliver, and the request closes only after your own verification passes.
      </p>
      <section className="section" aria-labelledby="cr-h">
        <h2 id="cr-h">Capability requests</h2>
        {list.items.length === 0 ? (
          <p className="empty">No requests yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">From</th>
                <th scope="col">To</th>
                <th scope="col">State</th>
                <th scope="col">Opened</th>
              </tr>
            </thead>
            <tbody>
              {list.items.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link href={`/t/${tenantId}/cr/${r.id}`}>{r.title}</Link>
                    {r.escalatedAt && <span className="tag tag-stale"> Escalated</span>}
                  </td>
                  <td>{appName.get(r.consumerApplicationId) ?? 'Unknown'}</td>
                  <td>{appName.get(r.providerApplicationId) ?? 'Unknown'}</td>
                  <td>{label(r.state)}</td>
                  <td>{when(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="section" aria-labelledby="reuse-h">
        <h2 id="reuse-h">Recurring needs across applications</h2>
        <p className="hint">
          Groups of three or more requests with similar outcomes (text similarity of{' '}
          {candidates.threshold} or more) that went to two or more applications: the same capability
          may be getting built more than once.
        </p>
        {candidates.groups.length === 0 ? (
          <p className="empty">No recurring needs found.</p>
        ) : (
          candidates.groups.map((g) => (
            <article key={g.requests.map((r) => r.id).join()} className="conn">
              <h3>
                {g.requests.length} requests to {g.providerApplicationIds.length} applications
              </h3>
              <ul>
                {g.requests.map((r) => (
                  <li key={r.id}>
                    <Link href={`/t/${tenantId}/cr/${r.id}`}>{r.title}</Link> —{' '}
                    {appName.get(r.consumerApplicationId) ?? 'Unknown'} asked{' '}
                    {appName.get(r.providerApplicationId) ?? 'Unknown'} ({label(r.state)})
                  </li>
                ))}
              </ul>
            </article>
          ))
        )}
        <h3>Reuse proposals</h3>
        {proposals.items.length === 0 ? (
          <p className="empty">No proposals yet.</p>
        ) : (
          <ul>
            {proposals.items.map((x) => (
              <li key={x.id}>
                {x.requestIds.map((id) => titleOf.get(id) ?? 'request').join(', ')} → owned by{' '}
                {projectName.get(x.proposedOwnerProjectId) ?? 'Unknown'}: {label(x.status)}
                {x.approvalRequestId && (
                  <>
                    {' '}
                    (
                    <Link href={`/t/${tenantId}/approvals/${x.approvalRequestId}`}>
                      approval {x.approvalStatus ?? ''}
                    </Link>
                    )
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {canCreateProjects(tenant.role) && list.items.length > 1 && (
          <ActionForm
            id="reuse"
            action={proposeReuseAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Propose reuse"
            pending="Proposing…"
            fields={[
              {
                kind: 'checkboxes',
                name: 'requestIds',
                label: 'Requests to serve with one capability',
                defaultValues: candidates.groups[0]?.requests.map((r) => r.id) ?? [],
                options: list.items.map((r) => ({ value: r.id, label: r.title })),
              },
              {
                kind: 'select',
                name: 'proposedOwnerProjectId',
                label: 'Team that should own it',
                options: projects.items.map((x) => ({ value: x.id, label: x.name })),
              },
              {
                kind: 'textarea',
                name: 'rationale',
                label: 'Rationale',
                help: 'Someone other than you approves it (architecture.reuse).',
                maxLength: 5000,
              },
            ]}
          />
        )}
      </section>
      {canCreateProjects(tenant.role) && apps.items.length > 1 && (
        <section className="section" aria-labelledby="new-cr-h">
          <h2 id="new-cr-h">Ask another team for a capability</h2>
          <ActionForm
            id="cr"
            action={createCapabilityAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Send request"
            pending="Sending…"
            fields={[
              {
                kind: 'select',
                name: 'requesterProjectId',
                label: 'Your project',
                options: projects.items.map((p) => ({ value: p.id, label: p.name })),
              },
              {
                kind: 'select',
                name: 'consumerApplicationId',
                label: 'Your application',
                options: appOptions,
              },
              {
                kind: 'select',
                name: 'providerApplicationId',
                label: 'Application that should provide it',
                options: appOptions,
              },
              {
                kind: 'text',
                name: 'title',
                label: 'What you need',
                required: true,
                maxLength: 300,
              },
              {
                kind: 'textarea',
                name: 'requestedOutcome',
                label: 'Outcome',
                help: 'What your users can do once this exists.',
                maxLength: 5000,
              },
              {
                kind: 'textarea',
                name: 'acceptanceCriteria',
                label: 'Acceptance criteria',
                help: 'One per line.',
                maxLength: 5000,
              },
              {
                kind: 'textarea',
                name: 'gapEvidence',
                label: 'Why the current interface is not enough',
                help: 'What you checked and what is missing.',
                maxLength: 2000,
              },
              {
                kind: 'select',
                name: 'targetEnvironment',
                label: 'Needed in',
                defaultValue: 'staging',
                options: [
                  { value: 'development', label: 'Development' },
                  { value: 'staging', label: 'Staging' },
                  { value: 'production', label: 'Production' },
                ],
              },
              {
                kind: 'select',
                name: 'dataClassification',
                label: 'Data involved',
                defaultValue: 'internal',
                options: [
                  { value: 'public', label: 'Public' },
                  { value: 'internal', label: 'Internal' },
                  { value: 'confidential', label: 'Confidential' },
                  { value: 'restricted', label: 'Restricted' },
                ],
              },
              {
                kind: 'textarea',
                name: 'blockedTaskIds',
                label: 'Blocked tasks',
                help: 'Optional. Task ids from your project, one per line. They are blocked until delivery.',
                maxLength: 800,
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
