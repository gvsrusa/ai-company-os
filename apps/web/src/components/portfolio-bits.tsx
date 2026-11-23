import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { CapabilityQueue, VersionDeprecation, type InterfaceVersion } from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import {
  deprecateVersionAction,
  migrationStatusAction,
  requestRetireExceptionAction,
  retireVersionAction,
} from '@/app/portfolio-actions';
import { api } from '@/server/api';
import { must } from '@/server/data';

const label = (s: string) => cap(s.replace(/_/g, ' '));

/** The provider project's queue of open capability requests (CAP-013). */
export async function CapabilityQueueSection({
  tenantId,
  projectId,
  bare = false,
}: {
  tenantId: string;
  projectId: string;
  /** Render only the queue (inside a disclosure that supplies its own heading). */
  bare?: boolean;
}) {
  const q = must(
    await api(CapabilityQueue, `/v1/projects/${encodeURIComponent(projectId)}/capability-queue`, {
      tenantId,
    }),
  );
  const body = (
    <>
      <p className="hint">
        Ordered by this team’s priority, then planned date, then age. Impact counts the consuming
        applications waiting on the work, including consolidated requests.
      </p>
      {q.items.length === 0 ? (
        <p className="empty">No open requests to this team.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Priority</th>
                <th scope="col">Planned</th>
                <th scope="col">Impact</th>
                <th scope="col">State</th>
                <th scope="col">Age</th>
              </tr>
            </thead>
            <tbody>
              {q.items.map((i) => (
                <tr key={i.requestId}>
                  <td>
                    <Link href={`/t/${tenantId}/cr/${i.requestId}`}>{i.title}</Link>
                    {i.capacityNote && <span className="hint"> — {i.capacityNote}</span>}
                  </td>
                  <td>{i.providerPriority ?? 'Not set'}</td>
                  <td>{i.scheduledFor ?? 'Not planned'}</td>
                  <td>
                    {i.consumingApplications}{' '}
                    {i.consumingApplications === 1 ? 'application' : 'applications'}
                    {i.blockedTasks > 0 && `, ${i.blockedTasks} blocked task(s)`}
                  </td>
                  <td>{label(i.state)}</td>
                  <td>{i.ageDays} d</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
  return bare ? (
    body
  ) : (
    <section className="section" aria-labelledby="queue-h">
      <h2 id="queue-h">Requests from other teams</h2>
      {body}
    </section>
  );
}

/** Deprecation, consumer migrations and retirement of one interface's versions (CAP-015). */
export async function VersionLifecycle({
  tenantId,
  companyId,
  interfaceId,
  versions,
  write,
  manage,
}: {
  tenantId: string;
  companyId: string;
  interfaceId: string;
  versions: z.infer<typeof InterfaceVersion>[];
  write: boolean;
  manage: boolean;
}) {
  const live = versions.filter((v) => v.lifecycle !== 'retired');
  const deprecations = await Promise.all(
    versions
      .filter((v) => v.lifecycle !== 'active')
      .map(async (v) =>
        must(
          await api(
            VersionDeprecation,
            `/v1/interface-versions/${encodeURIComponent(v.id)}/migrations`,
            { tenantId },
          ),
        ),
      ),
  );
  const semver = new Map(versions.map((v) => [v.id, v.semanticVersion]));
  return (
    <section className="section" aria-labelledby="life-h">
      <h2 id="life-h">Version lifecycle</h2>
      <p className="hint">
        Deprecating a version creates a migration for every recorded consumer. A version retires
        only when every consumer migrated, or with an approved exception for exactly the consumers
        left behind. Retired versions take no new consumers or access grants.
      </p>
      {deprecations.length === 0 ? (
        <p className="empty">No version is deprecated.</p>
      ) : (
        deprecations.map((d) => (
          <article
            key={d.interfaceVersionId}
            className="conn"
            aria-labelledby={`dep-${d.interfaceVersionId}`}
          >
            <h3 id={`dep-${d.interfaceVersionId}`}>
              {d.semanticVersion}: {label(d.lifecycle)}
            </h3>
            <dl className="kv">
              <dt>Sunset</dt>
              <dd>{d.sunsetDate}</dd>
              <dt>Replacement</dt>
              <dd>
                {d.replacementVersionId
                  ? (semver.get(d.replacementVersionId) ?? 'Unknown')
                  : 'None'}
              </dd>
              {d.retiredAt && (
                <>
                  <dt>Retired</dt>
                  <dd>{when(d.retiredAt)}</dd>
                </>
              )}
            </dl>
            {d.migrations.length === 0 ? (
              <p className="empty">No recorded consumers when it was deprecated.</p>
            ) : (
              <ul>
                {d.migrations.map((m) => (
                  <li key={m.id}>
                    <Link href={`/t/${tenantId}/a/${m.consumerApplicationId}`}>
                      {m.consumerName}
                    </Link>{' '}
                    ({label(m.environment)}): <strong>{label(m.status)}</strong> —{' '}
                    <Link href={`/t/${tenantId}/task/${m.migrationTaskId}`}>migration task</Link> (
                    {label(m.migrationTaskState)})
                    {m.exceptionApprovalId && (
                      <>
                        {' '}
                        —{' '}
                        <Link href={`/t/${tenantId}/approvals/${m.exceptionApprovalId}`}>
                          exception
                        </Link>
                      </>
                    )}
                    {write &&
                      d.lifecycle === 'deprecated' &&
                      (m.status === 'pending' || m.status === 'in_progress') && (
                        <ActionForm
                          id={`mig-${m.id}`}
                          action={migrationStatusAction.bind(
                            null,
                            tenantId,
                            interfaceId,
                            m.id,
                            m.version,
                          )}
                          submit="Record progress"
                          pending="Recording…"
                          fields={[
                            {
                              kind: 'select',
                              name: 'status',
                              label: 'Status',
                              options: [
                                ...(m.status === 'pending'
                                  ? [{ value: 'in_progress', label: 'In progress' }]
                                  : []),
                                { value: 'migrated', label: 'Migrated (task accepted)' },
                              ],
                            },
                            { kind: 'textarea', name: 'reason', label: 'Notes', maxLength: 2000 },
                          ]}
                        />
                      )}
                  </li>
                ))}
              </ul>
            )}
            {d.lifecycle === 'deprecated' && (
              <p className="hint">
                {d.unmigratedConsumerApplicationIds.length === 0
                  ? 'Every consumer has migrated.'
                  : `${d.unmigratedConsumerApplicationIds.length} consumer(s) have not migrated.`}
              </p>
            )}
            {write &&
              d.lifecycle === 'deprecated' &&
              d.unmigratedConsumerApplicationIds.length > 0 && (
                <ActionForm
                  id={`ex-${d.interfaceVersionId}`}
                  action={requestRetireExceptionAction.bind(
                    null,
                    tenantId,
                    companyId,
                    d.interfaceVersionId,
                  )}
                  idempotencyKey={randomUUID()}
                  submit="Ask for a retirement exception"
                  pending="Asking…"
                  fields={[
                    {
                      kind: 'textarea',
                      name: 'reason',
                      label: 'Why retire before these consumers migrate',
                      help: 'Someone other than you decides it (contract.retire_exception).',
                      maxLength: 2000,
                    },
                  ]}
                />
              )}
            {manage && d.lifecycle === 'deprecated' && (
              <ActionForm
                id={`retire-${d.interfaceVersionId}`}
                confirm={{
                  title: 'Retire this version?',
                  description: 'A retired version can no longer be used. This cannot be undone.',
                  action: 'Retire version',
                }}
                destructive
                action={retireVersionAction.bind(
                  null,
                  tenantId,
                  interfaceId,
                  d.interfaceVersionId,
                  d.lifecycleVersion,
                )}
                submit="Retire version"
                pending="Retiring…"
                fields={[{ kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 }]}
              />
            )}
          </article>
        ))
      )}
      {manage &&
        live
          .filter((v) => v.lifecycle === 'active')
          .map((v) => (
            <details key={v.id}>
              <summary>Deprecate {v.semanticVersion}</summary>
              <ActionForm
                id={`deprecate-${v.id}`}
                action={deprecateVersionAction.bind(
                  null,
                  tenantId,
                  interfaceId,
                  v.id,
                  v.lifecycleVersion,
                )}
                submit={`Deprecate ${v.semanticVersion}`}
                pending="Deprecating…"
                fields={[
                  {
                    kind: 'text',
                    name: 'sunsetDate',
                    label: 'Sunset date',
                    help: 'YYYY-MM-DD, after today.',
                    required: true,
                    pattern: '\\d{4}-\\d{2}-\\d{2}',
                    maxLength: 10,
                  },
                  {
                    kind: 'select',
                    name: 'replacementVersionId',
                    label: 'Replacement',
                    options: [
                      { value: '', label: 'None' },
                      ...live
                        .filter((x) => x.id !== v.id && x.lifecycle === 'active')
                        .map((x) => ({ value: x.id, label: x.semanticVersion })),
                    ],
                  },
                  { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                ]}
              />
            </details>
          ))}
    </section>
  );
}
