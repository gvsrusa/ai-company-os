import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { AccessGrantList, ChangeProposalList } from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import {
  decideChangeAction,
  decideGrantAction,
  issueCredentialAction,
  proposeChangeAction,
  simulateChangeAction,
  requestGrantAction,
  revokeGrantAction,
} from '@/app/reuse-actions';
import { api } from '@/server/api';
import { must } from '@/server/data';

const label = (s: string) => cap(s.replace(/_/g, ' '));
const ENVIRONMENTS = [
  { value: 'development', label: 'Development' },
  { value: 'staging', label: 'Staging' },
  { value: 'production', label: 'Production' },
];

/** Change proposals for one interface: impact on known consumers and the approval gate. */
export async function ChangeProposals({
  tenantId,
  interfaceId,
  write,
  manage,
}: {
  tenantId: string;
  interfaceId: string;
  write: boolean;
  manage: boolean;
}) {
  const list = must(
    await api(
      ChangeProposalList,
      `/v1/interfaces/${encodeURIComponent(interfaceId)}/change-proposals`,
      { tenantId },
    ),
  );
  return (
    <section className="section" aria-labelledby="cp-h">
      <h2 id="cp-h">Change proposals</h2>
      <p className="hint">
        Breaking or unclassifiable changes are published only with an approved proposal for exactly
        the reviewed contract. Approval is by someone other than the proposer.
      </p>
      {list.items.length === 0 ? (
        <p className="empty">No proposals.</p>
      ) : (
        list.items.map((p) => (
          <article key={p.id} className="conn" aria-labelledby={`cp-${p.id}`}>
            <h3 id={`cp-${p.id}`}>
              {p.baselineSemanticVersion} → {p.candidateSemanticVersion}: {label(p.compatibility)}
            </h3>
            <dl className="kv">
              <dt>Status</dt>
              <dd>{label(p.status)}</dd>
              <dt>Proposal id</dt>
              <dd>
                <code>{p.id}</code>
              </dd>
              <dt>Proposed</dt>
              <dd>{when(p.createdAt)}</dd>
              <dt>Rules</dt>
              <dd>{p.rulesVersion}</dd>
            </dl>
            {p.findings.filter((f) => f.severity !== 'info').length > 0 && (
              <ul>
                {p.findings
                  .filter((f) => f.severity !== 'info')
                  .map((f) => (
                    <li key={`${f.rule}-${f.location}`}>
                      <strong>{label(f.severity)}</strong> <code>{f.location}</code>: {f.message}
                    </li>
                  ))}
              </ul>
            )}
            <h4>Known consumers</h4>
            {p.knownConsumers.length === 0 ? (
              <p className="empty">None registered.</p>
            ) : (
              <ul>
                {p.knownConsumers.map((c) => (
                  <li key={c.edgeId}>
                    <Link href={`/t/${tenantId}/a/${c.consumerApplicationId}`}>
                      {c.consumerName}
                    </Link>{' '}
                    on {c.semanticVersion} ({label(c.environment)})
                    {c.migrationTaskId && (
                      <>
                        {' '}
                        —{' '}
                        <Link href={`/t/${tenantId}/task/${c.migrationTaskId}`}>
                          migration task
                        </Link>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <h4>Indirect consumers</h4>
            {p.indirectConsumers.length === 0 ? (
              <p className="empty">None recorded.</p>
            ) : (
              <ul>
                {p.indirectConsumers.map((c) => (
                  <li key={`${c.assetType}-${c.assetId}`}>
                    {c.assetType === 'application' ? (
                      <Link href={`/t/${tenantId}/a/${c.assetId}`}>{c.name}</Link>
                    ) : (
                      c.name
                    )}{' '}
                    ({label(c.assetType)}, {c.depth} {c.depth === 1 ? 'step' : 'steps'} away, via{' '}
                    {c.path.map((s) => label(s.relation)).join(' → ')})
                  </li>
                ))}
              </ul>
            )}
            <p className="hint">{p.coverageNote}</p>
            <p>
              <Link href={`/t/${tenantId}/cp/${p.id}`}>Migration plan</Link>
            </p>
            {manage && p.status === 'pending_review' && (
              <ActionForm
                id={`decide-${p.id}`}
                action={decideChangeAction.bind(null, tenantId, interfaceId, p.id, p.version)}
                submit="Record decision"
                pending="Recording…"
                fields={[
                  {
                    kind: 'select',
                    name: 'decision',
                    label: 'Decision',
                    options: [
                      { value: 'approved', label: 'Approve' },
                      { value: 'rejected', label: 'Reject' },
                    ],
                  },
                  { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                ]}
              />
            )}
          </article>
        ))
      )}
      {write && (
        <>
          <h3>Assess a new contract</h3>
          <ActionForm
            id="propose"
            action={proposeChangeAction.bind(null, tenantId, interfaceId)}
            idempotencyKey={randomUUID()}
            submit="Assess impact"
            pending="Comparing…"
            fields={[
              {
                kind: 'text',
                name: 'semanticVersion',
                label: 'Candidate version',
                required: true,
                maxLength: 64,
              },
              {
                kind: 'textarea',
                name: 'contract',
                label: 'Candidate contract (JSON)',
                code: true,
                maxLength: 1_000_000,
              },
            ]}
          />
          <h3>Simulate a change</h3>
          <p className="hint">
            Shows the same impact without recording a proposal, migration tasks or anything else.
          </p>
          <ActionForm
            id="simulate"
            action={simulateChangeAction.bind(null, tenantId, interfaceId)}
            submit="Simulate impact"
            pending="Comparing…"
            fields={[
              {
                kind: 'textarea',
                name: 'contract',
                label: 'Candidate contract (JSON)',
                code: true,
                maxLength: 1_000_000,
              },
            ]}
          />
        </>
      )}
    </section>
  );
}

/** Access this application has requested or been granted, plus requests to it. */
export async function AccessGrants({
  tenantId,
  applicationId,
  interfaces,
  write,
  manage,
}: {
  tenantId: string;
  applicationId: string;
  interfaces: { id: string; name: string }[];
  write: boolean;
  manage: boolean;
}) {
  const list = must(
    await api(
      AccessGrantList,
      `/v1/applications/${encodeURIComponent(applicationId)}/access-grants`,
      { tenantId },
    ),
  );
  return (
    <section className="section" aria-labelledby="grants-h">
      <h2 id="grants-h">Access grants</h2>
      <p className="hint">
        A deployed application calls another team’s interface only with an approved, expiring grant
        for specific operations, using its own service credential.
      </p>
      {list.items.length === 0 ? (
        <p className="empty">No access requested or granted.</p>
      ) : (
        list.items.map((g) => (
          <article key={g.id} className="conn">
            <h3>
              {g.consumerApplicationId === applicationId ? 'Uses' : 'Used by another application'}:{' '}
              {g.operations.join(', ')}
            </h3>
            <dl className="kv">
              <dt>Status</dt>
              <dd>{label(g.status)}</dd>
              <dt>Environment</dt>
              <dd>{label(g.environment)}</dd>
              <dt>Justification</dt>
              <dd>{g.justification}</dd>
              {g.expiresAt && (
                <>
                  <dt>Expires</dt>
                  <dd>{when(g.expiresAt)}</dd>
                </>
              )}
            </dl>
            {manage && g.status === 'requested' && (
              <ActionForm
                id={`grant-${g.id}`}
                action={decideGrantAction.bind(null, tenantId, applicationId, g.id, g.version)}
                submit="Record decision"
                pending="Recording…"
                fields={[
                  {
                    kind: 'select',
                    name: 'decision',
                    label: 'Decision',
                    options: [
                      { value: 'approved', label: 'Approve' },
                      { value: 'rejected', label: 'Reject' },
                    ],
                  },
                  {
                    kind: 'number',
                    name: 'expiresInDays',
                    label: 'Valid for (days)',
                    min: 1,
                    max: 365,
                    defaultValue: 30,
                  },
                  { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                ]}
              />
            )}
            {manage && g.status === 'approved' && (
              <ActionForm
                id={`revoke-${g.id}`}
                confirm={{
                  title: 'Revoke this access?',
                  description: 'The consumer loses access at once.',
                  action: 'Revoke access',
                }}
                destructive
                action={revokeGrantAction.bind(null, tenantId, applicationId, g.id)}
                submit="Revoke access"
                pending="Revoking…"
                fields={[{ kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 }]}
              />
            )}
          </article>
        ))
      )}
      {write && interfaces.length > 0 && (
        <>
          <h3>Request access for this application</h3>
          <ActionForm
            id="grant-new"
            action={requestGrantAction.bind(null, tenantId, applicationId)}
            idempotencyKey={randomUUID()}
            submit="Request access"
            pending="Requesting…"
            fields={[
              {
                kind: 'select',
                name: 'interfaceId',
                label: 'Interface',
                options: interfaces.map((i) => ({ value: i.id, label: i.name })),
              },
              {
                kind: 'select',
                name: 'environment',
                label: 'Environment',
                defaultValue: 'staging',
                options: ENVIRONMENTS,
              },
              {
                kind: 'textarea',
                name: 'operationsText',
                label: 'Operations',
                help: 'One per line, exactly as published, for example GET /orders/{orderId}.',
                maxLength: 4000,
              },
              {
                kind: 'textarea',
                name: 'justification',
                label: 'Why this application needs it',
                maxLength: 2000,
              },
            ]}
          />
        </>
      )}
      {manage && (
        <>
          <h3>Service credential</h3>
          <ActionForm
            id="cred"
            action={issueCredentialAction.bind(null, tenantId, applicationId)}
            submit="Issue credential"
            pending="Issuing…"
            fields={[
              {
                kind: 'select',
                name: 'environment',
                label: 'Environment',
                defaultValue: 'staging',
                options: ENVIRONMENTS,
              },
            ]}
          />
        </>
      )}
    </section>
  );
}
