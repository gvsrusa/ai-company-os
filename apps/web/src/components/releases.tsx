import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  ApplicationReleasePolicy,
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
import { ChecksBadge, checksCoverage } from '@/components/ci-checks';
import { ActionForm } from '@/components/action-form';
import {
  abandonDeploymentAction,
  promoteDeploymentAction,
  reportDeploymentAction,
  requestPromotionAction,
  setReleasePolicyAction,
  syncBuildsAction,
} from '@/app/release-actions';
import { api } from '@/server/api';
import { must } from '@/server/data';

const statusText = (s: string) => label(s.replace('_', ' '));
/** How completely a sync read one revision's runs (ADR-0085). */
const coverageText = (c: string) =>
  ({ complete: 'read completely', partial: 'read in part', unavailable: 'not read' })[c] ?? c;
const syncResultText = (r: string) =>
  ({
    runs_found: 'runs found',
    none: 'no runs for any inspected revision',
    incomplete: 'no runs found, but not every revision was read completely',
  })[r] ?? r;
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
  repositories = [],
}: {
  tenantId: string;
  applicationId: string;
  companyId: string;
  write: boolean;
  promote: boolean;
  /** Owners and admins: abandon a stuck promotion, set the release policy, read CI runs. */
  manage: boolean;
  /** The application's GitHub repositories, whose Actions runs can be read. */
  repositories?: { id: string; name: string }[];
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
  const [builds, deployments, pendingFor, approvedFor, policy] = await Promise.all([
    api(BuildList, `/v1/applications/${encodeURIComponent(applicationId)}/builds`, {
      tenantId,
    }).then(must),
    api(DeploymentList, `/v1/applications/${encodeURIComponent(applicationId)}/deployments`, {
      tenantId,
    }).then(must),
    promotions('pending'),
    promotions('approved'),
    api(
      ApplicationReleasePolicy,
      `/v1/applications/${encodeURIComponent(applicationId)}/release-policy`,
      { tenantId },
    ),
  ]);
  const syncOf = new Map(builds.syncs.map((x) => [x.repositoryId, x]));
  return (
    <div role="region" aria-label="Releases" className="grid gap-5">
      <Section id="deployments-h" title="Deployments" count={deployments.items.length}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-3">
          <p className="m-0">
            {!policy.ok
              ? 'The release policy could not be loaded.'
              : policy.data.requireVerifiedStaging
                ? 'Production takes only an artifact verified in staging: promote it from the verified staging deployment’s trace. Rollbacks restore an earlier production deployment as before.'
                : 'Production takes any succeeded build’s artifact. A verified staging deployment can still be promoted from its trace.'}
          </p>
          {policy.ok && manage && (
            <FormOverlay
              trigger="Release policy"
              variant="outline"
              size="sm"
              title="Release policy"
              description="Whether forward production releases must be an artifact verified in staging."
            >
              <ActionForm
                id="release-policy"
                action={setReleasePolicyAction.bind(
                  null,
                  tenantId,
                  applicationId,
                  policy.data.version,
                )}
                fields={[
                  {
                    kind: 'select',
                    name: 'requireVerifiedStaging',
                    label: 'Production releases',
                    options: [
                      { value: 'required', label: 'Only artifacts verified in staging' },
                      { value: 'optional', label: 'Any succeeded build' },
                    ],
                    defaultValue: policy.data.requireVerifiedStaging ? 'required' : 'optional',
                  },
                ]}
                submit="Save policy"
                pending="Saving…"
              />
            </FormOverlay>
          )}
        </div>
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
        {repositories.length > 0 && (
          <div className="grid gap-3 border-b px-4 py-3">
            {repositories.map((repo) => {
              const sync = syncOf.get(repo.id);
              const partial = sync ? sync.revisions.filter((r) => r.coverage !== 'complete') : [];
              return (
                <div key={repo.id} className="grid gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                    <p className="m-0">
                      <span className="font-semibold">{repo.name}</span>{' '}
                      {sync ? (
                        <>
                          GitHub Actions read{' '}
                          <span className="tabular-nums">{when(sync.observedAt)}</span>:{' '}
                          {syncResultText(sync.result)}.
                        </>
                      ) : (
                        <span className="text-muted-foreground">
                          GitHub Actions runs have not been read.
                        </span>
                      )}
                    </p>
                    {manage && (
                      <ActionForm
                        id={`sync-${repo.id}`}
                        action={syncBuildsAction.bind(null, tenantId, applicationId, repo.id)}
                        fields={[]}
                        submit={
                          <>
                            Read GitHub Actions runs<span className="sr-only"> of {repo.name}</span>
                          </>
                        }
                        secondary
                        compact
                        pending="Reading…"
                      />
                    )}
                  </div>
                  {sync && (
                    <details>
                      <summary className="cursor-pointer">
                        {sync.revisions.length} revision{sync.revisions.length === 1 ? '' : 's'}{' '}
                        inspected
                        {partial.length > 0 ? `, ${partial.length} not read completely` : ''}
                      </summary>
                      <ul className="m-0 mt-2 grid list-none gap-1 p-0">
                        {sync.revisions.map((r) => (
                          <li key={r.revision}>
                            <Mono>{r.revision.slice(0, 12)}</Mono>{' '}
                            <span className="text-muted-foreground">
                              {r.runs} run attempt{r.runs === 1 ? '' : 's'},{' '}
                              {coverageText(r.coverage)}
                              {r.reason ? ` (${r.reason})` : ''}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              );
            })}
            <p className="m-0 text-muted-foreground">{builds.syncScope}</p>
          </div>
        )}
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
                    {/* Narrow screens: which run (and attempt) rides under the revision. */}
                    <span className="block font-normal text-muted-foreground sm:hidden">
                      {b.name ?? sourceText(b.source)}
                      {b.runAttempt ? `, attempt ${b.runAttempt}` : ''}
                    </span>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    {b.url ? (
                      <a href={b.url} rel="noreferrer noopener">
                        {b.name ?? sourceText(b.source)}
                      </a>
                    ) : (
                      (b.name ?? sourceText(b.source))
                    )}
                    {b.runAttempt ? (
                      <span className="text-muted-foreground">, attempt {b.runAttempt}</span>
                    ) : b.source === 'github_actions' ? (
                      <span className="text-muted-foreground">, attempt not recorded</span>
                    ) : null}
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
                    {b.startedAt && (
                      <span className="block text-muted-foreground">
                        started <span className="tabular-nums">{when(b.startedAt)}</span>
                      </span>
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
                  <ChecksBadge status={pr.checksStatus} />
                  {pr.checksCompleteness && pr.checksCompleteness !== 'complete' && (
                    <span className="block text-muted-foreground">
                      {checksCoverage({
                        status: pr.checksStatus,
                        completeness: pr.checksCompleteness,
                        runs: pr.checks.length,
                      })}
                    </span>
                  )}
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
