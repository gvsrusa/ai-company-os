import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  ApprovalRequestList,
  BuildList,
  DeploymentComparison,
  DeploymentList,
} from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import {
  abandonDeploymentAction,
  promoteDeploymentAction,
  reportDeploymentAction,
  requestPromotionAction,
} from '@/app/release-actions';
import { api } from '@/server/api';
import { must } from '@/server/data';

const statusText = (s: string) => label(s.replace('_', ' '));
/** Where a build came from, as people say it. */
export const sourceText = (s: string) =>
  ({ github_actions: 'GitHub Actions', api: 'API', manual: 'Manual' })[s] ?? s;

/**
 * Releases (LIF-009, OPS-003): recorded builds and their artifacts, deployments per environment,
 * promotion (gated environments only through an approved request) and the trace of each one.
 */
export async function Releases({
  tenantId,
  applicationId,
  companyId,
  write,
  promote,
  manage,
}: {
  tenantId: string;
  applicationId: string;
  companyId: string;
  write: boolean;
  promote: boolean;
  /** Owners and admins: abandon a stuck promotion. */
  manage: boolean;
}) {
  // Promotion requests for gated deployments: which are waiting for a decision, which approved.
  const promotions = (status: 'pending' | 'approved') =>
    api(
      ApprovalRequestList,
      `/v1/companies/${encodeURIComponent(companyId)}/approval-requests?status=${status}&limit=100`,
      { tenantId },
    ).then((r) =>
      // null: the list could not be read, so the page falls back to offering every action and
      // lets the API decide, rather than hiding Promote from someone who holds an approval.
      // ponytail: first 100 per status; add a deploymentId filter to the API if that is reached.
      r.ok
        ? new Map(
            r.data.items
              .filter((a) => a.action === 'deployment.promote')
              .map((a) => [String(a.target.deploymentId), a.id]),
          )
        : null,
    );
  const [builds, deployments, pendingFor, approvedFor] = await Promise.all([
    api(BuildList, `/v1/applications/${encodeURIComponent(applicationId)}/builds`, {
      tenantId,
    }).then(must),
    api(DeploymentList, `/v1/applications/${encodeURIComponent(applicationId)}/deployments`, {
      tenantId,
    }).then(must),
    promotions('pending'),
    promotions('approved'),
  ]);
  return (
    <div role="region" aria-label="Releases" className="grid gap-5">
      <Section id="deployments-h" title="Deployments" count={deployments.items.length}>
        {deployments.items.length === 0 ? (
          <p className="m-0 px-4 py-5 text-muted-foreground">
            No deployments recorded. A deployment names a built artifact of a recorded build.
          </p>
        ) : (
          <Table>
            <TableHeader className="max-sm:hidden">
              <TableRow>
                <TableHead className="pl-4">Environment</TableHead>
                <TableHead className="hidden sm:table-cell">Revision</TableHead>
                <TableHead className="hidden lg:table-cell">Artifact</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden lg:table-cell">Recorded on</TableHead>
                <TableHead className="pr-4">Next step</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {deployments.items.map((d) => {
                const row = `${label(d.environment)} ${d.revision.slice(0, 12)}`;
                return (
                  <TableRow
                    key={d.id}
                    className="max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-start max-sm:gap-y-2 max-sm:py-3 max-sm:[&>td]:border-0"
                  >
                    <TableCell className="min-w-28 pl-4 font-semibold whitespace-normal max-sm:h-auto">
                      {label(d.environment)}
                      {d.requiresApproval ? ' (approval required)' : ''}
                      {/* Narrow screens: the revision rides under the environment; the artifact and
                          where it was recorded are on the Trace page. */}
                      <span className="block font-normal sm:hidden">
                        <Mono>{d.revision.slice(0, 12)}</Mono>
                      </span>
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <Mono>{d.revision.slice(0, 12)}</Mono>
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">
                      <Mono>{shortDigest(d.artifactDigest)}</Mono>
                    </TableCell>
                    <TableCell className="whitespace-normal max-sm:h-auto max-sm:pr-4">
                      <StatusBadge status={d.status} text={statusText(d.status)} />
                      {d.statusDetail ? (
                        <p className="mt-1 mb-0 text-muted-foreground">{d.statusDetail}</p>
                      ) : null}
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">
                      {d.provider === 'github'
                        ? `GitHub deployment ${d.externalId ?? '(not created)'}`
                        : d.provider === 'none'
                          ? 'Platform only'
                          : '—'}
                    </TableCell>
                    <TableCell className="pr-4 whitespace-normal max-sm:col-span-2 max-sm:h-auto max-sm:pl-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          className="inline-flex items-center font-normal max-sm:min-h-11"
                          href={`/t/${tenantId}/d/${d.id}`}
                        >
                          Trace<span className="sr-only"> of {row}</span>
                        </Link>
                        {d.status === 'requested' && (
                          <Link
                            className="inline-flex items-center font-normal max-sm:min-h-11"
                            href={`/t/${tenantId}/d/${d.id}#contents-h`}
                          >
                            What&rsquo;s in this release<span className="sr-only"> {row}</span>
                          </Link>
                        )}
                        {d.status === 'requested' && promote && !d.requiresApproval && (
                          <ActionForm
                            id={`promote-${d.id}`}
                            confirm={{
                              title: 'Promote this deployment?',
                              description:
                                'The promotion is recorded and the deployment moves forward. It cannot be taken back.',
                              action: 'Promote',
                            }}
                            action={promoteDeploymentAction.bind(
                              null,
                              tenantId,
                              applicationId,
                              d.id,
                              d.version,
                            )}
                            fields={[]}
                            submit="Promote"
                            secondary
                            compact
                            pending="Promoting…"
                          />
                        )}
                        {d.status === 'requested' &&
                          d.requiresApproval &&
                          pendingFor?.has(d.id) && (
                            <Link href={`/t/${tenantId}/approvals/${pendingFor?.get(d.id)}`}>
                              Approval requested, waiting for a decision
                              <span className="sr-only"> for {row}</span>
                            </Link>
                          )}
                        {d.status === 'requested' &&
                          d.requiresApproval &&
                          write &&
                          !pendingFor?.has(d.id) &&
                          !approvedFor?.has(d.id) && (
                            <FormOverlay
                              trigger={
                                <>
                                  Request approval<span className="sr-only"> for {row}</span>
                                </>
                              }
                              size="sm"
                              title="Request approval"
                              description={`Promotion of ${row} needs an approved request.`}
                            >
                              <ActionForm
                                id={`ask-${d.id}`}
                                action={requestPromotionAction.bind(
                                  null,
                                  tenantId,
                                  companyId,
                                  d.id,
                                )}
                                idempotencyKey={randomUUID()}
                                fields={[
                                  {
                                    kind: 'text',
                                    name: 'reason',
                                    label: 'Why promote this artifact',
                                    required: true,
                                    maxLength: 2000,
                                  },
                                ]}
                                submit="Request approval"
                                pending="Requesting…"
                              />
                            </FormOverlay>
                          )}
                        {d.status === 'requested' &&
                          d.requiresApproval &&
                          promote &&
                          (approvedFor === null || approvedFor.has(d.id)) && (
                            <ActionForm
                              id={`promote-${d.id}`}
                              confirm={{
                                title: 'Promote this deployment?',
                                description:
                                  'The promotion is recorded and the deployment moves forward. It cannot be taken back.',
                                action: 'Promote',
                              }}
                              action={promoteDeploymentAction.bind(
                                null,
                                tenantId,
                                applicationId,
                                d.id,
                                d.version,
                              )}
                              fields={[]}
                              submit="Promote with approval"
                              secondary
                              compact
                              pending="Checking approval…"
                            />
                          )}
                        {d.status === 'in_progress' && d.provider === 'github' && (
                          <span className="text-muted-foreground">
                            The outcome is read from GitHub.
                          </span>
                        )}
                        {d.status === 'in_progress' && d.provider === 'none' && write && (
                          <FormOverlay
                            trigger={
                              <>
                                Report outcome<span className="sr-only"> of {row}</span>
                              </>
                            }
                            size="sm"
                            title="Report outcome"
                            description={`Deployment to ${row}.`}
                          >
                            <ActionForm
                              id={`report-${d.id}`}
                              action={reportDeploymentAction.bind(
                                null,
                                tenantId,
                                applicationId,
                                d.id,
                                d.version,
                              )}
                              fields={[
                                {
                                  kind: 'select',
                                  name: 'outcome',
                                  label: 'Outcome',
                                  options: [
                                    { value: 'succeeded', label: 'Succeeded' },
                                    { value: 'failed', label: 'Failed' },
                                  ],
                                },
                                {
                                  kind: 'text',
                                  name: 'detail',
                                  label: 'Detail',
                                  help: 'Optional.',
                                  maxLength: 1000,
                                },
                              ]}
                              submit="Report outcome"
                              pending="Recording…"
                            />
                          </FormOverlay>
                        )}
                        {(d.status === 'in_progress' || d.status === 'approved') && manage && (
                          <FormOverlay
                            trigger={
                              <>
                                Abandon<span className="sr-only"> {row}</span>
                              </>
                            }
                            variant="destructive"
                            size="sm"
                            title="Abandon deployment"
                            description={`Deployment to ${row}.`}
                          >
                            <ActionForm
                              id={`abandon-${d.id}`}
                              confirm={{
                                title: 'Abandon this deployment?',
                                description: 'The deployment ends here and cannot be resumed.',
                                action: 'Abandon deployment',
                              }}
                              destructive
                              cancelLabel="Keep deployment"
                              action={abandonDeploymentAction.bind(
                                null,
                                tenantId,
                                applicationId,
                                d.id,
                                d.version,
                              )}
                              fields={[
                                {
                                  kind: 'text',
                                  name: 'reason',
                                  label: 'Why abandon it',
                                  help: 'Ends it as failed here; nothing is sent to the provider.',
                                  required: true,
                                  maxLength: 1000,
                                },
                              ]}
                              submit="Abandon"
                              pending="Abandoning…"
                            />
                          </FormOverlay>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Section>
      <Section id="builds-h" title="Builds" count={builds.items.length}>
        {builds.items.length === 0 ? (
          <p className="m-0 px-4 py-5 text-muted-foreground">
            No builds recorded. Pipelines post builds to the API; GitHub Actions runs are read for
            recent pull request heads.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Revision</TableHead>
                <TableHead className="hidden sm:table-cell">Source</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden lg:table-cell">Artifacts</TableHead>
                <TableHead className="hidden pr-4 sm:table-cell">Finished</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {builds.items.map((b) => (
                <TableRow key={b.id}>
                  <TableCell className="pl-4 font-semibold">
                    <Mono>{b.revision.slice(0, 12)}</Mono>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    {b.url ? (
                      <a href={b.url} rel="noreferrer noopener">
                        {b.name ?? sourceText(b.source)}
                      </a>
                    ) : (
                      (b.name ?? sourceText(b.source))
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={b.status} text={statusText(b.status)} />
                    {b.conclusion && b.conclusion !== 'success' ? ` (${b.conclusion})` : ''}
                  </TableCell>
                  <TableCell className="hidden lg:table-cell">
                    {b.artifacts.length === 0
                      ? 'None'
                      : b.artifacts.map((a) => (
                          <div key={a.id}>
                            {a.name} <Mono>{shortDigest(a.digest)}</Mono>
                          </div>
                        ))}
                  </TableCell>
                  <TableCell className="hidden pr-4 sm:table-cell">
                    {b.finishedAt ? (
                      <span className="tabular-nums">{when(b.finishedAt)}</span>
                    ) : (
                      'Not finished'
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
    </div>
  );
}

const CHECKS: Record<string, string> = {
  success: 'succeeded',
  failure: 'failed',
  pending: 'pending',
  neutral: 'neutral',
  unknown: 'unknown',
};

/**
 * "What's in this release": the commit range between a deployment and its base (the live
 * deployment of its environment unless one is named), and the tracked pull requests whose head
 * or merge commit is exactly in that range, with their tasks and checks. Gaps are stated; an
 * unknown range is never shown as an empty one.
 */
export async function ReleaseContents({
  tenantId,
  deploymentId,
}: {
  tenantId: string;
  deploymentId: string;
}) {
  const r = await api(
    DeploymentComparison,
    `/v1/deployments/${encodeURIComponent(deploymentId)}/compare`,
    { tenantId },
  );
  if (!r.ok)
    return (
      <Section id="contents-h" title="What’s in this release">
        <p className="m-0 px-4 py-5 text-muted-foreground">
          The comparison could not be loaded. Reload the page to try again.
        </p>
      </Section>
    );
  const c = r.data;
  const flags = [
    c.coverage.providerUnavailable &&
      'The repository could not be read, so the contents are unknown, not empty.',
    c.coverage.truncated &&
      `The range is longer than the ${c.range.status === 'known' ? c.range.value.commits.length : 0} commits listed; pull requests beyond them are not shown.`,
    c.coverage.divergentHistory &&
      (c.range.status === 'known'
        ? `The live deployment has ${c.range.value.behindBy} commit${c.range.value.behindBy === 1 ? '' : 's'} this one does not; releasing it removes them.`
        : 'The live deployment has commits this one does not.'),
  ].filter((f): f is string => typeof f === 'string');
  const prs = c.pullRequests.status === 'known' ? c.pullRequests.value : null;
  return (
    <Section id="contents-h" title="What’s in this release" {...(prs ? { count: prs.length } : {})}>
      <div className="grid gap-2 border-b px-4 py-3">
        {c.base ? (
          <p className="m-0">
            Compared with{' '}
            <Link href={`/t/${tenantId}/d/${c.base.deploymentId}`}>
              {c.baseSelection === 'environment_live'
                ? `the live ${label(c.base.environment)} deployment`
                : `the ${label(c.base.environment)} deployment`}
            </Link>{' '}
            at <Mono>{c.base.revision.slice(0, 12)}</Mono>
            {c.base.finishedAt ? (
              <>
                , finished <span className="tabular-nums">{when(c.base.finishedAt)}</span>
              </>
            ) : null}
            .{' '}
            {c.range.status === 'known' &&
              (c.range.value.status === 'identical'
                ? 'Same revision: nothing new.'
                : c.range.value.status === 'behind'
                  ? `This deployment is ${c.range.value.behindBy} commit${c.range.value.behindBy === 1 ? '' : 's'} older (a rollback).`
                  : `${c.range.value.aheadBy} commit${c.range.value.aheadBy === 1 ? '' : 's'} newer.`)}
          </p>
        ) : null}
        {c.range.status === 'unknown' && (
          <p className="m-0 text-muted-foreground">
            <strong>Unknown.</strong> {c.range.reason}
          </p>
        )}
        {flags.map((f) => (
          <p key={f} className="notice m-0">
            {f}
          </p>
        ))}
        <p className="m-0 text-muted-foreground">{c.note}</p>
      </div>
      {prs === null ? null : prs.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">
          No tracked pull request has its head or merge commit in this range.
        </p>
      ) : (
        <Table>
          <TableHeader className="max-sm:hidden">
            <TableRow>
              <TableHead className="pl-4">Pull request</TableHead>
              <TableHead className="hidden sm:table-cell">Task</TableHead>
              <TableHead className="pr-4">Checks</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {prs.map((pr) => (
              <TableRow
                key={pr.id}
                className="max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-y-1 max-sm:py-3 max-sm:[&>td]:border-0"
              >
                <TableCell className="pl-4 whitespace-normal max-sm:h-auto">
                  <a href={pr.url} rel="noreferrer noopener">
                    #{pr.number}
                  </a>{' '}
                  <span className="text-muted-foreground">
                    {pr.state}, by its {pr.matchedBy === 'head_sha' ? 'head' : 'merge'} commit{' '}
                    <Mono>
                      {(pr.matchedBy === 'head_sha' ? pr.headSha : (pr.mergeCommitSha ?? '')).slice(
                        0,
                        12,
                      )}
                    </Mono>
                  </span>
                  <span className="block sm:hidden">
                    <Link href={`/t/${tenantId}/task/${pr.task.id}`}>{pr.task.title}</Link>
                  </span>
                </TableCell>
                <TableCell className="hidden whitespace-normal sm:table-cell">
                  <Link href={`/t/${tenantId}/task/${pr.task.id}`}>{pr.task.title}</Link>{' '}
                  <span className="text-muted-foreground">({pr.task.state.replace('_', ' ')})</span>
                </TableCell>
                <TableCell className="pr-4 whitespace-normal max-sm:h-auto">
                  <StatusBadge
                    status={
                      pr.checksStatus === 'success'
                        ? 'succeeded'
                        : pr.checksStatus === 'failure'
                          ? 'failed'
                          : pr.checksStatus === 'pending'
                            ? 'pending'
                            : 'none'
                    }
                    text={`Checks ${CHECKS[pr.checksStatus] ?? pr.checksStatus}`}
                  />
                  <span className="block text-muted-foreground">
                    read <span className="tabular-nums">{when(pr.observedAt)}</span>
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Section>
  );
}
