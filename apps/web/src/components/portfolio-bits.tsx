import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  CapabilityQueue,
  VersionDeprecation,
  type EnvironmentRelease,
  type InterfaceVersion,
} from '@aicos/contracts';
import { ago, label as cap, when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { VerificationBadge } from '@/components/deployment-verification';
import { FormOverlay } from '@/components/overlay';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm, type FieldSpec } from '@/components/action-form';
import {
  completeMigrationAction,
  deprecateVersionAction,
  migrationStatusAction,
  requestRetireExceptionAction,
  retireVersionAction,
} from '@/app/portfolio-actions';
import { api } from '@/server/api';
import { must } from '@/server/data';

const label = (s: string) => cap(s.replace(/_/g, ' '));
const ENVIRONMENTS = ['development', 'staging', 'production'].map((e) => ({
  value: e,
  label: label(e),
}));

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
      <p className="m-0 max-w-[80ch] px-4 py-3 text-muted-foreground">
        Ordered by this team’s priority, then planned date, then age. Impact counts the consuming
        applications waiting on the work, including consolidated requests.
      </p>
      {q.items.length === 0 ? (
        <p className="m-0 border-t px-4 py-5 text-muted-foreground">
          No open requests to this team.
        </p>
      ) : (
        <div className="border-t">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Request</TableHead>
                <TableHead>Priority</TableHead>
                <TableHead>Planned</TableHead>
                <TableHead>Impact</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="pr-4">Age</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.items.map((i) => (
                <TableRow key={i.requestId}>
                  <TableCell className="max-w-96 pl-4 font-medium whitespace-normal">
                    <Link href={`/t/${tenantId}/cr/${i.requestId}`}>{i.title}</Link>
                    {i.capacityNote && (
                      <span className="font-normal text-muted-foreground"> — {i.capacityNote}</span>
                    )}
                  </TableCell>
                  <TableCell className={i.providerPriority == null ? 'text-muted-foreground' : ''}>
                    {i.providerPriority ?? 'Not set'}
                  </TableCell>
                  <TableCell className={i.scheduledFor ? '' : 'text-muted-foreground'}>
                    {i.scheduledFor ? <Mono>{i.scheduledFor}</Mono> : 'Not planned'}
                  </TableCell>
                  <TableCell>
                    {i.consumingApplications}{' '}
                    {i.consumingApplications === 1 ? 'application' : 'applications'}
                    {i.blockedTasks > 0 && `, ${i.blockedTasks} blocked task(s)`}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={i.state} text={label(i.state)} />
                  </TableCell>
                  <TableCell className="pr-4">{i.ageDays} d</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
  return bare ? (
    body
  ) : (
    <Section id="queue-h" title="Requests from other teams">
      {body}
    </Section>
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
  const active = live.filter((v) => v.lifecycle === 'active');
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
  const siblings = (from: string) =>
    active.filter((x) => x.id !== from).map((x) => ({ value: x.id, label: x.semanticVersion }));
  const evidenceFields = (environment: string, urlLabel: string): FieldSpec[] => [
    {
      kind: 'select',
      name: 'evidenceEnvironment',
      label: 'Evidence taken in',
      options: ENVIRONMENTS,
      defaultValue: environment,
    },
    {
      kind: 'text',
      name: 'evidenceOrigin',
      label: 'Source',
      help: 'For example the CI system or repository.',
      required: true,
      maxLength: 200,
    },
    {
      kind: 'text',
      name: 'evidenceArtifactUri',
      label: urlLabel,
      help: 'An http(s) link where the run or change can be inspected.',
      required: true,
      pattern: 'https?://\\S+',
      maxLength: 500,
    },
    {
      kind: 'text',
      name: 'evidenceSha256',
      label: 'Content digest (optional)',
      help: 'sha256:<64 hex> of the report, if you have it.',
      pattern: 'sha256:[0-9a-f]{64}',
      maxLength: 71,
    },
  ];
  return (
    <Section
      id="life-h"
      title="Version lifecycle"
      action={
        manage &&
        active.length > 0 && (
          <div className="flex flex-wrap justify-end gap-2">
            {active.map((v) => (
              <FormOverlay
                key={v.id}
                trigger={`Deprecate ${v.semanticVersion}`}
                size="sm"
                title={`Deprecate ${v.semanticVersion}`}
                description="Deprecating a version creates a migration for every recorded consumer."
              >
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
                        ...active
                          .filter((x) => x.id !== v.id)
                          .map((x) => ({ value: x.id, label: x.semanticVersion })),
                      ],
                    },
                    { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                  ]}
                />
              </FormOverlay>
            ))}
          </div>
        )
      }
    >
      <p className="m-0 max-w-[80ch] px-4 py-3 text-muted-foreground">
        Deprecating a version creates a migration for every recorded consumer. A version retires
        only when every consumer migrated, or with an approved exception for exactly the consumers
        left behind. Retired versions take no new consumers or access grants.
      </p>
      {deprecations.length === 0 ? (
        <p className="m-0 border-t px-4 py-5 text-muted-foreground">No version is deprecated.</p>
      ) : (
        deprecations.map((d) => {
          const left = d.unmigratedConsumerApplicationIds.length;
          return (
            <article
              key={d.interfaceVersionId}
              className="border-t"
              aria-labelledby={`dep-${d.interfaceVersionId}`}
            >
              <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
                <div className="min-w-60 flex-1">
                  <h3 id={`dep-${d.interfaceVersionId}`} className="m-0 text-sm font-medium">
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
                  {d.lifecycle === 'deprecated' && (
                    <p className="mt-2 mb-0 text-muted-foreground">
                      {left === 0
                        ? 'Every consumer has migrated.'
                        : `${left} consumer(s) have not migrated.`}
                    </p>
                  )}
                </div>
                {d.lifecycle === 'deprecated' && ((write && left > 0) || manage) && (
                  <div className="flex flex-wrap gap-2">
                    {write && left > 0 && (
                      <FormOverlay
                        trigger={
                          <>
                            Ask for a retirement exception
                            <span className="sr-only"> for {d.semanticVersion}</span>
                          </>
                        }
                        size="sm"
                        title="Ask for a retirement exception"
                        description={`${d.semanticVersion}: ${left} consumer(s) have not migrated.`}
                      >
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
                      </FormOverlay>
                    )}
                    {manage && (
                      <FormOverlay
                        trigger={
                          <>
                            Retire version<span className="sr-only"> {d.semanticVersion}</span>
                          </>
                        }
                        variant="destructive"
                        size="sm"
                        title={`Retire version ${d.semanticVersion}`}
                        description="A retired version can no longer be used. This cannot be undone."
                      >
                        <ActionForm
                          id={`retire-${d.interfaceVersionId}`}
                          confirm={{
                            title: 'Retire this version?',
                            description:
                              'A retired version can no longer be used. This cannot be undone.',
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
                          fields={[
                            { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                          ]}
                        />
                      </FormOverlay>
                    )}
                  </div>
                )}
              </div>
              {d.migrations.length === 0 ? (
                <p className="m-0 border-t px-4 py-3 text-muted-foreground">
                  No recorded consumers when it was deprecated.
                </p>
              ) : (
                <ul className="m-0 list-none divide-y border-t p-0">
                  {d.migrations.map((m) => (
                    <li
                      key={m.id}
                      id={`migration-${m.id}`}
                      className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <Link href={`/t/${tenantId}/a/${m.consumerApplicationId}`}>
                          {m.consumerName}
                        </Link>{' '}
                        ({label(m.environment)}): <strong>{label(m.status)}</strong> —{' '}
                        <Link href={`/t/${tenantId}/task/${m.migrationTaskId}`}>
                          migration task
                        </Link>{' '}
                        ({label(m.migrationTaskState)})
                        {m.completion && (
                          <span className="block text-muted-foreground">
                            {m.completion.outcome === 'migrated'
                              ? `Now on ${m.completion.replacementSemanticVersion ?? 'Unknown'}`
                              : 'No longer uses this interface'}
                            {', '}
                            {m.completion.evidenceOrigin}
                            {m.completion.evidenceArtifactUri && (
                              <>
                                {' '}
                                <a href={m.completion.evidenceArtifactUri} rel="noreferrer">
                                  {m.completion.outcome === 'migrated'
                                    ? 'consumer tests'
                                    : 'evidence'}
                                  <span className="sr-only"> for {m.consumerName}</span>
                                </a>
                              </>
                            )}
                          </span>
                        )}
                        {m.exceptionApprovalId && (
                          <>
                            {' '}
                            —{' '}
                            <Link href={`/t/${tenantId}/approvals/${m.exceptionApprovalId}`}>
                              exception
                            </Link>
                          </>
                        )}
                      </div>
                      {write &&
                        d.lifecycle === 'deprecated' &&
                        (m.status === 'pending' || m.status === 'in_progress') && (
                          <div className="flex flex-wrap gap-2">
                            {m.status === 'pending' && (
                              <FormOverlay
                                trigger={
                                  <>
                                    Record progress
                                    <span className="sr-only"> for {m.consumerName}</span>
                                  </>
                                }
                                size="sm"
                                title="Record progress"
                                description={`${m.consumerName} (${label(m.environment)}), migrating from ${d.semanticVersion}.`}
                              >
                                <ActionForm
                                  id={`mig-${m.id}`}
                                  action={migrationStatusAction.bind(
                                    null,
                                    tenantId,
                                    interfaceId,
                                    m.id,
                                    m.version,
                                  )}
                                  submit="Mark in progress"
                                  pending="Recording…"
                                  fields={[
                                    { kind: 'hidden', name: 'status', value: 'in_progress' },
                                    {
                                      kind: 'textarea',
                                      name: 'reason',
                                      label: 'Notes',
                                      maxLength: 2000,
                                    },
                                  ]}
                                />
                              </FormOverlay>
                            )}
                            {siblings(d.interfaceVersionId).length > 0 && (
                              <FormOverlay
                                trigger={
                                  <>
                                    Complete migration
                                    <span className="sr-only"> for {m.consumerName}</span>
                                  </>
                                }
                                size="sm"
                                title="Complete migration"
                                description={`${m.consumerName} (${label(m.environment)}) moves off ${d.semanticVersion}. The migration task must be accepted, ${m.consumerName} must already depend on the replacement in ${label(m.environment).toLowerCase()}, and its consumer tests must pass there. Completing retires the old dependency.`}
                              >
                                <ActionForm
                                  id={`done-${m.id}`}
                                  action={completeMigrationAction.bind(
                                    null,
                                    tenantId,
                                    interfaceId,
                                    m.id,
                                    m.version,
                                    {
                                      outcome: 'migrated',
                                      consumerApplicationId: m.consumerApplicationId,
                                      environment: m.environment,
                                    },
                                  )}
                                  submit="Complete migration"
                                  pending="Completing…"
                                  fields={[
                                    {
                                      kind: 'select',
                                      name: 'replacementVersionId',
                                      label: 'Replacement version',
                                      options: siblings(d.interfaceVersionId),
                                      ...(d.replacementVersionId
                                        ? { defaultValue: d.replacementVersionId }
                                        : {}),
                                    },
                                    ...evidenceFields(m.environment, 'Consumer test run URL'),
                                    {
                                      kind: 'checkbox',
                                      name: 'passed',
                                      label: 'Consumer tests passed against the replacement',
                                    },
                                    {
                                      kind: 'textarea',
                                      name: 'reason',
                                      label: 'Summary',
                                      help: 'What changed for this consumer.',
                                      maxLength: 2000,
                                    },
                                  ]}
                                />
                              </FormOverlay>
                            )}
                            <FormOverlay
                              trigger={
                                <>
                                  No longer used
                                  <span className="sr-only"> by {m.consumerName}</span>
                                </>
                              }
                              size="sm"
                              title="Record that the interface is no longer used"
                              description={`${m.consumerName} (${label(m.environment)}) stopped using ${d.semanticVersion} and depends on no other version of this interface there. Cite the change or observation that shows it. This retires the old dependency.`}
                            >
                              <ActionForm
                                id={`rm-${m.id}`}
                                action={completeMigrationAction.bind(
                                  null,
                                  tenantId,
                                  interfaceId,
                                  m.id,
                                  m.version,
                                  {
                                    outcome: 'removed',
                                    consumerApplicationId: m.consumerApplicationId,
                                    environment: m.environment,
                                  },
                                )}
                                submit="Record as removed"
                                pending="Recording…"
                                fields={[
                                  ...evidenceFields(m.environment, 'Evidence URL'),
                                  {
                                    kind: 'textarea',
                                    name: 'reason',
                                    label: 'Summary',
                                    help: 'What changed for this consumer.',
                                    maxLength: 2000,
                                  },
                                ]}
                              />
                            </FormOverlay>
                          </div>
                        )}
                    </li>
                  ))}
                </ul>
              )}
            </article>
          );
        })
      )}
    </Section>
  );
}

/** An approved deployment has not run yet: it waits like a request, it has no outcome. */
function DeployStatus({ status }: { status: string }) {
  return status === 'approved' ? (
    <StatusBadge status="requested" text="Approved" />
  ) : (
    <StatusBadge status={status} text={label(status)} />
  );
}

/**
 * One environment's release status on the Portfolio: the live deployment (revision, outcome,
 * when) and, below it, a later attempt that is not live (e.g. a failed promotion). Each links to
 * its deployment. With no succeeded deployment it says so; nothing is inferred.
 */
export function ReleaseCell({
  tenantId,
  environment,
  release,
}: {
  tenantId: string;
  environment: 'Staging' | 'Production';
  release: z.infer<typeof EnvironmentRelease>;
}) {
  const live = release.lastSuccess.status === 'known' ? release.lastSuccess.value : null;
  const attempt = release.latestAttempt;
  return (
    <span className="inline-grid gap-1">
      {live ? (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link href={`/t/${tenantId}/d/${live.deploymentId}`}>
            <Mono>{live.shortRevision}</Mono>
            <span className="sr-only"> {environment.toLowerCase()} deployment</span>
          </Link>
          <StatusBadge status="succeeded" />
          <VerificationBadge summary={live.verification} />
          <span className="text-[13px] text-muted-foreground tabular-nums">
            {ago(live.finishedAt ?? live.recordedAt)}
          </span>
        </span>
      ) : (
        <span className="text-muted-foreground">Not deployed</span>
      )}
      {attempt && (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link href={`/t/${tenantId}/d/${attempt.deploymentId}`}>
            <Mono>{attempt.shortRevision}</Mono>
            <span className="sr-only"> latest {environment.toLowerCase()} attempt</span>
          </Link>
          <DeployStatus status={attempt.status} />
          <span className="text-[13px] text-muted-foreground tabular-nums">
            {ago(attempt.updatedAt)}
          </span>
        </span>
      )}
    </span>
  );
}
