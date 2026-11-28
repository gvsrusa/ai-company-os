import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { AccessGrantList, ChangeProposalList } from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { VersionTable } from '@/components/impact-versions';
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
import { loadMe, must } from '@/server/data';

const label = (s: string) => cap(s.replace(/_/g, ' '));
const ENVIRONMENTS = [
  { value: 'development', label: 'Development' },
  { value: 'staging', label: 'Staging' },
  { value: 'production', label: 'Production' },
];
const H3 = 'm-0 text-base font-semibold';
const H4 = 'm-0 text-sm font-semibold';
const NONE = 'm-0 text-muted-foreground';
const LIST = 'm-0 list-disc pl-5';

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
  const me = await loadMe();
  const list = must(
    await api(
      ChangeProposalList,
      `/v1/interfaces/${encodeURIComponent(interfaceId)}/change-proposals`,
      { tenantId },
    ),
  );
  return (
    <>
      <Section
        id="cp-h"
        title="Proposed contract changes"
        count={list.items.length}
        action={
          write && (
            <FormOverlay
              kind="sheet"
              trigger="Assess a new contract"
              size="sm"
              title="Assess a new contract"
            >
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
            </FormOverlay>
          )
        }
      >
        <p className="m-0 border-b px-4 py-3 text-muted-foreground">
          A change that breaks, or cannot be classified against, the latest version or any version a
          consumer pins is published only with an approved proposal for exactly the reviewed
          contract, versions and pins. Approval is by someone other than the proposer.
        </p>
        {list.items.length === 0 ? (
          <p className="m-0 px-4 py-5 text-muted-foreground">No proposals.</p>
        ) : (
          <div className="divide-y">
            {list.items.map((p) => {
              const name = `${p.baselineSemanticVersion} → ${p.candidateSemanticVersion}`;
              const findings = p.findings.filter((f) => f.severity !== 'info');
              return (
                <article key={p.id} className="grid gap-3 px-4 py-4" aria-labelledby={`cp-${p.id}`}>
                  <h3 id={`cp-${p.id}`} className={H3}>
                    {name}: {label(p.worstAcrossVersions ?? p.compatibility)}
                  </h3>
                  <dl className="kv">
                    <dt>Status</dt>
                    <dd>
                      <StatusBadge status={p.status} text={label(p.status)} />
                    </dd>
                    <dt>Proposed</dt>
                    <dd>
                      <span className="tabular-nums">{when(p.createdAt)}</span>
                    </dd>
                    <dt>Checked with</dt>
                    <dd title={p.rulesVersion}>
                      Contract diff rules, version {p.rulesVersion.split('@')[1] ?? p.rulesVersion}
                    </dd>
                  </dl>
                  {findings.length > 0 && (
                    <ul className={LIST}>
                      {findings.map((f) => (
                        <li key={`${f.rule}-${f.location}`}>
                          <strong>{label(f.severity)}</strong> <code>{f.location}</code>:{' '}
                          {f.message}
                        </li>
                      ))}
                    </ul>
                  )}
                  <h4 className={H4}>Impact by version</h4>
                  {p.versionComparisons ? (
                    <VersionTable
                      versions={p.versionComparisons}
                      caption={`Impact of ${name} by version`}
                    />
                  ) : (
                    <p className={NONE}>
                      Recorded before pinned versions were compared. Publishing a breaking or
                      unknown change needs a new proposal and a fresh review.
                    </p>
                  )}
                  <h4 className={H4}>Known consumers</h4>
                  {p.knownConsumers.length === 0 ? (
                    <p className={NONE}>None registered.</p>
                  ) : (
                    <ul className={LIST}>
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
                  <h4 className={H4}>Indirect consumers</h4>
                  {p.indirectConsumers.length === 0 ? (
                    <p className={NONE}>None recorded.</p>
                  ) : (
                    <ul className={LIST}>
                      {p.indirectConsumers.map((c) => (
                        <li key={`${c.assetType}-${c.assetId}`}>
                          {c.assetType === 'application' ? (
                            <Link href={`/t/${tenantId}/a/${c.assetId}`}>{c.name}</Link>
                          ) : (
                            c.name
                          )}{' '}
                          ({label(c.assetType)}, {c.depth} {c.depth === 1 ? 'step' : 'steps'} away,
                          via {c.path.map((s) => label(s.relation)).join(' → ')})
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className={NONE}>{p.coverageNote}</p>
                  <div className="flex flex-wrap items-center gap-3">
                    <Link href={`/t/${tenantId}/cp/${p.id}`}>
                      Migration plan<span className="sr-only"> for {name}</span>
                    </Link>
                    {manage && p.status === 'pending_review' && p.proposedBy === me.id && (
                      <span className="text-muted-foreground">
                        You proposed this change, so someone else must decide it.
                      </span>
                    )}
                    {manage && p.status === 'pending_review' && p.proposedBy !== me.id && (
                      <FormOverlay
                        trigger={
                          <>
                            Record decision<span className="sr-only"> on {name}</span>
                          </>
                        }
                        size="sm"
                        title={`Decide ${name}`}
                        description="Approval is by someone other than the proposer."
                      >
                        <ActionForm
                          id={`decide-${p.id}`}
                          action={decideChangeAction.bind(
                            null,
                            tenantId,
                            interfaceId,
                            p.id,
                            p.version,
                          )}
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
                      </FormOverlay>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Section>
      {write && (
        // Stays on the page: the result of a simulation is shown next to the form, and a form in
        // a dialog closes on success.
        <Section id="simulate-h" title="Simulate a change">
          <div className="grid gap-3 px-4 py-3">
            <p className="m-0 text-muted-foreground">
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
          </div>
        </Section>
      )}
    </>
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
  const canRequest = write && interfaces.length > 0;
  return (
    <Section
      id="grants-h"
      title="Access grants"
      count={list.items.length}
      action={
        (canRequest || manage) && (
          <div className="flex flex-wrap gap-2">
            {canRequest && (
              <FormOverlay
                trigger="Request access"
                size="sm"
                title="Request access for this application"
              >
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
              </FormOverlay>
            )}
            {manage && (
              <FormOverlay trigger="Issue credential" size="sm" title="Service credential">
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
              </FormOverlay>
            )}
          </div>
        )
      }
    >
      <p className="m-0 border-b px-4 py-3 text-muted-foreground">
        A deployed application calls another team’s interface only with an approved, expiring grant
        for specific operations, using its own service credential.
      </p>
      {list.items.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">
          No access requested or granted.
          {write &&
            interfaces.length === 0 &&
            ' To request access, first record that this application uses an interface: open the interface, then Record a consumer.'}
        </p>
      ) : (
        <div className="divide-y">
          {list.items.map((g) => {
            const ops = g.operations.join(', ');
            return (
              <article key={g.id} className="grid gap-3 px-4 py-4" aria-labelledby={`gh-${g.id}`}>
                <h3 id={`gh-${g.id}`} className={H3}>
                  {g.consumerApplicationId === applicationId
                    ? 'Uses'
                    : 'Used by another application'}
                  : {ops}
                </h3>
                <dl className="kv">
                  <dt>Status</dt>
                  <dd>
                    <StatusBadge status={g.status} text={label(g.status)} />
                  </dd>
                  <dt>Environment</dt>
                  <dd>{label(g.environment)}</dd>
                  <dt>Justification</dt>
                  <dd>{g.justification}</dd>
                  {g.expiresAt && (
                    <>
                      <dt>Expires</dt>
                      <dd>
                        <span className="tabular-nums">{when(g.expiresAt)}</span>
                      </dd>
                    </>
                  )}
                </dl>
                {manage && g.status === 'requested' && (
                  <div>
                    <FormOverlay
                      trigger={
                        <>
                          Record decision<span className="sr-only"> on access to {ops}</span>
                        </>
                      }
                      size="sm"
                      title="Decide this access request"
                      description={`${ops} in ${label(g.environment)}.`}
                    >
                      <ActionForm
                        id={`grant-${g.id}`}
                        action={decideGrantAction.bind(
                          null,
                          tenantId,
                          applicationId,
                          g.id,
                          g.version,
                        )}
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
                    </FormOverlay>
                  </div>
                )}
                {manage && g.status === 'approved' && (
                  <div>
                    <FormOverlay
                      trigger={
                        <>
                          Revoke access<span className="sr-only"> to {ops}</span>
                        </>
                      }
                      variant="destructive"
                      size="sm"
                      title="Revoke access"
                      description={`${ops} in ${label(g.environment)}.`}
                    >
                      <ActionForm
                        id={`revoke-${g.id}`}
                        confirm={{
                          title: 'Revoke this access?',
                          description: 'The consumer loses access at once.',
                          action: 'Revoke access',
                        }}
                        destructive
                        cancelLabel="Keep access"
                        action={revokeGrantAction.bind(null, tenantId, applicationId, g.id)}
                        submit="Revoke access"
                        pending="Revoking…"
                        fields={[
                          { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                        ]}
                      />
                    </FormOverlay>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </Section>
  );
}
