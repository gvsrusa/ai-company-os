import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  ApplicationReleasePolicy,
  ApprovalRequestList,
  Build,
  BuildList,
  CiHistoryLoadList,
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
  requestDeploymentAction,
  requestPromotionAction,
  setReleasePolicyAction,
  syncBuildsAction,
  loadCiHistoryAction,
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
/** A CI history load's outcome (ADR-0091), as people say it. */
const historyResultText = (r: string) =>
  ({
    complete: 'every attempt recorded',
    gaps: 'some attempts could not be recorded',
    budget_exhausted: 'request budget spent before every attempt was read',
    interrupted: 'stopped before every attempt was read',
  })[r] ?? r;
const attemptText = (o: string) =>
  ({
    fetched: 'read now',
    listed: 'latest attempt',
    already_recorded: 'already recorded',
    missing: 'gap: no longer on GitHub',
    refused: 'gap: GitHub refused',
    mismatch: 'gap: GitHub answered for something else',
    not_read: 'not read yet',
  })[o] ?? o;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  selectedBuild,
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
  /** ADR-0095: a build opened by id (from search); shown and marked even past the newest 100. */
  selectedBuild?: string | undefined;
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
  const selectedId = selectedBuild && UUID.test(selectedBuild) ? selectedBuild : null;
  const [builds, deployments, pendingFor, approvedFor, policy, history, picked] = await Promise.all(
    [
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
      api(CiHistoryLoadList, `/v1/applications/${encodeURIComponent(applicationId)}/ci-history`, {
        tenantId,
      }).then((r) => (r.ok ? r.data.items : [])),
      selectedId
        ? api(Build, `/v1/builds/${encodeURIComponent(selectedId)}`, { tenantId }).then(
            (r): BuildItem | null =>
              r.ok
                ? r.data.applicationId === applicationId
                  ? r.data
                  : null
                : r.status === 404
                  ? null
                  : must(r),
          )
        : Promise.resolve(null),
    ],
  );
  // The selected build is always listed, first when it is older than the newest 100 shown.
  const buildRows =
    picked && !builds.items.some((b) => b.id === picked.id)
      ? [picked, ...builds.items]
      : builds.items;
  // ADR-0091: the newest GitHub Actions build of each revision offers "Load CI history".
  const seenRevisions = new Set<string>();
  const historyFor = new Set<string>();
  for (const b of builds.items)
    if (b.source === 'github_actions' && !seenRevisions.has(b.revision)) {
      seenRevisions.add(b.revision);
      historyFor.add(b.id);
    }
  const appPage = `/t/${tenantId}/a/${applicationId}`;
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
      <Section id="builds-h" title="Builds" count={buildRows.length}>
        {selectedBuild !== undefined && (
          <p className="m-0 border-b px-4 py-3" role={picked ? 'status' : 'alert'}>
            {picked ? (
              <>
                Showing build <Mono>{picked.id.slice(0, 8)}</Mono> of{' '}
                <Mono>{picked.revision.slice(0, 12)}</Mono>, marked in the list below.
              </>
            ) : (
              'The build in this link is not a build of this application, or you cannot open it. No other build is selected in its place.'
            )}
          </p>
        )}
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
        {history.length > 0 && (
          <div className="grid gap-2 border-b px-4 py-3">
            <p className="m-0 font-semibold">CI history loaded</p>
            <ul className="m-0 grid list-none gap-2 p-0">
              {history.map((h) => {
                const gaps = h.attempts.filter((a) =>
                  ['missing', 'refused', 'mismatch', 'not_read'].includes(a.outcome),
                );
                return (
                  <li key={h.id}>
                    <details>
                      <summary className="cursor-pointer">
                        <Mono>{h.revision.slice(0, 12)}</Mono>{' '}
                        <span className="tabular-nums">{when(h.observedAt)}</span>:{' '}
                        {historyResultText(h.result)}
                        <span className="text-muted-foreground">
                          {' '}
                          · run listing {coverageText(h.listing.coverage)}
                        </span>
                      </summary>
                      <div className="mt-2 grid gap-1">
                        {h.listing.reason && (
                          <p className="m-0 text-muted-foreground [overflow-wrap:anywhere]">
                            {h.listing.reason}
                          </p>
                        )}
                        <ul className="m-0 grid list-none gap-1 p-0">
                          {h.attempts.map((a) => (
                            <li
                              key={`${a.runId}:${a.attempt}`}
                              className="[overflow-wrap:anywhere]"
                            >
                              Run <Mono>{a.runId}</Mono> attempt {a.attempt}:{' '}
                              <span
                                className={
                                  gaps.includes(a) ? 'text-warning' : 'text-muted-foreground'
                                }
                              >
                                {attemptText(a.outcome)}
                              </span>
                              {a.reason ? (
                                <span className="text-muted-foreground"> ({a.reason})</span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    </details>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {buildRows.length === 0 ? (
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
                <TableHead className="hidden sm:table-cell">Finished</TableHead>
                {write && <TableHead className="pr-4">Next step</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {buildRows.map((b) => (
                <TableRow
                  key={b.id}
                  id={`build-${b.id}`}
                  {...(b.id === picked?.id
                    ? { 'data-state': 'selected', 'aria-current': 'true' as const }
                    : {})}
                >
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
                  <TableCell className="hidden sm:table-cell">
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
                  {write && (
                    <TableCell className="pr-4 whitespace-normal">
                      {manage && historyFor.has(b.id) && (
                        <div className="mb-1.5">
                          <ActionForm
                            id={`history-${b.id}`}
                            action={loadCiHistoryAction.bind(
                              null,
                              tenantId,
                              'builds',
                              b.id,
                              appPage,
                            )}
                            fields={[]}
                            submit={
                              <>
                                Load CI history
                                <span className="sr-only"> of {b.revision.slice(0, 12)}</span>
                              </>
                            }
                            secondary
                            compact
                            pending="Loading…"
                          />
                        </div>
                      )}
                      {b.status !== 'succeeded' ? (
                        <span className="text-muted-foreground">Not deployable</span>
                      ) : b.artifacts.length === 0 ? (
                        <span className="text-muted-foreground">No artifact recorded</span>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2">
                          {b.artifacts.map((a) => (
                            <DeployArtifact
                              key={a.id}
                              tenantId={tenantId}
                              applicationId={applicationId}
                              build={b}
                              artifact={a}
                              several={b.artifacts.length > 1}
                              production={!(policy.ok && policy.data.requireVerifiedStaging)}
                            />
                          ))}
                        </div>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
    </div>
  );
}

type BuildItem = z.infer<typeof BuildList>['items'][number];

/**
 * "Deploy this artifact" (ADR-0087): a deployment request bound to exactly this recorded artifact
 * of this build. Production is offered only when the release policy lets a forward release skip
 * staging; with it on, production is reached from the verified staging deployment's trace.
 */
function DeployArtifact({
  tenantId,
  applicationId,
  build,
  artifact,
  several,
  production,
}: {
  tenantId: string;
  applicationId: string;
  build: BuildItem;
  artifact: BuildItem['artifacts'][number];
  several: boolean;
  production: boolean;
}) {
  const what = `${artifact.name} ${shortDigest(artifact.digest)} from ${build.revision.slice(0, 12)}`;
  return (
    <FormOverlay
      trigger={
        <>
          {several ? `Deploy ${artifact.name}` : 'Deploy this artifact'}
          <span className="sr-only"> {what}</span>
        </>
      }
      variant="outline"
      size="sm"
      title="Deploy this artifact"
      description={`${what}, recorded by ${build.name ?? sourceText(build.source)}${build.runAttempt ? ` (attempt ${build.runAttempt})` : ''}, build ${build.id.slice(0, 8)}. The deployment names exactly this artifact; another build of the same revision and digest is not used instead. It is recorded as requested; a gated environment still needs an approved request before promotion.`}
    >
      <ActionForm
        id={`deploy-${artifact.id}`}
        action={requestDeploymentAction.bind(null, tenantId, applicationId, artifact.id)}
        idempotencyKey={randomUUID()}
        fields={[
          {
            kind: 'select',
            name: 'environment',
            label: 'Environment',
            options: [
              { value: 'development', label: 'Development' },
              { value: 'staging', label: 'Staging' },
              ...(production ? [{ value: 'production', label: 'Production' }] : []),
            ],
            defaultValue: 'staging',
          },
        ]}
        submit="Request deployment"
        pending="Requesting…"
      />
    </FormOverlay>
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
