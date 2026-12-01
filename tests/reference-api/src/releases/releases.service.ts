import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  BUILD_SYNC_SCOPE,
  type Build,
  type BuildCreate,
  type BuildSync,
  type BuildSyncResult,
  type BuiltArtifact,
  type CiHistoryLoad,
  type CiHistoryLoadResult,
  type Deployment,
  type DeploymentCreate,
  type DeploymentQuery,
  type DeploymentReport,
  type DeploymentRestoreCandidates,
  type DeploymentTrace,
  type DeploymentUpdate,
  type ReleaseOverviewPage,
} from '@aicos/contracts';
import {
  DomainError,
  githubDeploymentState,
  roleMeets,
  TERMINAL_BUILD_STATUSES,
  workflowRunStatus,
  type BuildStatus,
  type Role,
} from '@aicos/domain';
import { ProviderError, redact, type WorkflowRunInfo } from '@aicos/integrations';
import {
  isUniqueViolation,
  withServiceTx,
  withTenantTx,
  type ArtifactsBuiltTable,
  type BuildSyncRevisionRow,
  type BuildSyncsTable,
  type CiHistoryAttemptRow,
  type CiHistoryListingRow,
  type CiHistoryLoadsTable,
  type BuildsTable,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB, GITHUB_CLIENT, SECRET_STORE } from '../tokens.js';
import type { SecretStore } from '../secrets/secret-store.js';
import type { CursorCodec } from '../common/cursor.js';
import { recordChange } from '../audit/record.js';
import { github, type GitHubClientFactory } from '../engineering/engineering.service.js';
import { ApprovalsService } from '../approvals/approvals.service.js';
import {
  gatedEnvironments,
  lockDeployment,
  promoteDeployment,
  rollbackMoot,
  setOutcomeSource,
  toDeployment,
  type DeploymentRow,
  type ReleaseCtx,
} from './promotion.js';
import { DeploymentVerificationService } from './verification.service.js';
import { deploymentStatusReads } from './deployment-status-view.js';
import { buildIdentity, resolveArtifact } from './artifact-identity.js';
import {
  StagingPromotionService,
  requiresVerifiedStaging,
  stagingEvidenceProblem,
} from './staging-evidence.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type BuildRow = Selectable<BuildsTable>;
type ArtifactRow = Selectable<ArtifactsBuiltTable>;
type SyncRow = Selectable<BuildSyncsTable>;
type HistoryRow = Selectable<CiHistoryLoadsTable>;
export interface Ctx extends ReleaseCtx {
  role: Role;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const stale = () =>
  new DomainError('precondition_failed', 'If-Match does not match the current version.');
/** Evidence types that record a test or check result (the trace lists them as tests). */
const TEST_EVIDENCE = new Set(['ci_check', 'contract_test', 'consumer_test', 'provider_test']);
/** Recent pull requests whose heads (and merge commits) a build sync reads. */
const SYNC_PULL_REQUESTS = 20;
/** Pages of workflow runs one sync reads across all revisions, at most 5 per revision (ADR-0085). */
const SYNC_PAGE_BUDGET = 40;
const SYNC_REVISION_PAGES = 5;
/** No new page is read after this long. */
const SYNC_MILLIS = 45_000;
/** GitHub requests one CI history load may make (listing pages and attempt lookups, ADR-0091). */
const HISTORY_REQUESTS = 30;
const HISTORY_LISTING_PAGES = 5;
const HISTORY_MILLIS = 45_000;
/** The latest attempts of one run a load looks for (a run is rarely rerun this often). */
const HISTORY_ATTEMPTS_PER_RUN = 100;

const toArtifact = (a: ArtifactRow): In<typeof BuiltArtifact> => ({
  id: a.id,
  buildId: a.build_id,
  name: a.name,
  digest: a.digest,
  kind: a.kind,
  uri: a.uri,
  createdAt: a.created_at.toISOString(),
});
const toBuild = (b: BuildRow, artifacts: ArtifactRow[]): In<typeof Build> => ({
  id: b.id,
  companyId: b.company_id,
  applicationId: b.application_id,
  repositoryId: b.repository_id,
  revision: b.revision,
  source: b.source,
  externalId: b.external_id,
  runAttempt: b.run_attempt,
  name: b.name,
  status: b.status,
  conclusion: b.conclusion,
  url: b.url,
  startedAt: iso(b.started_at),
  finishedAt: iso(b.finished_at),
  recordedBy: b.recorded_by,
  artifacts: artifacts.filter((a) => a.build_id === b.id).map(toArtifact),
  createdAt: b.created_at.toISOString(),
  updatedAt: b.updated_at.toISOString(),
});
const toHistoryLoad = (r: HistoryRow): In<typeof CiHistoryLoad> => ({
  id: r.id,
  repositoryId: r.repository_id,
  revision: r.revision,
  buildId: r.build_id,
  deploymentId: r.deployment_id,
  result: r.result,
  listing: r.listing,
  attempts: r.attempts,
  requests: r.requests,
  recorded: r.recorded,
  updated: r.updated,
  loadedBy: r.loaded_by,
  observedAt: r.observed_at.toISOString(),
});
const toSync = (r: SyncRow): In<typeof BuildSync> => ({
  id: r.id,
  repositoryId: r.repository_id,
  result: r.result,
  revisions: r.revisions,
  recorded: r.recorded,
  updated: r.updated,
  syncedBy: r.synced_by,
  observedAt: r.observed_at.toISOString(),
});

/**
 * Builds, built artifacts and deployments; promotion gated by approval for gated environments
 * (production by default); the trace from a deployed revision to its pull requests, tasks,
 * evidence and design (LIF-009, OPS-003, KNW-004; ADR-0038). Every query runs under tenant RLS,
 * so another tenant's records are simply not found (404).
 */
@Injectable()
export class ReleasesService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(GITHUB_CLIENT) private readonly githubClient: GitHubClientFactory,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(DeploymentVerificationService)
    private readonly verification: DeploymentVerificationService,
    @Inject(StagingPromotionService) private readonly staging: StagingPromotionService,
  ) {}

  private audit(
    trx: Trx,
    ctx: ReleaseCtx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    version = 1,
  ) {
    // A deployed application acts as the service principal; the audit names which one and with
    // which credential (never the secret).
    const meta = ctx.service
      ? {
          ...metadata,
          viaApplicationId: ctx.service.applicationId,
          viaCredentialId: ctx.service.credentialId,
          viaClientId: ctx.service.clientId,
        }
      : metadata;
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      actorType: ctx.service || ctx.actorType === 'service' ? 'service' : 'human',
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata: meta,
      event: { type: event, version, payload: { id, ...meta } },
    });
  }

  private async application(trx: Trx, id: string) {
    const a = await trx
      .selectFrom('applications')
      .select(['id', 'company_id'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound();
    return a;
  }

  private async artifactsOf(trx: Trx, buildIds: string[]) {
    if (buildIds.length === 0) return [];
    return trx
      .selectFrom('artifacts_built')
      .selectAll()
      .where('build_id', 'in', buildIds)
      .orderBy('name')
      .execute();
  }

  // ------------------------------------------------------------------ builds
  /** Records a finished build reported by a pipeline (`api`) or a person (`manual`). */
  async recordBuild(
    trx: Trx,
    ctx: ReleaseCtx,
    applicationId: string,
    input: In<typeof BuildCreate>,
  ) {
    const app = await this.application(trx, applicationId);
    const repo = await trx
      .selectFrom('repositories')
      .select(['id', 'application_id'])
      .where('id', '=', input.repositoryId)
      .executeTakeFirst();
    if (!repo) throw notFound();
    // An application's build token sees only its own application's repositories: another
    // application's is not found (no existence oracle); a person is told where it belongs.
    if (repo.application_id !== app.id && ctx.service) throw notFound();
    if (repo.application_id !== app.id)
      throw new DomainError(
        'conflict',
        'The repository belongs to another application; record the build on that application.',
      );
    let build: BuildRow;
    try {
      build = await trx
        .insertInto('builds')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: app.company_id,
          application_id: app.id,
          repository_id: repo.id,
          revision: input.revision,
          source: input.source,
          external_id: input.externalId ?? null,
          name: input.name ?? null,
          status: input.status,
          conclusion: null,
          url: input.url ?? null,
          started_at: new Date(input.startedAt),
          finished_at: new Date(input.finishedAt),
          recorded_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError(
          'conflict',
          'A build with this external id is already recorded for the repository.',
        );
      throw e;
    }
    const artifacts: ArtifactRow[] = [];
    for (const a of input.artifacts) {
      const row = await trx
        .insertInto('artifacts_built')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: app.company_id,
          build_id: build.id,
          name: a.name,
          digest: a.digest,
          kind: a.kind,
          uri: a.uri ?? null,
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      artifacts.push(row);
      // KNW-004: the application produces the artifact, built from the repository.
      await trx
        .insertInto('asset_relations')
        .values([
          {
            tenant_id: ctx.scope.tenantId,
            company_id: app.company_id,
            from_type: 'application',
            from_id: app.id,
            relation: 'produces',
            to_type: 'artifact',
            to_id: row.id,
            origin: 'catalog',
            created_by: ctx.scope.userId,
          },
          {
            tenant_id: ctx.scope.tenantId,
            company_id: app.company_id,
            from_type: 'artifact',
            from_id: row.id,
            relation: 'built_from',
            to_type: 'repository',
            to_id: repo.id,
            origin: 'catalog',
            created_by: ctx.scope.userId,
          },
        ])
        .execute();
    }
    await this.audit(
      trx,
      ctx,
      'build.recorded',
      'build',
      build.id,
      {
        applicationId: app.id,
        repositoryId: repo.id,
        revision: build.revision,
        source: build.source,
        status: build.status,
        artifacts: artifacts.map((a) => ({ name: a.name, digest: a.digest })),
      },
      'BuildRecorded',
    );
    return toBuild(build, artifacts);
  }

  /** One build with its artifacts (ADR-0095: a search result opens this exact build). */
  async getBuild(scope: TenantScope, buildId: string): Promise<In<typeof Build>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const build = await trx
        .selectFrom('builds')
        .selectAll()
        .where('id', '=', buildId)
        .executeTakeFirst();
      if (!build) throw notFound();
      return toBuild(build, await this.artifactsOf(trx, [build.id]));
    });
  }

  async listBuilds(scope: TenantScope, applicationId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.application(trx, applicationId);
      const builds = await trx
        .selectFrom('builds')
        .selectAll()
        .where('application_id', '=', applicationId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(100)
        .execute();
      const artifacts = await this.artifactsOf(
        trx,
        builds.map((b) => b.id),
      );
      // The latest sync of each repository of the application: what it inspected (ADR-0085).
      const syncs = await trx
        .selectFrom('build_syncs')
        .selectAll()
        .where('application_id', '=', applicationId)
        .distinctOn('repository_id')
        .orderBy('repository_id')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      syncs.sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return {
        items: builds.map((b) => toBuild(b, artifacts)),
        syncs: syncs.map(toSync),
        syncScope: BUILD_SYNC_SCOPE,
      };
    });
  }

  /**
   * Reads GitHub Actions workflow runs for the heads (and merge commits) of the repository's
   * recent pull requests and records them as builds. Records exactly what GitHub reports: a
   * repository whose Actions are disabled or billing-blocked has no runs, and the result says
   * `none`. A provider failure is an error, never an empty result.
   */
  async syncBuilds(ctx: ReleaseCtx, repositoryId: string): Promise<In<typeof BuildSyncResult>> {
    const { repo, credentialRef, revisions } = await withTenantTx(
      this.db,
      ctx.scope,
      async (trx) => {
        const repo = await trx
          .selectFrom('repositories')
          .selectAll()
          .where('id', '=', repositoryId)
          .executeTakeFirst();
        if (!repo) throw notFound();
        if (repo.provider !== 'github')
          throw new DomainError(
            'conflict',
            'This repository has no CI workflow runs to read (local git repositories do not offer the workflow_runs capability).',
          );
        const conn = repo.connection_id
          ? await trx
              .selectFrom('connections')
              .select(['credential_ref', 'status', 'provider'])
              .where('id', '=', repo.connection_id)
              .executeTakeFirst()
          : undefined;
        if (!conn?.credential_ref || conn.provider !== 'github' || conn.status !== 'active')
          throw new DomainError(
            'integration_not_connected',
            'The repository has no active GitHub connection.',
          );
        const prs = await trx
          .selectFrom('pull_requests')
          .select(['id', 'head_sha', 'merge_commit_sha'])
          .where('repository_id', '=', repositoryId)
          .orderBy('created_at', 'desc')
          .limit(SYNC_PULL_REQUESTS)
          .execute();
        const revisions = new Map<string, string[]>();
        for (const p of prs)
          for (const sha of [p.head_sha, p.merge_commit_sha])
            if (sha) revisions.set(sha, [...(revisions.get(sha) ?? []), p.id]);
        return { repo, credentialRef: conn.credential_ref, revisions };
      },
    );
    const { gh, token } = await github(
      this.secrets,
      credentialRef,
      { tenantId: ctx.scope.tenantId, companyId: repo.company_id, at: { scope: ctx.scope } },
      this.githubClient,
    );
    // Read every revision within one page budget (ADR-0085). Each read says how complete it is;
    // only a complete empty read counts as "no runs". GitHub being unavailable, or refusing the
    // credential, is an error for the whole sync; any other refusal of one revision is recorded
    // as that revision being unavailable.
    type Read = {
      runs: WorkflowRunInfo[];
      coverage: BuildSyncRevisionRow['coverage'];
      pages: number;
      reason: string | null;
    };
    const reads = new Map<string, Read>();
    const began = Date.now();
    let pagesLeft = SYNC_PAGE_BUDGET;
    const clean = (m: string) => redact(m, [token]).slice(0, 300);
    for (const sha of revisions.keys()) {
      const elapsed = Date.now() - began;
      if (pagesLeft <= 0 || elapsed >= SYNC_MILLIS) {
        reads.set(sha, {
          runs: [],
          coverage: 'unavailable',
          pages: 0,
          reason: 'Not read: this sync’s page budget was spent on the revisions before it.',
        });
        continue;
      }
      try {
        const r = await gh.listWorkflowRuns(repo.owner_name, repo.repo_name, sha, {
          maxPages: Math.min(SYNC_REVISION_PAGES, pagesLeft),
          maxMillis: SYNC_MILLIS - elapsed,
        });
        pagesLeft -= Math.max(1, r.pages);
        reads.set(sha, {
          runs: r.runs,
          coverage: r.complete ? 'complete' : r.pages > 0 ? 'partial' : 'unavailable',
          pages: r.pages,
          reason: r.incomplete
            ? clean(`GitHub’s listing was not read completely: ${r.incomplete}.`)
            : null,
        });
      } catch (e) {
        if (e instanceof ProviderError && e.transient)
          throw new DomainError('not_ready', 'GitHub is unavailable right now. Try again shortly.');
        if (e instanceof ProviderError && e.status !== 401) {
          pagesLeft -= 1;
          reads.set(sha, {
            runs: [],
            coverage: 'unavailable',
            pages: 0,
            reason: clean(`GitHub refused to list workflow runs: ${e.message}.`),
          });
          continue;
        }
        if (e instanceof ProviderError)
          throw new DomainError(
            'conflict',
            redact(`GitHub refused to list workflow runs: ${e.message}`, [token]).slice(0, 500),
          );
        throw e;
      }
    }
    const observedAt = new Date();
    // One build per repository, run and attempt. Attempts are written in one order (run id, then
    // attempt) under a per-run lock, so concurrent syncs never interleave on a run nor deadlock.
    const attempts = new Map<string, { sha: string; run: WorkflowRunInfo }>();
    for (const [sha, r] of reads)
      for (const run of r.runs) attempts.set(`${run.id}:${run.attempt}`, { sha, run });
    const ordered = [...attempts.values()].sort(
      (a, b) =>
        a.run.id.length - b.run.id.length ||
        a.run.id.localeCompare(b.run.id) ||
        a.run.attempt - b.run.attempt,
    );
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      let recorded = 0;
      let updated = 0;
      const ids: string[] = [];
      for (const { sha, run } of ordered) {
        const r = await this.upsertRun(trx, ctx, repo, sha, run, observedAt);
        ids.push(r.id);
        if (r.change === 'recorded') recorded += 1;
        if (r.change === 'updated') updated += 1;
      }
      const total = attempts.size;
      const complete = [...reads.values()].every((r) => r.coverage === 'complete');
      const result: In<typeof BuildSyncResult>['result'] =
        total > 0 ? 'runs_found' : complete ? 'none' : 'incomplete';
      const inspected: BuildSyncRevisionRow[] = [...revisions].map(([revision, pullRequestIds]) => {
        const r = reads.get(revision);
        return {
          revision,
          pullRequestIds,
          runs: r?.runs.length ?? 0,
          coverage: r?.coverage ?? 'unavailable',
          pages: r?.pages ?? 0,
          reason: r?.reason ?? null,
        };
      });
      const sync = await trx
        .insertInto('build_syncs')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: repo.company_id,
          application_id: repo.application_id,
          repository_id: repositoryId,
          result,
          revisions: JSON.stringify(inspected),
          recorded,
          updated,
          synced_by: ctx.scope.userId,
          observed_at: observedAt,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'repository.builds_synced',
        'repository',
        repositoryId,
        {
          syncId: sync.id,
          revisions: revisions.size,
          incompleteRevisions: inspected.filter((r) => r.coverage !== 'complete').length,
          runs: total,
          recorded,
          updated,
          result,
        },
        'RepositoryBuildsSynced',
      );
      const builds = ids.length
        ? await trx
            .selectFrom('builds')
            .selectAll()
            .where('id', 'in', [...new Set(ids)])
            .orderBy('created_at', 'desc')
            .execute()
        : [];
      // Each build with exactly the artifacts recorded for it (a CI run records none itself).
      const artifacts = await this.artifactsOf(
        trx,
        builds.map((b) => b.id),
      );
      return {
        repositoryId,
        syncId: sync.id,
        result,
        revisions: inspected,
        scope: BUILD_SYNC_SCOPE,
        recorded,
        updated,
        builds: builds.map((b) => toBuild(b, artifacts)),
        observedAt: observedAt.toISOString(),
      };
    });
  }

  /**
   * Records one observed GitHub Actions run attempt as a build (ADR-0085), under the per-run lock:
   * the build of that attempt, else a build recorded before attempts were kept that GitHub's
   * evidence identifies, else a new build. Terminal history is never rewritten and an older
   * observation never moves a build back. A new build has no artifacts (a CI run records none).
   */
  private async upsertRun(
    trx: Trx,
    ctx: ReleaseCtx,
    repo: { id: string; company_id: string; application_id: string },
    sha: string,
    run: WorkflowRunInfo,
    observedAt: Date,
  ): Promise<{ id: string; change: 'recorded' | 'updated' | 'unchanged' }> {
    const repositoryId = repo.id;
    const status: BuildStatus = workflowRunStatus(run.status, run.conclusion);
    const terminal = TERMINAL_BUILD_STATUSES.includes(status);
    const started = run.startedAt ? new Date(run.startedAt) : null;
    let finished = terminal ? new Date(run.updatedAt ?? observedAt.toISOString()) : null;
    if (finished && started && finished < started) finished = started;
    const url = run.url && /^https?:\/\/\S+$/.test(run.url) ? run.url.slice(0, 500) : null;
    await sql`SELECT build_run_lock(${repositoryId}::uuid, ${run.id})`.execute(trx);
    const rows = await trx
      .selectFrom('builds')
      .selectAll()
      .where('repository_id', '=', repositoryId)
      .where('source', '=', 'github_actions')
      .where('external_id', '=', run.id)
      .orderBy('created_at')
      .execute();
    let existing = rows.find((r) => r.run_attempt === run.attempt);
    let identified = false;
    if (!existing) {
      // A build recorded before attempts were kept stays historical until GitHub's evidence
      // identifies its attempt: the same start time, or this being the first attempt when no
      // start time contradicts it.
      const legacy = rows.find(
        (r) =>
          r.run_attempt === null &&
          ((started && r.started_at && r.started_at.getTime() === started.getTime()) ||
            (run.attempt === 1 && (!started || !r.started_at))),
      );
      if (legacy) {
        existing = await trx
          .updateTable('builds')
          .set({ run_attempt: run.attempt })
          .where('id', '=', legacy.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        identified = true;
      }
    }
    if (existing) {
      const order = ['queued', 'in_progress'];
      const regress =
        order.includes(status) && order.indexOf(status) < order.indexOf(existing.status);
      const same = existing.status === status && existing.conclusion === run.conclusion;
      // Terminal history is never rewritten; an older observation never moves a build back.
      if (TERMINAL_BUILD_STATUSES.includes(existing.status) || regress || same)
        return { id: existing.id, change: identified ? 'updated' : 'unchanged' };
      await trx
        .updateTable('builds')
        .set({
          status,
          conclusion: run.conclusion?.slice(0, 50) || null,
          url,
          name: run.name?.slice(0, 200) || null,
          started_at: started,
          finished_at: finished,
        })
        .where('id', '=', existing.id)
        .execute();
      return { id: existing.id, change: 'updated' };
    }
    const row = await trx
      .insertInto('builds')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: repo.company_id,
        application_id: repo.application_id,
        repository_id: repositoryId,
        revision: sha,
        source: 'github_actions',
        external_id: run.id,
        run_attempt: run.attempt,
        name: run.name?.slice(0, 200) || null,
        status,
        conclusion: run.conclusion?.slice(0, 50) || null,
        url,
        started_at: started,
        finished_at: finished,
        recorded_by: ctx.scope.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { id: row.id, change: 'recorded' };
  }

  // ------------------------------------------------------------------ CI history (ADR-0091)
  /**
   * Load CI history of a recorded build or deployment: its repository and revision — whatever
   * pull requests are tracked — read from GitHub. The revision's run listing gives each run's
   * latest attempt; every earlier attempt not yet recorded is read through the per-attempt lookup
   * and accepted only for exactly that repository, run, attempt and revision. Requests are
   * budgeted; what the budget, a rate limit or an outage left unread is `not_read`, and loading
   * again resumes there (earlier gaps are retried last). A missing, refused or mismatched attempt
   * stays a visible gap: no result is inferred and no artifact is copied from another attempt.
   * Builds are written by the build sync's own rules (per-run lock, legacy identification,
   * terminal history never rewritten); deployments keep the build they reference.
   */
  async loadCiHistory(
    ctx: ReleaseCtx,
    subject: { buildId: string } | { deploymentId: string },
  ): Promise<In<typeof CiHistoryLoadResult>> {
    const prep = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const s =
        'buildId' in subject
          ? await trx
              .selectFrom('builds')
              .select(['id', 'repository_id', 'revision'])
              .where('id', '=', subject.buildId)
              .executeTakeFirst()
          : await trx
              .selectFrom('deployments')
              .select(['id', 'repository_id', 'revision'])
              .where('id', '=', subject.deploymentId)
              .executeTakeFirst();
      if (!s) throw notFound();
      const { repo, credentialRef } = await this.githubRepository(trx, s.repository_id);
      const known = await trx
        .selectFrom('builds')
        .select(['id', 'external_id', 'run_attempt'])
        .where('repository_id', '=', repo.id)
        .where('source', '=', 'github_actions')
        .where('revision', '=', s.revision)
        .where('external_id', 'is not', null)
        .execute();
      const prior = await trx
        .selectFrom('ci_history_loads')
        .select('attempts')
        .where('repository_id', '=', repo.id)
        .where('revision', '=', s.revision)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      const gapped = new Set(
        (prior?.attempts ?? [])
          .filter((a) => ['missing', 'refused', 'mismatch'].includes(a.outcome))
          .map((a) => `${a.runId}:${a.attempt}`),
      );
      return { revision: s.revision, repo, credentialRef, known, gapped };
    });
    const { repo, revision } = prep;
    const { gh, token } = await github(
      this.secrets,
      prep.credentialRef,
      { tenantId: ctx.scope.tenantId, companyId: repo.company_id, at: { scope: ctx.scope } },
      this.githubClient,
    );
    const clean = (m: string) => redact(m, [token]).slice(0, 300);
    const began = Date.now();
    let requests = 0;
    // Why no further request is sent (rate limit, outage, credential); null while reading.
    let stopped: string | null = null;
    const halt = (e: ProviderError) =>
      e.status === 401
        ? clean(`GitHub refused the credential (${e.message}); reconnect GitHub, then load again.`)
        : clean(
            `GitHub stopped answering (${e.message}); load again later to continue${e.status === 429 || e.status === 403 ? ' once the rate limit resets' : ''}.`,
          );

    // 1. The revision's run listing (each run at its latest attempt).
    let listing: CiHistoryListingRow;
    let listed: WorkflowRunInfo[] = [];
    try {
      const r = await gh.listWorkflowRuns(repo.owner_name, repo.repo_name, revision, {
        maxPages: HISTORY_LISTING_PAGES,
        maxMillis: HISTORY_MILLIS,
      });
      requests += Math.max(1, r.pages);
      listed = r.runs.filter((x) => x.headSha === revision);
      listing = {
        coverage: r.complete ? 'complete' : r.pages > 0 ? 'partial' : 'unavailable',
        pages: r.pages,
        runs: listed.length,
        reason: r.incomplete
          ? clean(`GitHub’s listing was not read completely: ${r.incomplete}.`)
          : null,
      };
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      requests += 1;
      if (e.transient || e.status === 401) stopped = halt(e);
      listing = {
        coverage: 'unavailable',
        pages: 0,
        runs: 0,
        reason: clean(`GitHub refused to list workflow runs: ${e.message}.`),
      };
    }

    // 2. Every attempt of every discovered run: listed, already recorded, or to be looked up.
    const RUN_ID = /^[1-9][0-9]{0,18}$/;
    const latest = new Map<string, number>();
    const bump = (id: string, n: number) => latest.set(id, Math.max(latest.get(id) ?? 0, n));
    for (const r of listed) if (RUN_ID.test(r.id)) bump(r.id, r.attempt);
    for (const b of prep.known)
      if (b.external_id && RUN_ID.test(b.external_id)) bump(b.external_id, b.run_attempt ?? 1);
    const listedBy = new Map(listed.map((r) => [`${r.id}:${r.attempt}`, r]));
    const recordedBy = new Map(
      prep.known
        .filter((b) => b.run_attempt !== null)
        .map((b) => [`${b.external_id}:${b.run_attempt}`, b.id]),
    );
    const entries: CiHistoryAttemptRow[] = [];
    const lookups: CiHistoryAttemptRow[] = [];
    for (const [runId, top] of [...latest].sort(
      ([a], [b]) => a.length - b.length || a.localeCompare(b),
    )) {
      for (let n = Math.max(1, top - HISTORY_ATTEMPTS_PER_RUN + 1); n <= top; n += 1) {
        const key = `${runId}:${n}`;
        const e: CiHistoryAttemptRow = {
          runId,
          attempt: n,
          outcome: listedBy.has(key)
            ? 'listed'
            : recordedBy.has(key)
              ? 'already_recorded'
              : 'not_read',
          buildId: recordedBy.get(key) ?? null,
          reason: null,
        };
        entries.push(e);
        if (e.outcome === 'not_read') lookups.push(e);
      }
    }
    // Attempts never looked at first; earlier gaps are retried with what budget is left.
    lookups.sort(
      (a, b) =>
        Number(prep.gapped.has(`${a.runId}:${a.attempt}`)) -
        Number(prep.gapped.has(`${b.runId}:${b.attempt}`)),
    );
    const fetched = new Map<string, WorkflowRunInfo>();
    let budgetSpent = false;
    for (const e of lookups) {
      if (stopped) {
        e.reason = stopped;
        continue;
      }
      if (requests >= HISTORY_REQUESTS || Date.now() - began >= HISTORY_MILLIS) {
        budgetSpent = true;
        e.reason = `Not read: this load’s budget of ${HISTORY_REQUESTS} GitHub requests was spent; load again to continue.`;
        continue;
      }
      requests += 1;
      try {
        const r = await gh.getWorkflowRunAttempt(
          repo.owner_name,
          repo.repo_name,
          e.runId,
          e.attempt,
          revision,
        );
        if ('mismatch' in r) {
          e.outcome = 'mismatch';
          e.reason = clean(`Not recorded: ${r.mismatch}.`);
        } else {
          e.outcome = 'fetched';
          fetched.set(`${e.runId}:${e.attempt}`, r.run);
        }
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        if (err.transient || err.status === 401) {
          stopped = halt(err);
          e.reason = stopped;
        } else if (err.status === 404) {
          e.outcome = 'missing';
          e.reason = `GitHub has no record of attempt ${e.attempt} of run ${e.runId} any more (deleted or past its retention); its result is unknown.`;
        } else {
          e.outcome = 'refused';
          e.reason = clean(`GitHub refused the lookup: ${err.message}.`);
        }
      }
    }

    // 3. Record what was observed, in one order (run id, then attempt) under the per-run locks.
    const observedAt = new Date();
    const observed = [...listed.filter((r) => RUN_ID.test(r.id)), ...fetched.values()].sort(
      (a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id) || a.attempt - b.attempt,
    );
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      let recorded = 0;
      let updated = 0;
      for (const run of observed) {
        const r = await this.upsertRun(trx, ctx, repo, revision, run, observedAt);
        if (r.change === 'recorded') recorded += 1;
        if (r.change === 'updated') updated += 1;
        const e = entries.find((x) => x.runId === run.id && x.attempt === run.attempt);
        if (e) e.buildId = r.id;
      }
      const result: In<typeof CiHistoryLoadResult>['result'] = entries.some(
        (e) => e.outcome === 'not_read',
      )
        ? stopped && !budgetSpent
          ? 'interrupted'
          : budgetSpent && !stopped
            ? 'budget_exhausted'
            : 'interrupted'
        : entries.some((e) => ['missing', 'refused', 'mismatch'].includes(e.outcome))
          ? 'gaps'
          : 'complete';
      let stored = entries;
      // Recorded attempts can be read from the builds; kept only while the row stays small.
      if (JSON.stringify(stored).length > 250_000)
        stored = entries.filter((e) => e.outcome !== 'already_recorded');
      const buildId = 'buildId' in subject ? subject.buildId : null;
      const deploymentId = 'deploymentId' in subject ? subject.deploymentId : null;
      const row = await trx
        .insertInto('ci_history_loads')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: repo.company_id,
          application_id: repo.application_id,
          repository_id: repo.id,
          build_id: buildId,
          deployment_id: deploymentId,
          revision,
          result,
          listing: JSON.stringify(listing),
          attempts: JSON.stringify(stored),
          requests,
          recorded,
          updated,
          loaded_by: ctx.scope.userId,
          observed_at: observedAt,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const count = (o: CiHistoryAttemptRow['outcome']) =>
        entries.filter((e) => e.outcome === o).length;
      await this.audit(
        trx,
        ctx,
        'build.ci_history_loaded',
        buildId ? 'build' : 'deployment',
        'buildId' in subject ? subject.buildId : subject.deploymentId,
        {
          loadId: row.id,
          repositoryId: repo.id,
          revision,
          result,
          listing: listing.coverage,
          requests,
          recorded,
          updated,
          fetched: count('fetched'),
          gaps: count('missing') + count('refused') + count('mismatch'),
          notRead: count('not_read'),
        },
        'BuildCiHistoryLoaded',
      );
      const builds = await trx
        .selectFrom('builds')
        .selectAll()
        .where('repository_id', '=', repo.id)
        .where('revision', '=', revision)
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute();
      const artifacts = await this.artifactsOf(
        trx,
        builds.map((b) => b.id),
      );
      return { ...toHistoryLoad(row), builds: builds.map((b) => toBuild(b, artifacts)) };
    });
  }

  /** The latest CI history load of each revision of an application (ADR-0091). */
  async listCiHistory(scope: TenantScope, applicationId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.application(trx, applicationId);
      const rows = await trx
        .selectFrom('ci_history_loads')
        .selectAll()
        .where('application_id', '=', applicationId)
        .distinctOn(['repository_id', 'revision'])
        .orderBy('repository_id')
        .orderBy('revision')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      rows.sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return { items: rows.slice(0, 50).map(toHistoryLoad) };
    });
  }

  /** A GitHub repository with an active GitHub connection, or why its CI cannot be read. */
  private async githubRepository(trx: Trx, repositoryId: string) {
    const repo = await trx
      .selectFrom('repositories')
      .selectAll()
      .where('id', '=', repositoryId)
      .executeTakeFirst();
    if (!repo) throw notFound();
    if (repo.provider !== 'github')
      throw new DomainError(
        'conflict',
        'This repository has no CI workflow runs to read (local git repositories do not offer the workflow_runs capability).',
      );
    const conn = repo.connection_id
      ? await trx
          .selectFrom('connections')
          .select(['credential_ref', 'status', 'provider'])
          .where('id', '=', repo.connection_id)
          .executeTakeFirst()
      : undefined;
    if (!conn?.credential_ref || conn.provider !== 'github' || conn.status !== 'active')
      throw new DomainError(
        'integration_not_connected',
        'The repository has no active GitHub connection.',
      );
    return { repo, credentialRef: conn.credential_ref };
  }

  // ------------------------------------------------------------------ deployments
  /**
   * The earlier deployment a rollback of `prior` (the live deployment it replaces) restores
   * (ADR-0078): named by id, or — for clients that send only revision and digest — the most
   * recent earlier deployment there that ran exactly that artifact. It is of the same application
   * and environment (another tenant's is not visible: 404), went live no later than `prior`, with
   * another artifact than `prior` (another revision, or the same revision with another digest,
   * ADR-0087). Revision, build, artifact and digest are all taken from it.
   */
  private async restoredDeployment(
    trx: Trx,
    prior: DeploymentRow,
    pick: {
      restoresDeploymentId?: string | undefined;
      revision?: string | undefined;
      artifactDigest?: string | undefined;
    },
  ) {
    let q = trx
      .selectFrom('deployments')
      .selectAll()
      .where('application_id', '=', prior.application_id)
      .where('environment', '=', prior.environment)
      .where('status', 'in', ['succeeded', 'rolled_back'])
      .where('id', '<>', prior.id)
      .where('finished_at', '<=', prior.finished_at as Date);
    if (pick.restoresDeploymentId) {
      const named = await trx
        .selectFrom('deployments')
        .select('id')
        .where('id', '=', pick.restoresDeploymentId)
        .executeTakeFirst();
      if (!named) throw notFound();
      q = q.where('id', '=', pick.restoresDeploymentId);
    } else
      q = q
        .where('revision', '=', pick.revision as string)
        .where('artifact_digest', '=', pick.artifactDigest as string);
    const r = await q.orderBy('finished_at', 'desc').orderBy('id', 'desc').executeTakeFirst();
    if (!r)
      throw new DomainError(
        'conflict',
        pick.restoresDeploymentId
          ? `A rollback restores an earlier deployment of this application that went live in ${prior.environment} before the one it replaces; ${pick.restoresDeploymentId} is not one.`
          : `No earlier deployment of this application in ${prior.environment} ran ${(pick.revision ?? '').slice(0, 12)} with the artifact ${(pick.artifactDigest ?? '').slice(0, 19)}. Choose the deployment to restore (restoresDeploymentId).`,
      );
    if (r.revision === prior.revision && r.artifact_digest === prior.artifact_digest)
      throw new DomainError(
        'conflict',
        `The deployment to restore ran exactly the artifact live now (${r.revision.slice(0, 12)}, ${r.artifact_digest.slice(0, 19)}); restoring it would change nothing. Choose an earlier deployment of another revision or artifact.`,
      );
    if (
      (pick.revision && pick.revision !== r.revision) ||
      (pick.artifactDigest && pick.artifactDigest !== r.artifact_digest)
    )
      throw new DomainError(
        'conflict',
        `The deployment to restore ran ${r.revision.slice(0, 12)} with ${r.artifact_digest.slice(0, 19)}; the revision and digest sent do not match it.`,
      );
    return r;
  }

  async requestDeployment(
    trx: Trx,
    ctx: ReleaseCtx,
    applicationId: string,
    input: In<typeof DeploymentCreate>,
  ) {
    const app = await this.application(trx, applicationId);
    // ADR-0085: with the opt-in policy, a forward production release starts from a verified
    // staging deployment (its trace), never from a revision and digest typed in.
    if (
      input.environment === 'production' &&
      !input.rollsBackDeploymentId &&
      (await requiresVerifiedStaging(trx, app.id))
    )
      throw new DomainError(
        'staging_evidence_required',
        'This application promotes to production only an artifact verified in staging. Open the verified staging deployment’s trace and use “Promote this verified staging deployment” (POST /v1/deployments/{stagingDeploymentId}/promote-verified-staging).',
      );
    let restored: DeploymentRow | null = null;
    if (input.rollsBackDeploymentId) {
      const prior = await trx
        .selectFrom('deployments')
        .selectAll()
        .where('id', '=', input.rollsBackDeploymentId)
        .executeTakeFirst();
      if (!prior) throw notFound();
      if (
        prior.application_id !== app.id ||
        prior.environment !== input.environment ||
        prior.status !== 'succeeded'
      )
        throw new DomainError(
          'conflict',
          'A rollback names the succeeded deployment of this application it replaces, in the same environment.',
        );
      const later = await trx
        .selectFrom('deployments')
        .select('id')
        .where('application_id', '=', app.id)
        .where('environment', '=', input.environment)
        .where('status', '=', 'succeeded')
        .where('id', '!=', prior.id)
        .where('finished_at', '>', prior.finished_at)
        .executeTakeFirst();
      if (later)
        throw new DomainError(
          'conflict',
          `Only the deployment live in ${input.environment} can be rolled back (${later.id} succeeded later).`,
        );
      restored = await this.restoredDeployment(trx, prior, input);
    }
    // A rollback is derived entirely from the deployment it restores; a forward deployment from
    // the exact artifact it names (ADR-0087).
    const a = restored
      ? {
          artifact_id: restored.artifact_id,
          build_id: restored.build_id,
          repository_id: restored.repository_id,
          revision: restored.revision,
          digest: restored.artifact_digest,
        }
      : await resolveArtifact(trx, app.id, input);
    const revision = a.revision;
    const artifactDigest = a.digest;
    const row = await trx
      .insertInto('deployments')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: app.company_id,
        application_id: app.id,
        environment: input.environment,
        repository_id: a.repository_id,
        build_id: a.build_id,
        artifact_id: a.artifact_id,
        revision,
        artifact_digest: artifactDigest,
        approval_request_id: null,
        provider: null,
        external_id: null,
        external_url: null,
        environment_url: null,
        log_url: null,
        status_detail: null,
        rolls_back_deployment_id: input.rollsBackDeploymentId ?? null,
        restores_deployment_id: restored?.id ?? null,
        requested_by: ctx.scope.userId,
        promoted_by: null,
        started_at: null,
        finished_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'deployment.requested',
      'deployment',
      row.id,
      {
        applicationId: app.id,
        environment: row.environment,
        revision: row.revision,
        artifactDigest: row.artifact_digest,
        rollsBackDeploymentId: row.rolls_back_deployment_id,
        restoresDeploymentId: row.restores_deployment_id,
        buildId: row.build_id,
        artifactId: row.artifact_id,
        repositoryId: row.repository_id,
      },
      'DeploymentRequested',
    );
    return toDeployment(row, await gatedEnvironments(trx, app.company_id));
  }

  async listDeployments(scope: TenantScope, applicationId: string, q: In<typeof DeploymentQuery>) {
    return withTenantTx(this.db, scope, async (trx) => {
      const app = await this.application(trx, applicationId);
      let query = trx
        .selectFrom('deployments')
        .selectAll()
        .where('application_id', '=', applicationId);
      if (q.environment) query = query.where('environment', '=', q.environment);
      const rows = await query
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(q.limit)
        .execute();
      const gated = await gatedEnvironments(trx, app.company_id);
      return { items: rows.map((r) => toDeployment(r, gated)) };
    });
  }

  private async load(trx: Trx, id: string) {
    const d = await trx
      .selectFrom('deployments')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!d) throw notFound();
    return d;
  }

  async getDeployment(scope: TenantScope, id: string): Promise<In<typeof Deployment>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const d = await this.load(trx, id);
      return toDeployment(d, await gatedEnvironments(trx, d.company_id));
    });
  }

  /**
   * What a requested rollback can restore (ADR-0078): the earlier deployments that went live in
   * its environment before the deployment it replaces, at another revision, one per artifact.
   */
  async restoreCandidates(
    scope: TenantScope,
    id: string,
  ): Promise<In<typeof DeploymentRestoreCandidates>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const d = await this.load(trx, id);
      if (!d.rolls_back_deployment_id)
        return { items: [], replaces: null, unavailable: 'This deployment is not a rollback.' };
      if (d.status !== 'requested')
        return {
          items: [],
          replaces: null,
          unavailable: `This rollback is ${d.status.replace('_', ' ')}; what it restores is fixed.`,
        };
      const moot = await rollbackMoot(trx, d);
      if (moot) return { items: [], replaces: null, unavailable: moot };
      const prior = await this.load(trx, d.rolls_back_deployment_id);
      const items = await this.verification.rollbackTargets(trx, prior);
      return {
        items,
        replaces: {
          deploymentId: prior.id,
          revision: prior.revision,
          artifactDigest: prior.artifact_digest,
          build: await buildIdentity(trx, prior.artifact_id),
        },
        unavailable: items.length
          ? null
          : `No earlier release of this application went live in ${d.environment} with another revision or artifact.`,
      };
    });
  }

  /** Re-points a requested deployment at another built artifact; approvals of the old one lapse. */
  async updateDeployment(
    ctx: ReleaseCtx,
    id: string,
    expected: number,
    input: In<typeof DeploymentUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await lockDeployment(trx, id);
      if (!d) throw notFound();
      if (d.version !== expected) throw stale();
      if (d.status !== 'requested')
        throw new DomainError(
          'conflict',
          `This deployment is ${d.status}; only a requested deployment can change its artifact.`,
        );
      // ADR-0085: it carries exactly the artifact verified in staging.
      if (d.staging_deployment_id)
        throw new DomainError(
          'conflict',
          'This deployment promotes the exact artifact verified in staging, so its artifact cannot change. Promote another verified staging deployment instead.',
        );
      // A rollback is re-pointed only at another earlier deployment it restores exactly
      // (ADR-0078); any other deployment at another succeeded build's artifact.
      let restored: DeploymentRow | null = null;
      if (d.rolls_back_deployment_id && input.artifactId)
        throw new DomainError(
          'validation_failed',
          'A rollback restores an earlier deployment (restoresDeploymentId), not an artifact.',
          {
            errors: [
              {
                path: 'artifactId',
                message: 'A rollback is re-pointed with restoresDeploymentId.',
              },
            ],
          },
        );
      if (d.rolls_back_deployment_id) {
        const prior = await trx
          .selectFrom('deployments')
          .selectAll()
          .where('id', '=', d.rolls_back_deployment_id)
          .executeTakeFirstOrThrow();
        if (prior.status !== 'succeeded' || !prior.finished_at)
          throw new DomainError(
            'conflict',
            `The deployment this rollback was meant to replace is ${prior.status}, so the rollback no longer applies. Request a new one from what is live now.`,
          );
        restored = await this.restoredDeployment(trx, prior, input);
      } else if (input.restoresDeploymentId)
        throw new DomainError(
          'validation_failed',
          'Only a rollback restores an earlier deployment.',
          {
            errors: [
              { path: 'restoresDeploymentId', message: 'This deployment is not a rollback.' },
            ],
          },
        );
      const a = restored
        ? {
            artifact_id: restored.artifact_id,
            build_id: restored.build_id,
            repository_id: restored.repository_id,
            revision: restored.revision,
            digest: restored.artifact_digest,
          }
        : await resolveArtifact(trx, d.application_id, input);
      const row = await trx
        .updateTable('deployments')
        .set({
          revision: a.revision,
          artifact_digest: a.digest,
          build_id: a.build_id,
          artifact_id: a.artifact_id,
          repository_id: a.repository_id,
          ...(restored ? { restores_deployment_id: restored.id } : {}),
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'deployment.updated',
        'deployment',
        id,
        {
          from: {
            revision: d.revision,
            artifactDigest: d.artifact_digest,
            buildId: d.build_id,
            artifactId: d.artifact_id,
            restoresDeploymentId: d.restores_deployment_id,
          },
          to: {
            revision: row.revision,
            artifactDigest: row.artifact_digest,
            buildId: row.build_id,
            artifactId: row.artifact_id,
            restoresDeploymentId: row.restores_deployment_id,
          },
        },
        'DeploymentUpdated',
        row.version,
      );
      return toDeployment(row, await gatedEnvironments(trx, row.company_id));
    });
  }

  /**
   * Promotes a requested deployment. A gated environment (production by default) needs an
   * approved `deployment.promote` request for exactly this deployment, revision and artifact;
   * it is executed through the approval path (re-checks, at most once). Without one: 409.
   */
  async promote(ctx: Ctx, id: string, expected: number): Promise<In<typeof Deployment>> {
    const gate = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await this.load(trx, id);
      if (d.version !== expected) throw stale();
      if (d.status !== 'requested')
        throw new DomainError(
          'conflict',
          `This deployment is ${d.status}; only a requested deployment can be promoted.`,
        );
      const gated = (await gatedEnvironments(trx, d.company_id)).includes(d.environment);
      if (!gated) return null;
      const approved = await trx
        .selectFrom('approval_requests')
        .select(['id', 'version', 'target', 'expires_at'])
        .where('company_id', '=', d.company_id)
        .where('action', '=', 'deployment.promote')
        .where('status', '=', 'approved')
        .where(sql<string>`target->>'deploymentId'`, '=', d.id)
        .orderBy('created_at', 'desc')
        .execute();
      const exact = approved.find((r) => {
        const t = r.target as Record<string, unknown>;
        const se = t.stagingEvidence as { deploymentId?: string; checkId?: string } | undefined;
        return (
          t.revision === d.revision &&
          t.artifactDigest === d.artifact_digest &&
          (t.artifactId === undefined || t.artifactId === d.artifact_id) &&
          (t.buildId === undefined || t.buildId === d.build_id) &&
          (se?.deploymentId ?? null) === d.staging_deployment_id &&
          (se?.checkId ?? null) === d.staging_check_id
        );
      });
      // An approval of an earlier artifact no longer covers this one: execute it so it is
      // closed as failed (the executor re-checks the live deployment), and answer 409.
      const target = exact ?? approved[0];
      if (!target)
        throw new DomainError(
          'approval_required',
          `Promotion to ${d.environment} needs an approved deployment.promote request for this deployment, revision and artifact. Raise one with POST /v1/companies/${d.company_id}/approval-requests.`,
        );
      return target;
    });
    if (gate) {
      await this.approvals.execute(ctx, gate.id, gate.version);
      return this.getDeployment(ctx.scope, id);
    }
    const out = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await lockDeployment(trx, id);
      if (!d) throw notFound();
      if (d.version !== expected) throw stale();
      // Re-checked under the lock: the gate may have changed since it was read.
      if ((await gatedEnvironments(trx, d.company_id)).includes(d.environment))
        throw new DomainError(
          'approval_required',
          `Promotion to ${d.environment} needs an approved deployment.promote request.`,
        );
      // ADR-0085: re-evaluated under the staging verification lock, before any provider call.
      const staging = await stagingEvidenceProblem(trx, d);
      if (staging) throw new DomainError(staging.code, staging.detail);
      return promoteDeployment(trx, ctx, this.githubClient, this.secrets, d, null);
    });
    // A provider refusal is committed (the deployment is failed) and answered 409, as on the
    // approval path.
    if (out.kind === 'failed') throw new DomainError('conflict', out.error);
    return this.getDeployment(ctx.scope, id);
  }

  /**
   * Ends a stuck promotion (approved or in progress) as failed, locally: no provider status is
   * written. Owners and admins only; the reason is recorded and audited. Frees the environment
   * for the next promotion.
   */
  async abandon(
    ctx: Ctx,
    id: string,
    expected: number,
    reason: string,
  ): Promise<In<typeof Deployment>> {
    if (!roleMeets(ctx.role, 'admin'))
      throw new DomainError('forbidden', 'Only an owner or admin can abandon a deployment.');
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await lockDeployment(trx, id);
      if (!d) throw notFound();
      if (d.version !== expected) throw stale();
      if (d.status !== 'in_progress' && d.status !== 'approved')
        throw new DomainError(
          'conflict',
          `This deployment is ${d.status}; only an approved or in-progress deployment can be abandoned.`,
        );
      await setOutcomeSource(trx, 'abandon');
      const row = await trx
        .updateTable('deployments')
        .set({
          status: 'failed',
          finished_at: new Date(),
          status_detail: `Abandoned: ${reason}`.slice(0, 2000),
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await setOutcomeSource(trx, '');
      await this.audit(
        trx,
        ctx,
        'deployment.abandoned',
        'deployment',
        id,
        {
          applicationId: d.application_id,
          environment: d.environment,
          revision: d.revision,
          provider: d.provider,
          externalId: d.external_id,
          previousStatus: d.status,
          reason,
        },
        'DeploymentAbandoned',
        row.version,
      );
      return toDeployment(row, await gatedEnvironments(trx, row.company_id));
    });
  }

  /** Mirrors a GitHub deployment's latest status (success → succeeded, failure/error → failed). */
  async refresh(ctx: ReleaseCtx, id: string): Promise<In<typeof Deployment>> {
    const { d, repo, credentialRef } = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await this.load(trx, id);
      if (d.provider !== 'github' || !d.external_id)
        throw new DomainError(
          'conflict',
          'This deployment is not recorded on GitHub; its outcome is reported, not read.',
        );
      if (d.status !== 'in_progress')
        throw new DomainError('conflict', `This deployment is already ${d.status}.`);
      const repo = await trx
        .selectFrom('repositories as r')
        .leftJoin('connections as c', 'c.id', 'r.connection_id')
        .select([
          'r.owner_name',
          'r.repo_name',
          'c.credential_ref',
          'c.status',
          'c.provider as connection_provider',
        ])
        .where('r.id', '=', d.repository_id)
        .executeTakeFirstOrThrow();
      if (!repo.credential_ref || repo.status !== 'active' || repo.connection_provider !== 'github')
        throw new DomainError(
          'integration_not_connected',
          'The repository has no active GitHub connection.',
        );
      return { d, repo, credentialRef: repo.credential_ref };
    });
    const { gh, token } = await github(
      this.secrets,
      credentialRef,
      { tenantId: ctx.scope.tenantId, companyId: d.company_id, at: { scope: ctx.scope } },
      this.githubClient,
    );
    let latest;
    try {
      latest = (
        await gh.listDeploymentStatuses(repo.owner_name, repo.repo_name, d.external_id ?? '')
      )[0];
    } catch (e) {
      if (e instanceof ProviderError && e.transient)
        throw new DomainError('not_ready', 'GitHub is unavailable right now. Try again shortly.');
      if (e instanceof ProviderError)
        throw new DomainError(
          'conflict',
          redact(`GitHub refused to list deployment statuses: ${e.message}`, [token]).slice(0, 500),
        );
      throw e;
    }
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await lockDeployment(trx, id);
      if (!cur) throw notFound();
      const gated = await gatedEnvironments(trx, cur.company_id);
      if (cur.status !== 'in_progress' || !latest) return toDeployment(cur, gated);
      const outcome = githubDeploymentState(latest.state);
      const detail =
        `GitHub reports ${latest.state}${latest.description ? `: ${latest.description}` : ''}`.slice(
          0,
          2000,
        );
      if (!outcome) {
        if (cur.status_detail === detail) return toDeployment(cur, gated);
        const row = await trx
          .updateTable('deployments')
          .set({ status_detail: detail })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        return toDeployment(row, gated);
      }
      await setOutcomeSource(trx, 'github');
      const row = await this.finish(trx, ctx, cur, outcome, {
        detail,
        environmentUrl: latest.environmentUrl,
        logUrl: latest.logUrl,
        source: 'github',
      });
      return toDeployment(row, gated);
    });
  }

  /**
   * Records the outcome the deploying pipeline reports, for deployments recorded in the platform
   * only (`provider: none`). A GitHub deployment's outcome comes from GitHub (`refresh`), never
   * from a report. Production success needs an owner or admin who did not ask for the promotion.
   */
  async report(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof DeploymentReport>,
  ): Promise<In<typeof Deployment>> {
    return withTenantTx(this.db, ctx.scope, (trx) => this.reportIn(trx, ctx, id, expected, input));
  }

  /**
   * A deployed application reports its own deployment's outcome with its build token
   * (ADR-0038 decision 4): only a `provider: none` deployment of its own application, in a
   * non-production environment, and only the environment its credential was issued for.
   * Production outcomes stay with owners and admins.
   */
  async reportAsService(
    caller: { tenantId: string; applicationId: string; credentialId: string; clientId: string },
    environment: string,
    correlationId: string,
    id: string,
    expected: number,
    input: In<typeof DeploymentReport>,
  ): Promise<In<typeof Deployment>> {
    return withServiceTx(this.db, caller.tenantId, (trx, scope) =>
      this.reportIn(
        trx,
        {
          scope,
          correlationId,
          service: {
            applicationId: caller.applicationId,
            credentialId: caller.credentialId,
            clientId: caller.clientId,
          },
        },
        id,
        expected,
        input,
        environment,
      ),
    );
  }

  private async reportIn(
    trx: Trx,
    ctx: ReleaseCtx & { role?: Role },
    id: string,
    expected: number,
    input: In<typeof DeploymentReport>,
    serviceEnvironment?: string,
  ): Promise<In<typeof Deployment>> {
    const d = await lockDeployment(trx, id);
    if (!d) throw notFound();
    if (ctx.service) {
      // Another application's deployment is not found for a build token (no existence oracle).
      if (d.application_id !== ctx.service.applicationId) throw notFound();
      if (d.environment === 'production')
        throw new DomainError(
          'forbidden',
          'A production deployment outcome is reported by an owner or admin, not by the application.',
        );
      if (d.environment !== serviceEnvironment)
        throw new DomainError(
          'forbidden',
          `This credential was issued for ${serviceEnvironment}; it does not report ${d.environment} deployments.`,
        );
    }
    if (d.version !== expected) throw stale();
    if (d.provider === 'github')
      throw new DomainError(
        'conflict',
        'This deployment is recorded on GitHub; its outcome is read from GitHub (refresh), not reported.',
      );
    if (d.status !== 'in_progress')
      throw new DomainError(
        'conflict',
        `This deployment is ${d.status}; only an in-progress deployment has an outcome to report.`,
      );
    if (d.environment === 'production' && input.outcome === 'succeeded') {
      if (!ctx.role || !roleMeets(ctx.role, 'admin'))
        throw new DomainError(
          'forbidden',
          'Only an owner or admin can report a production deployment succeeded.',
        );
      const req = d.approval_request_id
        ? await trx
            .selectFrom('approval_requests')
            .select(['requested_by_type', 'requested_by_id'])
            .where('id', '=', d.approval_request_id)
            .executeTakeFirst()
        : undefined;
      if (req?.requested_by_type === 'human' && req.requested_by_id === ctx.scope.userId)
        throw new DomainError(
          'forbidden',
          'You asked for this promotion; someone else must report it succeeded.',
        );
    }
    const row = await this.finish(trx, ctx, d, input.outcome, {
      detail: input.detail ?? null,
      environmentUrl: input.environmentUrl ?? null,
      logUrl: input.logUrl ?? null,
      source: 'report',
    });
    return toDeployment(row, await gatedEnvironments(trx, row.company_id));
  }

  /** Ends an in-progress deployment; a succeeded rollback marks what it rolled back. */
  private async finish(
    trx: Trx,
    ctx: ReleaseCtx,
    d: DeploymentRow,
    outcome: 'succeeded' | 'failed',
    o: {
      detail: string | null;
      environmentUrl: string | null;
      logUrl: string | null;
      source: 'github' | 'report';
    },
  ) {
    const url = (u: string | null) => (u && /^https?:\/\/\S+$/.test(u) ? u.slice(0, 500) : null);
    const row = await trx
      .updateTable('deployments')
      .set({
        status: outcome,
        finished_at: new Date(),
        status_detail:
          o.detail ?? (outcome === 'succeeded' ? 'Reported succeeded.' : 'Reported failed.'),
        environment_url: url(o.environmentUrl) ?? d.environment_url,
        log_url: url(o.logUrl) ?? d.log_url,
      })
      .where('id', '=', d.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    let rolledBack: string | null = null;
    if (outcome === 'succeeded' && d.rolls_back_deployment_id) {
      const prior = await trx
        .updateTable('deployments')
        .set({ status: 'rolled_back' })
        .where('id', '=', d.rolls_back_deployment_id)
        .where('status', '=', 'succeeded')
        .returning('id')
        .executeTakeFirst();
      rolledBack = prior?.id ?? null;
    }
    await this.audit(
      trx,
      ctx,
      `deployment.${outcome}`,
      'deployment',
      d.id,
      {
        applicationId: d.application_id,
        environment: d.environment,
        revision: d.revision,
        source: o.source,
        rolledBack,
      },
      outcome === 'succeeded' ? 'DeploymentSucceeded' : 'DeploymentFailed',
      row.version,
    );
    if (rolledBack)
      await this.audit(
        trx,
        ctx,
        'deployment.rolled_back',
        'deployment',
        rolledBack,
        { byDeploymentId: d.id, revision: d.revision },
        'DeploymentRolledBack',
      );
    return row;
  }

  // ------------------------------------------------------------------ trace (LIF-009)
  /**
   * Per application of a company (paged in registration order, like the applications list):
   * the live deployment in staging and production (the latest `succeeded` one) and the latest
   * attempt when it is a different deployment, so a failed promotion after a success shows
   * both. With no succeeded deployment the live one is `unknown`, never guessed from attempts.
   * Runs under tenant RLS: another tenant's company is 404.
   */
  async releaseOverview(
    scope: TenantScope,
    companyId: string,
    cursors: CursorCodec,
    limit: number,
    cursor?: string,
  ): Promise<In<typeof ReleaseOverviewPage>> {
    const listScope = `release-overview:${scope.tenantId}:${companyId}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const { apps, live, latest, verified } = await withTenantTx(this.db, scope, async (trx) => {
      const company = await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst();
      if (!company) throw notFound();
      let q = trx
        .selectFrom('applications')
        .select(['id', 'name'])
        .select(sql<string>`created_at::text`.as('cursor_ts'))
        .where('company_id', '=', companyId);
      if (after)
        q = q.where(sql<boolean>`(created_at, id) > (${after.ts}::timestamptz, ${after.id}::uuid)`);
      const apps = await q
        .orderBy('created_at')
        .orderBy('id')
        .limit(limit + 1)
        .execute();
      const ids = apps.slice(0, limit).map((a) => a.id);
      if (ids.length === 0) return { apps, live: [], latest: [], verified: new Map() };
      const base = () =>
        trx
          .selectFrom('deployments')
          .selectAll()
          .where('application_id', 'in', ids)
          .where('environment', 'in', ['staging', 'production'])
          .distinctOn(['application_id', 'environment']);
      const [live, latest] = await Promise.all([
        base()
          .where('status', '=', 'succeeded')
          .orderBy('application_id')
          .orderBy('environment')
          .orderBy(sql`finished_at DESC NULLS LAST`)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .execute(),
        base()
          .orderBy('application_id')
          .orderBy('environment')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .execute(),
      ]);
      // Post-release verification of each live deployment (ADR-0064): unknown without a check.
      return { apps, live, latest, verified: await this.verification.summaries(trx, live) };
    });
    const key = (r: DeploymentRow) => `${r.application_id}:${r.environment}`;
    const liveBy = new Map(live.map((r) => [key(r), r]));
    const latestBy = new Map(latest.map((r) => [key(r), r]));
    const env = (applicationId: string, environment: 'staging' | 'production') => {
      const s = liveBy.get(`${applicationId}:${environment}`);
      const l = latestBy.get(`${applicationId}:${environment}`);
      return {
        lastSuccess: s
          ? {
              status: 'known' as const,
              value: {
                deploymentId: s.id,
                revision: s.revision,
                shortRevision: s.revision.slice(0, 12),
                outcomeSource:
                  s.provider === 'github' ? ('github' as const) : ('platform' as const),
                finishedAt: iso(s.finished_at),
                recordedAt: s.updated_at.toISOString(),
                verification: verified.get(s.id) ?? {
                  status: 'unknown' as const,
                  checkId: null,
                  observedAt: null,
                  reason: 'No post-release check is recorded.',
                },
              },
            }
          : {
              status: 'unknown' as const,
              reason: l
                ? `No succeeded deployment to ${environment} is recorded.`
                : `No deployment to ${environment} is recorded.`,
            },
        latestAttempt:
          l && l.id !== s?.id
            ? {
                deploymentId: l.id,
                revision: l.revision,
                shortRevision: l.revision.slice(0, 12),
                status: l.status,
                updatedAt: l.updated_at.toISOString(),
              }
            : null,
      };
    };
    const page = apps.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((a) => ({
        applicationId: a.id,
        name: a.name,
        staging: env(a.id, 'staging'),
        production: env(a.id, 'production'),
      })),
      nextCursor:
        apps.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  /**
   * deployment → artifact (deployed_as) → repository (built_from) → revision → pull requests
   * whose head or merge commit is the revision → tasks → evidence and tests → design brief and
   * approved concept. Every link that cannot be established is returned as `unknown` with the
   * reason; nothing is inferred.
   */
  async trace(scope: TenantScope, id: string): Promise<In<typeof DeploymentTrace>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const d = await this.load(trx, id);
      const gated = await gatedEnvironments(trx, d.company_id);
      const unknown = (reason: string) => ({ status: 'unknown' as const, reason });

      const deployedAs = await trx
        .selectFrom('asset_relations')
        .select('from_id')
        .where('relation', '=', 'deployed_as')
        .where('to_type', '=', 'deployment')
        .where('to_id', '=', d.id)
        .where('from_type', '=', 'artifact')
        .executeTakeFirst();
      const artifactId = deployedAs?.from_id ?? (d.status === 'requested' ? d.artifact_id : null);
      const art = artifactId
        ? await trx
            .selectFrom('artifacts_built as a')
            .innerJoin('builds as b', 'b.id', 'a.build_id')
            .select([
              'a.id',
              'a.name',
              'a.digest',
              'a.kind',
              'a.uri',
              'b.id as build_id',
              'b.source',
              'b.status as build_status',
              'b.external_id',
              'b.url',
            ])
            .where('a.id', '=', artifactId)
            .executeTakeFirst()
        : undefined;
      const artifact = art
        ? {
            status: 'known' as const,
            value: {
              id: art.id,
              name: art.name,
              digest: art.digest,
              kind: art.kind,
              uri: art.uri,
              via: deployedAs ? ('deployed_as' as const) : ('deployment_record' as const),
              build: {
                id: art.build_id,
                source: art.source,
                status: art.build_status,
                externalId: art.external_id,
                url: art.url,
              },
            },
          }
        : unknown('No deployed_as relation records which artifact this deployment deployed.');

      const builtFrom = art
        ? await trx
            .selectFrom('asset_relations as r')
            .innerJoin('repositories as p', 'p.id', 'r.to_id')
            .select(['p.id', 'p.provider', 'p.owner_name', 'p.repo_name'])
            .where('r.from_type', '=', 'artifact')
            .where('r.from_id', '=', art.id)
            .where('r.relation', '=', 'built_from')
            .where('r.to_type', '=', 'repository')
            .executeTakeFirst()
        : undefined;
      const repository = builtFrom
        ? {
            status: 'known' as const,
            value: {
              id: builtFrom.id,
              provider: builtFrom.provider,
              ownerName: builtFrom.owner_name,
              repoName: builtFrom.repo_name,
            },
          }
        : unknown(
            art
              ? 'No built_from relation records the repository this artifact was built from.'
              : 'The artifact is unknown, so the repository it was built from is unknown.',
          );

      let pullRequests: In<typeof DeploymentTrace>['pullRequests'];
      if (!builtFrom) {
        pullRequests = unknown(
          'The repository is unknown, so pull requests cannot be matched to the revision.',
        );
      } else {
        const prs = await trx
          .selectFrom('pull_requests')
          .selectAll()
          .where('repository_id', '=', builtFrom.id)
          .where((eb) =>
            eb.or([eb('head_sha', '=', d.revision), eb('merge_commit_sha', '=', d.revision)]),
          )
          .orderBy('created_at')
          .execute();
        if (prs.length === 0)
          pullRequests = unknown(
            `No tracked pull request of ${builtFrom.owner_name}/${builtFrom.repo_name} has ${d.revision.slice(0, 12)} as its head or merge commit.`,
          );
        else {
          const items = [];
          for (const pr of prs) items.push(await this.tracePullRequest(trx, pr, d.revision));
          pullRequests = { status: 'known', value: items };
        }
      }
      return {
        deployment: toDeployment(d, gated),
        artifact,
        repository,
        revision: d.revision,
        pullRequests,
        coverage:
          'Pull requests are matched when the deployed revision is their head commit or the merge commit the platform observed. Whether a revision contains a pull request through later commits is not computed, so an unknown link means "not established", not "absent".',
        verification: await this.verification.view(trx, d),
        stagingEvidence: await this.staging.view(trx, d),
        statusReads: await deploymentStatusReads(trx, d),
      };
    });
  }

  private async tracePullRequest(
    trx: Trx,
    pr: Selectable<Schema['pull_requests']>,
    revision: string,
  ) {
    const task = await trx
      .selectFrom('tasks')
      .select(['id', 'project_id', 'title', 'state', 'design_brief_id'])
      .where('id', '=', pr.task_id)
      .executeTakeFirstOrThrow();
    const taskPrs = await trx
      .selectFrom('pull_requests')
      .select('id')
      .where('task_id', '=', task.id)
      .execute();
    const runs = await trx
      .selectFrom('agent_runs')
      .select('id')
      .where('task_id', '=', task.id)
      .execute();
    const brief = task.design_brief_id
      ? await trx
          .selectFrom('design_briefs')
          .selectAll()
          .where('id', '=', task.design_brief_id)
          .executeTakeFirst()
      : undefined;
    const concept = brief?.approved_concept_id
      ? await trx
          .selectFrom('design_concepts')
          .select(['id', 'title', 'prototype_artifact_id', 'author_type'])
          .where('id', '=', brief.approved_concept_id)
          .executeTakeFirst()
      : undefined;
    const subjects = [
      task.id,
      ...taskPrs.map((p) => p.id),
      ...runs.map((r) => r.id),
      ...(concept ? [concept.id] : []),
    ];
    const ev = await trx
      .selectFrom('evidence_records')
      .selectAll()
      .where('subject_id', 'in', subjects)
      .orderBy('observed_at')
      .execute();
    const named = (summary: unknown) => {
      const h = (summary as { headSha?: unknown } | null)?.headSha;
      return typeof h === 'string' && /^[0-9a-f]{40}$/.test(h) ? h : null;
    };
    const view = ev.map((e) => ({
      id: e.id,
      subjectType: e.subject_type,
      subjectId: e.subject_id,
      evidenceType: e.evidence_type,
      origin: e.origin,
      artifactUri: e.artifact_uri,
      contentSha256: e.content_sha256,
      observedAt: e.observed_at.toISOString(),
      revision: named(e.summary),
      revisionMatch: !named(e.summary)
        ? ('unknown' as const)
        : named(e.summary) === revision
          ? ('deployed_revision' as const)
          : ('different_revision' as const),
    }));
    const design = !task.design_brief_id
      ? { status: 'unknown' as const, reason: 'The task names no design brief.' }
      : !brief
        ? { status: 'unknown' as const, reason: 'The task’s design brief is not visible.' }
        : {
            status: 'known' as const,
            value: {
              briefId: brief.id,
              title: brief.title,
              status: brief.status,
              version: brief.version,
              approvedConcept: concept
                ? {
                    status: 'known' as const,
                    value: {
                      id: concept.id,
                      title: concept.title,
                      prototypeArtifactId: concept.prototype_artifact_id,
                      authorType: concept.author_type,
                    },
                  }
                : {
                    status: 'unknown' as const,
                    reason: 'The design brief has no approved concept.',
                  },
            },
          };
    return {
      id: pr.id,
      number: pr.number,
      url: pr.url,
      state: pr.state,
      headSha: pr.head_sha,
      mergeCommitSha: pr.merge_commit_sha,
      matchedBy: pr.head_sha === revision ? ('head_sha' as const) : ('merge_commit_sha' as const),
      checksStatus: pr.checks_status,
      checksCompleteness: pr.checks_completeness,
      task: {
        id: task.id,
        projectId: task.project_id,
        title: task.title,
        state: task.state,
        evidence: view.filter((e) => !TEST_EVIDENCE.has(e.evidenceType)),
        tests: view.filter((e) => TEST_EVIDENCE.has(e.evidenceType)),
        design,
      },
    };
  }
}
