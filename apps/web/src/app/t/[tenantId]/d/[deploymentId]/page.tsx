import Link from 'next/link';
import { ChecksBadge } from '@/components/ci-checks';
import {
  ApplicationDetail,
  Company,
  DeploymentRestoreCandidates,
  DeploymentTrace,
} from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { RailPlace } from '@/components/rail';
import { buttonVariants } from '@/components/ui/button';
import { ReleaseContents, sourceText } from '@/components/releases';
import { VerificationBadge, VerificationSection } from '@/components/deployment-verification';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { promoteVerifiedStagingAction, restoreDeploymentAction } from '@/app/release-actions';
import { randomUUID } from 'node:crypto';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the deployment's target; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; deploymentId: string }>;
}): Promise<Metadata> {
  const { tenantId, deploymentId } = await params;
  // ponytail: a second read of the trace per request; share it with the page if it shows up in
  // timings.
  const r = await api(
    DeploymentTrace,
    `/v1/deployments/${encodeURIComponent(deploymentId)}/trace`,
    {
      tenantId,
    },
  );
  return {
    title: r.ok
      ? `Deployment to ${label(r.data.deployment.environment)}: ${r.data.deployment.revision.slice(0, 12)}`
      : 'Deployment',
  };
}

export const dynamic = 'force-dynamic';

/** A link of the trace that could not be established: shown as unknown, with the reason. */
function Unknown({ reason }: { reason: string }) {
  return (
    <p className="m-0 text-muted-foreground">
      <strong>Unknown.</strong> {reason}
    </p>
  );
}

const H4 = 'm-0 text-sm font-semibold';
const LIST = 'm-0 list-disc pl-5';

/**
 * Trace from a deployed revision (LIF-009): deployment → artifact → repository → pull requests
 * → tasks → tests and evidence → approved design. Links that are not established say so.
 */
export default async function DeploymentTracePage({
  params,
}: {
  params: Promise<{ tenantId: string; deploymentId: string }>;
}) {
  const { tenantId, deploymentId } = await params;
  const t = must(
    await api(DeploymentTrace, `/v1/deployments/${encodeURIComponent(deploymentId)}/trace`, {
      tenantId,
    }),
  );
  const d = t.deployment;
  // Only the breadcrumb needs these names; the page still renders without them.
  const pendingRollback = d.rollsBackDeploymentId !== null && d.status === 'requested';
  const [application, company, tenant, candidates] = await Promise.all([
    api(ApplicationDetail, `/v1/applications/${encodeURIComponent(d.applicationId)}`, {
      tenantId,
    }),
    api(Company, `/v1/companies/${encodeURIComponent(d.companyId)}`, { tenantId }),
    loadTenant(tenantId),
    pendingRollback
      ? api(
          DeploymentRestoreCandidates,
          `/v1/deployments/${encodeURIComponent(d.id)}/restore-candidates`,
          { tenantId },
        )
      : null,
  ]);
  const restoreChoices = candidates?.ok
    ? candidates.data.items.filter((c) => c.deploymentId !== d.restoresDeploymentId)
    : [];
  const applicationName = application.ok ? application.data.application.name : 'Application';
  const companyHref = `/t/${tenantId}/c/${d.companyId}`;
  const title = `Deployment to ${label(d.environment)}: ${d.revision.slice(0, 12)}`;
  return (
    <>
      <RailPlace companyId={d.companyId} label={applicationName} section="portfolio" />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={companyHref}>{company.ok ? company.data.name : 'Company'}</Link> ›{' '}
        <Link href={`${companyHref}/portfolio`}>Portfolio</Link> ›{' '}
        <Link href={`/t/${tenantId}/a/${d.applicationId}?tab=releases`}>{applicationName}</Link> ›{' '}
        <span>{title}</span>
      </nav>
      <PageHead
        title={title}
        meta={
          <>
            <StatusBadge status={d.status} text={label(d.status.replace('_', ' '))} />
            <VerificationBadge summary={t.verification.summary} />
          </>
        }
        actions={
          (d.status === 'requested' || d.status === 'in_progress') && (
            <Link
              data-slot="button"
              className={buttonVariants({ variant: 'outline', size: 'lg' })}
              href={`/t/${tenantId}/a/${d.applicationId}?tab=releases#deployments-h`}
            >
              {d.status === 'requested' ? 'Promote or request approval' : 'Report the outcome'}
            </Link>
          )
        }
      />
      {d.statusDetail && <p className="notice">{d.statusDetail}</p>}
      {pendingRollback && !d.restoresDeploymentId && (
        <p className="notice">
          This rollback was requested before rollbacks named the exact deployment they restore, and
          it matches no single earlier deployment. Choose the deployment to restore before it can be
          promoted.
        </p>
      )}

      <div className="grid gap-5">
        <Section id="details-h" title="Details">
          <dl className="kv px-4 py-3">
            <dt>Artifact digest</dt>
            <dd>
              <Mono>{shortDigest(d.artifactDigest)}</Mono>
            </dd>
            {d.rollsBackDeploymentId && (
              <>
                <dt>Replaces</dt>
                <dd>
                  <Link href={`/t/${tenantId}/d/${d.rollsBackDeploymentId}`}>
                    The deployment live when this rollback was requested
                  </Link>
                </dd>
                <dt>Restores</dt>
                <dd className="grid justify-items-start gap-2">
                  {d.restoresDeploymentId ? (
                    <Link href={`/t/${tenantId}/d/${d.restoresDeploymentId}`}>
                      The earlier deployment of <Mono>{d.revision.slice(0, 12)}</Mono>, exactly this
                      artifact
                    </Link>
                  ) : (
                    <span>Not chosen yet</span>
                  )}
                  {pendingRollback &&
                    canCreateProjects(tenant.role) &&
                    restoreChoices.length > 0 && (
                      <FormOverlay
                        trigger={
                          d.restoresDeploymentId
                            ? 'Restore another deployment'
                            : 'Choose the deployment to restore'
                        }
                        variant="outline"
                        size="sm"
                        title="Choose the deployment to restore"
                        description={`An earlier deployment that went live in ${label(d.environment)} before the one this rollback replaces. Its revision and artifact are restored exactly.`}
                      >
                        <ActionForm
                          id="restore-deployment"
                          action={restoreDeploymentAction.bind(null, tenantId, d.id, d.version)}
                          fields={[
                            {
                              kind: 'select',
                              name: 'restoresDeploymentId',
                              label: 'Deployment to restore',
                              options: restoreChoices.map((c) => ({
                                value: c.deploymentId,
                                label: `${c.revision.slice(0, 12)} (${shortDigest(c.artifactDigest)}), live from ${when(c.finishedAt)}`,
                              })),
                            },
                          ]}
                          confirm={{
                            title: 'Restore this deployment?',
                            description: d.requiresApproval
                              ? 'An approval of another artifact no longer covers this rollback; ask for a new one.'
                              : 'The rollback stays requested; promote it when ready.',
                            action: 'Choose deployment',
                          }}
                          submit="Choose deployment"
                          pending="Saving…"
                        />
                      </FormOverlay>
                    )}
                  {pendingRollback && candidates?.ok && candidates.data.unavailable && (
                    <span className="text-muted-foreground">{candidates.data.unavailable}</span>
                  )}
                </dd>
              </>
            )}
            <dt>External record</dt>
            <dd>
              {d.provider === 'github'
                ? `GitHub deployment ${d.externalId ?? '(not created)'}`
                : d.provider === 'none'
                  ? 'The platform only (no external deployment record)'
                  : 'None yet'}
            </dd>
            <dt>Approval</dt>
            <dd>
              {d.approvalRequestId ? (
                <Link href={`/t/${tenantId}/approvals/${d.approvalRequestId}`}>
                  Approved request
                </Link>
              ) : d.requiresApproval ? (
                'Required; no approved request yet'
              ) : (
                'Not required for this environment'
              )}
            </dd>
            {d.startedAt && (
              <>
                <dt>Started</dt>
                <dd>
                  <span className="tabular-nums">{when(d.startedAt)}</span>
                </dd>
              </>
            )}
          </dl>
        </Section>

        <Section id="artifact-h" title="Artifact and build">
          <div className="grid gap-2 px-4 py-3">
            {t.artifact.status === 'unknown' ? (
              <Unknown reason={t.artifact.reason} />
            ) : (
              <p className="m-0">
                {t.artifact.value.name} <Mono>{shortDigest(t.artifact.value.digest)}</Mono> (
                {t.artifact.value.kind}), from a build by{' '}
                {sourceText(t.artifact.value.build.source)} that {t.artifact.value.build.status}.
              </p>
            )}
            {t.repository.status === 'unknown' ? (
              <Unknown reason={t.repository.reason} />
            ) : (
              <p className="m-0">
                Built from {t.repository.value.ownerName}/{t.repository.value.repoName}.
              </p>
            )}
          </div>
        </Section>

        {t.stagingEvidence?.kind === 'staging' && (
          <Section
            id="staging-evidence-h"
            title="Production from staging"
            count={t.stagingEvidence.productionDeployments.length}
          >
            <div className="grid gap-2 border-b px-4 py-3">
              <p className="m-0">
                {t.stagingEvidence.eligible ? (
                  t.stagingEvidence.reason
                ) : (
                  <span className="text-muted-foreground">
                    <strong>Not verified evidence.</strong> {t.stagingEvidence.reason}
                  </span>
                )}
              </p>
              {t.stagingEvidence.eligible && canCreateProjects(tenant.role) && (
                <div>
                  <ActionForm
                    id="promote-verified-staging"
                    action={promoteVerifiedStagingAction.bind(null, tenantId, d.id)}
                    idempotencyKey={randomUUID()}
                    fields={[]}
                    confirm={{
                      title: 'Promote this verified staging deployment?',
                      description: `A production deployment of exactly this artifact (${d.revision.slice(0, 12)}, ${shortDigest(d.artifactDigest)}) is requested and bound to the check that verified it. Production still needs its approval.`,
                      action: 'Request production deployment',
                    }}
                    submit="Promote this verified staging deployment"
                    pending="Requesting…"
                  />
                </div>
              )}
            </div>
            {t.stagingEvidence.productionDeployments.length === 0 ? (
              <p className="m-0 px-4 py-3 text-muted-foreground">
                No production deployment has been requested from this staging deployment.
              </p>
            ) : (
              <ul className="m-0 grid list-none gap-1 px-4 py-3">
                {t.stagingEvidence.productionDeployments.map((p) => (
                  <li key={p.deploymentId}>
                    <Link href={`/t/${tenantId}/d/${p.deploymentId}`}>
                      Production deployment requested{' '}
                      <span className="tabular-nums">{when(p.createdAt)}</span>
                    </Link>{' '}
                    <span className="text-muted-foreground">
                      ({label(p.status.replace('_', ' '))}
                      {t.stagingEvidence?.kind === 'staging' &&
                      t.stagingEvidence.checkId &&
                      p.checkId !== t.stagingEvidence.checkId
                        ? ', bound to an earlier check'
                        : ''}
                      )
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}
        {t.stagingEvidence?.kind === 'production' && (
          <Section id="staging-evidence-h" title="Staging evidence">
            <div className="grid gap-2 px-4 py-3">
              {t.stagingEvidence.stagingDeploymentId ? (
                <p className="m-0">
                  Promotes{' '}
                  <Link href={`/t/${tenantId}/d/${t.stagingEvidence.stagingDeploymentId}`}>
                    the verified staging deployment of this exact artifact
                  </Link>
                  .
                </p>
              ) : null}
              <p
                className={
                  t.stagingEvidence.holds === false ||
                  (t.stagingEvidence.required &&
                    !t.stagingEvidence.stagingDeploymentId &&
                    d.status === 'requested')
                    ? 'notice m-0'
                    : 'm-0 text-muted-foreground'
                }
              >
                {t.stagingEvidence.reason}
              </p>
            </div>
          </Section>
        )}

        <VerificationSection
          tenantId={tenantId}
          deployment={d}
          v={t.verification}
          write={canCreateProjects(tenant.role)}
        />

        <ReleaseContents tenantId={tenantId} deploymentId={d.id} />

        <Section id="prs-h" title="Pull requests, tasks and evidence">
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">{t.coverage}</p>
          {t.pullRequests.status === 'unknown' ? (
            <div className="px-4 py-5">
              <Unknown reason={t.pullRequests.reason} />
            </div>
          ) : (
            <div className="divide-y">
              {t.pullRequests.value.map((pr) => (
                <article
                  key={pr.id}
                  className="grid gap-2 px-4 py-4"
                  aria-labelledby={`pr-${pr.id}`}
                >
                  <h3 id={`pr-${pr.id}`} className="m-0 text-base font-semibold">
                    <a href={pr.url} rel="noreferrer noopener">
                      Pull request #{pr.number}
                    </a>{' '}
                    ({pr.state}, matched by its{' '}
                    {pr.matchedBy === 'head_sha' ? 'head commit' : 'merge commit'})
                  </h3>
                  <p className="m-0">
                    Task: <Link href={`/t/${tenantId}/task/${pr.task.id}`}>{pr.task.title}</Link> (
                    {pr.task.state.replace('_', ' ')})
                  </p>
                  <p className="m-0">
                    <ChecksBadge status={pr.checksStatus} />
                    {pr.checksCompleteness && pr.checksCompleteness !== 'complete' && (
                      <span className="block text-muted-foreground">
                        The last check read was partial; success cannot be established.
                      </span>
                    )}
                  </p>
                  <h4 className={H4}>Tests and checks</h4>
                  {pr.task.tests.length === 0 ? (
                    <p className="m-0 text-muted-foreground">No test or check evidence recorded.</p>
                  ) : (
                    <ul className={LIST}>
                      {pr.task.tests.map((e) => (
                        <li key={e.id}>
                          {e.evidenceType.replace('_', ' ')} from {e.origin},{' '}
                          <span className="tabular-nums">{when(e.observedAt)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <h4 className={H4}>Other evidence</h4>
                  {pr.task.evidence.length === 0 ? (
                    <p className="m-0 text-muted-foreground">No other evidence recorded.</p>
                  ) : (
                    <ul className={LIST}>
                      {pr.task.evidence.map((e) => (
                        <li key={e.id}>
                          {e.evidenceType.replace('_', ' ')} from {e.origin},{' '}
                          <span className="tabular-nums">{when(e.observedAt)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <h4 className={H4}>Design</h4>
                  {pr.task.design.status === 'unknown' ? (
                    <Unknown reason={pr.task.design.reason} />
                  ) : (
                    <p className="m-0">
                      <Link href={`/t/${tenantId}/design/${pr.task.design.value.briefId}`}>
                        {pr.task.design.value.title}
                      </Link>{' '}
                      (version {pr.task.design.value.version}, {pr.task.design.value.status}).{' '}
                      {pr.task.design.value.approvedConcept.status === 'known'
                        ? `Approved concept: ${pr.task.design.value.approvedConcept.value.title}.`
                        : pr.task.design.value.approvedConcept.reason}
                    </p>
                  )}
                </article>
              ))}
            </div>
          )}
        </Section>
      </div>
    </>
  );
}
