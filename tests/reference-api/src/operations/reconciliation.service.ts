import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DriftFinding,
  DriftFindingList,
  DriftFindingQuery,
  ReconciliationResult,
  ReconciliationRun,
  ReconciliationSchedule,
  ReconciliationScheduleUpdate,
} from '@aicos/contracts';
import { contractDigest } from '@aicos/application-catalog';
import { can } from '@aicos/authz';
import { DomainError } from '@aicos/domain';
import { ProviderError, redact, type RepositoryService } from '@aicos/integrations';
import {
  withTenantTx,
  type DB as Schema,
  type DriftFindingsTable,
  type DriftKind,
  type DriftSubjectType,
  type ReconciliationRunsTable,
  type RepositoriesTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { actorTx, type ActorCtx } from '../common/actor-tx.js';
import { EngineeringService } from '../engineering/engineering.service.js';
import { KnowledgeIngestService } from '../knowledge/knowledge-ingest.service.js';

type Trx = Transaction<Schema>;
type Result = z.infer<typeof ReconciliationResult>;
const iso = (d: Date) => d.toISOString();
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

const RECONCILE_LIMIT = 50;
/** Interfaces compared with their source per run (oldest registrations first). */
const INTERFACE_LIMIT = 500;
/** Open PRs observed longer ago than this are re-read during reconciliation. */
const PR_STALE_MS = 60 * 60_000;
/** Repositories observed longer ago than this are re-verified, and reported if that fails. */
export const REPO_STALE_MS = 24 * 60 * 60_000;
/** Dependency edges without an observation for this long are stale (LIF-010). */
export const DEPENDENCY_STALE_MS = 90 * 24 * 60 * 60_000;
const MAX_RUN_FAILURES = 200;

interface Detection {
  subjectId: string;
  fingerprint: string;
  details: Record<string, unknown>;
  /** api_spec_drift only: what knowledge to mark stale when the finding is new. */
  iface?: { id: string; companyId: string; versionId: string };
}

interface DriftCounts {
  interfacesChecked: number;
  detected: number;
  newFindings: number;
  stillOpen: number;
  noLongerDetected: number;
  knowledgeMarkedStale: number;
  /** Current restricted API-spec items the run's actor could not see, so did not mark stale. */
  restrictedKnowledgeNotMarked: number;
  /** More interfaces have a registered source than one run compares (INTERFACE_LIMIT). */
  interfacesTruncated: boolean;
  failed: { id: string; error: string }[];
}

/** The scheduler's claim on a schedule: renewed while the run works, re-checked before recording. */
export interface ScheduleLease {
  scheduleId: string;
  token: string;
  seconds: number;
}

/** Subjects a kind evaluated: all of the company's, or an explicit set. */
type Evaluated = 'all' | Set<string>;

const fingerprint = (v: Record<string, unknown>) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');

const message = (e: unknown) =>
  (e instanceof DomainError ? e.detail : e instanceof Error ? e.message : 'unknown error').slice(
    0,
    300,
  );

const SUBJECT: Record<DriftKind, DriftSubjectType> = {
  api_spec_drift: 'interface',
  stale_repository: 'repository',
  stale_dependency: 'dependency_edge',
  consumer_missing_version: 'access_grant',
};

export const toDriftFinding = (
  r: Selectable<DriftFindingsTable>,
): z.infer<typeof DriftFinding> => ({
  id: r.id,
  companyId: r.company_id,
  kind: r.kind,
  subjectType: r.subject_type,
  subjectId: r.subject_id,
  details: r.details,
  detectedAt: iso(r.detected_at),
  lastSeenAt: iso(r.last_seen_at),
  detectedBy: r.detected_by,
  resolvedAt: r.resolved_at ? iso(r.resolved_at) : null,
  resolvedBy: r.resolved_by,
  resolution: r.resolution,
  resolutionReason: r.resolution_reason,
  version: r.version,
});

const toRun = (r: Selectable<ReconciliationRunsTable>): z.infer<typeof ReconciliationRun> => ({
  id: r.id,
  companyId: r.company_id,
  scheduleId: r.schedule_id,
  trigger: r.trigger,
  actorType: r.actor_type,
  actorId: r.actor_id,
  status: r.status,
  counts: r.counts,
  failures: r.failures as z.infer<typeof ReconciliationRun>['failures'],
  startedAt: iso(r.started_at),
  finishedAt: iso(r.finished_at),
});

/**
 * Provider reconciliation and drift detection for one company (SAD §12.3, INT-011, LIF-010;
 * ADR-0027 as amended by ADR-0037). The same code runs on demand (a person with
 * integration.manage) and on a schedule (the tenant's service principal):
 *
 * 1. re-reads pull requests a webhook invalidated or that were not observed recently, and
 *    re-verifies repositories whose observation is stale;
 * 2. compares each interface's contract in source (default branch head) with its latest
 *    published version, and looks for stale repositories, stale dependencies (retired provider
 *    or no observation in 90 days) and consumers granted access without a recorded version;
 * 3. records explicit drift findings (never rewriting catalog data), marks API-spec knowledge
 *    of drifted interfaces stale, and records the run.
 *
 * Each item succeeds or fails on its own; failures are recorded, never hidden.
 */
@Injectable()
export class ReconciliationService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(EngineeringService) private readonly eng: EngineeringService,
    @Inject(KnowledgeIngestService) private readonly ingest: KnowledgeIngestService,
  ) {}

  async run(
    ctx: ActorCtx,
    companyId: string,
    opts: { trigger: 'manual' | 'schedule'; scheduleId?: string; lease?: ScheduleLease },
  ): Promise<Result> {
    if (ctx.actorType === 'service' && !can('service', 'integration.reconcile'))
      throw new DomainError('forbidden', 'integration.reconcile is not granted to the service.');
    const startedAt = new Date();
    // A scheduled run renews its lease while it works (at most once a minute) and stops if it
    // lost it, so a slow run is never duplicated by another runner (ADR-0037).
    let renewedAt = Date.now();
    const keepLease = async (force = false) => {
      const lease = opts.lease;
      if (!lease || (!force && Date.now() - renewedAt < 60_000)) return;
      await actorTx(this.db, ctx, (trx) => this.renewLease(trx, lease));
      renewedAt = Date.now();
    };
    const { prs, repos } = await actorTx(this.db, ctx, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      const prs = await trx
        .selectFrom('pull_requests')
        .select('id')
        .where('company_id', '=', companyId)
        .where((eb) =>
          eb.or([
            eb('needs_refresh', '=', true),
            eb.and([
              eb('state', '=', 'open'),
              eb('observed_at', '<', new Date(Date.now() - PR_STALE_MS)),
            ]),
          ]),
        )
        .orderBy('observed_at')
        .limit(RECONCILE_LIMIT)
        .execute();
      const repos = await trx
        .selectFrom('repositories')
        .select(['id', 'connection_id', 'provider'])
        .where('company_id', '=', companyId)
        .where((eb) =>
          eb.or([eb('connection_id', 'is not', null), eb('provider', '=', 'local_git')]),
        )
        .where((eb) =>
          eb.or([
            eb('observed_at', 'is', null),
            eb('observed_at', '<', new Date(Date.now() - REPO_STALE_MS)),
          ]),
        )
        .orderBy('observed_at')
        .limit(RECONCILE_LIMIT)
        .execute();
      return { prs, repos };
    });
    const out: Omit<Result, 'runId'> = {
      pullRequests: { checked: prs.length, refreshed: 0, failed: [] },
      repositories: { checked: repos.length, verified: 0, unreachable: 0, failed: [] },
      drift: {
        interfacesChecked: 0,
        detected: 0,
        newFindings: 0,
        stillOpen: 0,
        noLongerDetected: 0,
        knowledgeMarkedStale: 0,
        restrictedKnowledgeNotMarked: 0,
        interfacesTruncated: false,
        failed: [],
      },
    };
    for (const p of prs) {
      try {
        await this.eng.refreshPullRequest(ctx, p.id);
        out.pullRequests.refreshed += 1;
      } catch (e) {
        out.pullRequests.failed.push({ id: p.id, error: message(e) });
      }
      await keepLease();
    }
    for (const r of repos) {
      try {
        const v = await this.eng.verifyRepository(
          ctx,
          r.id,
          r.provider === 'local_git' ? undefined : (r.connection_id ?? undefined),
        );
        if (v.verificationStatus === 'verified') out.repositories.verified += 1;
        else out.repositories.unreachable += 1;
      } catch (e) {
        out.repositories.failed.push({ id: r.id, error: message(e) });
      }
      await keepLease();
    }
    out.drift = await this.detectDrift(ctx, companyId, keepLease);

    const failures = [
      ...out.pullRequests.failed.map((f) => ({ kind: 'pull_request', ...f })),
      ...out.repositories.failed.map((f) => ({ kind: 'repository', ...f })),
      ...out.drift.failed.map((f) => ({ kind: 'interface', ...f })),
    ].slice(0, MAX_RUN_FAILURES);
    const counts = {
      pullRequests: { ...out.pullRequests, failed: out.pullRequests.failed.length },
      repositories: { ...out.repositories, failed: out.repositories.failed.length },
      drift: { ...out.drift, failed: out.drift.failed.length },
    };
    const runId = await actorTx(this.db, ctx, async (trx) => {
      // Still holding the schedule? (Re-checked in the transaction that records the run.)
      if (opts.lease) await this.renewLease(trx, opts.lease);
      const run = await this.recordRun(trx, ctx, companyId, opts, startedAt, counts, failures);
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        actorType: ctx.actorType ?? 'human',
        correlationId: ctx.correlationId,
        action: 'reconciliation.ran',
        resourceType: 'company',
        resourceId: companyId,
        metadata: { runId: run, trigger: opts.trigger, ...counts },
        event: { type: 'ReconciliationRan', version: 1, payload: { companyId, runId: run } },
      });
      return run;
    });
    return { runId, ...out };
  }

  /** Extends the scheduler's lease; throws when another runner holds the schedule now. */
  private async renewLease(trx: Trx, lease: ScheduleLease): Promise<void> {
    const r = await trx
      .updateTable('reconciliation_schedules')
      .set({ claimed_until: sql<Date>`now() + make_interval(secs => ${lease.seconds}::integer)` })
      .where('id', '=', lease.scheduleId)
      .where('claim_token', '=', lease.token)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) !== 1) throw new Error('reconciliation schedule lease lost');
  }

  private async recordRun(
    trx: Trx,
    ctx: ActorCtx,
    companyId: string,
    opts: { trigger: 'manual' | 'schedule'; scheduleId?: string },
    startedAt: Date,
    counts: Record<string, unknown>,
    failures: { kind: string; id: string | null; error: string }[],
  ): Promise<string> {
    const row = await trx
      .insertInto('reconciliation_runs')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        schedule_id: opts.scheduleId ?? null,
        trigger: opts.trigger,
        actor_type: ctx.actorType ?? 'human',
        actor_id: ctx.scope.userId,
        status: failures.length ? 'completed_with_failures' : 'succeeded',
        counts: JSON.stringify(counts),
        failures: JSON.stringify(failures),
        started_at: startedAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** A scheduled run that could not complete at all is still recorded, with its error. */
  async recordFailedRun(
    ctx: ActorCtx,
    companyId: string,
    scheduleId: string,
    startedAt: Date,
    error: unknown,
  ): Promise<void> {
    await actorTx(this.db, ctx, async (trx) => {
      const failures = [{ kind: 'run', id: null, error: message(error) }];
      const run = await this.recordRun(
        trx,
        ctx,
        companyId,
        { trigger: 'schedule', scheduleId },
        startedAt,
        {},
        failures,
      );
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        actorType: ctx.actorType ?? 'human',
        correlationId: ctx.correlationId,
        action: 'reconciliation.failed',
        resourceType: 'company',
        resourceId: companyId,
        metadata: { runId: run, error: failures[0]?.error },
        event: { type: 'ReconciliationFailed', version: 1, payload: { companyId, runId: run } },
      });
    });
  }

  // ------------------------------------------------------------------ drift detection (LIF-010)
  private async detectDrift(
    ctx: ActorCtx,
    companyId: string,
    keepLease: () => Promise<void>,
  ): Promise<DriftCounts> {
    const counts: DriftCounts = {
      interfacesChecked: 0,
      detected: 0,
      newFindings: 0,
      stillOpen: 0,
      noLongerDetected: 0,
      knowledgeMarkedStale: 0,
      restrictedKnowledgeNotMarked: 0,
      interfacesTruncated: false,
      failed: [],
    };
    // 1. Interfaces with a registered source in a verified repository, their latest published
    //    version, and an adapter per repository (resolved in the transaction, used outside it).
    const plan = await actorTx(this.db, ctx, async (trx) => {
      const rows = await trx
        .selectFrom('interfaces as i')
        .innerJoin('repositories as r', 'r.id', 'i.source_repository_id')
        .select(['i.id', 'i.name', 'i.company_id', 'i.source_path', 'r.id as repository_id'])
        .where('i.company_id', '=', companyId)
        .where('i.source_path', 'is not', null)
        .where('r.verification_status', '=', 'verified')
        .where('r.default_branch', 'is not', null)
        .orderBy('i.created_at')
        .orderBy('i.id')
        .limit(INTERFACE_LIMIT + 1)
        .execute();
      if (rows.length > INTERFACE_LIMIT) {
        counts.interfacesTruncated = true;
        rows.length = INTERFACE_LIMIT;
      }
      if (rows.length === 0) return [];
      const latest = await trx
        .selectFrom('interface_versions')
        .select(['id', 'interface_id', 'contract_digest', 'semantic_version'])
        .distinctOn('interface_id')
        .where(
          'interface_id',
          'in',
          rows.map((r) => r.id),
        )
        .orderBy('interface_id')
        .orderBy('published_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      const byIface = new Map(latest.map((v) => [v.interface_id, v]));
      const repoRows = await trx
        .selectFrom('repositories')
        .selectAll()
        .where('id', 'in', [...new Set(rows.map((r) => r.repository_id))])
        .execute();
      const clients = new Map<
        string,
        | { repo: Selectable<RepositoriesTable>; service: RepositoryService; secret: string | null }
        | { repo: Selectable<RepositoriesTable>; error: string }
      >();
      for (const repo of repoRows) {
        try {
          clients.set(repo.id, {
            repo,
            ...(await this.eng.repositoryClient(trx, ctx.scope.tenantId, repo)),
          });
        } catch (e) {
          clients.set(repo.id, { repo, error: message(e) });
        }
      }
      return rows.flatMap((r) => {
        const version = byIface.get(r.id);
        const client = clients.get(r.repository_id);
        // Nothing published yet: there is no catalog claim to compare against.
        return version && client ? [{ iface: r, version, client }] : [];
      });
    });

    // 2. Read each source file at the default branch head (outside any transaction).
    const specDetections = new Map<string, Detection>();
    const evaluated = new Set<string>();
    for (const { iface, version, client } of plan) {
      counts.interfacesChecked += 1;
      if ('error' in client) {
        counts.failed.push({ id: iface.id, error: client.error });
        continue;
      }
      const { repo, service, secret } = client;
      const path = iface.source_path as string;
      const ref = repo.default_branch as string;
      let reason: 'content_differs' | 'missing' | 'unparseable' | null = null;
      let sourceDigest: string | null = null;
      let blobSha: string | null = null;
      await keepLease();
      try {
        const file = await service.getFile(repo.owner_name, repo.repo_name, path, ref);
        blobSha = file.blobSha;
        try {
          sourceDigest = contractDigest(JSON.parse(Buffer.from(file.content).toString('utf8')));
          if (sourceDigest !== version.contract_digest) reason = 'content_differs';
        } catch {
          reason = 'unparseable';
        }
      } catch (e) {
        if (e instanceof ProviderError && e.status === 404) reason = 'missing';
        else {
          counts.failed.push({
            id: iface.id,
            error: redact(message(e), secret ? [secret] : []),
          });
          continue;
        }
      }
      evaluated.add(iface.id);
      if (!reason) continue;
      specDetections.set(iface.id, {
        subjectId: iface.id,
        // The canonical digest, not the blob: reformatting the file is not a new discrepancy.
        fingerprint: fingerprint({ v: version.id, digest: sourceDigest, reason }),
        details: {
          reason,
          interfaceName: iface.name,
          repositoryId: repo.id,
          sourceUri: repo.source_uri,
          path,
          ref,
          blobSha,
          sourceDigest,
          publishedVersionId: version.id,
          publishedVersion: version.semantic_version,
          publishedDigest: version.contract_digest,
        },
        iface: { id: iface.id, companyId: iface.company_id, versionId: version.id },
      });
    }

    // 3. Everything else is decided from recorded state, then all findings are reconciled in
    //    one transaction.
    await actorTx(this.db, ctx, async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'reconciliation-drift:' + companyId}::text, 0))`.execute(
        trx,
      );
      const now = Date.now();
      const repos = await trx
        .selectFrom('repositories')
        .select(['id', 'verification_status', 'observed_at', 'source_uri'])
        .where('company_id', '=', companyId)
        .where('observed_at', 'is not', null)
        .where((eb) =>
          eb.or([
            eb('verification_status', 'in', ['unreachable', 'stale']),
            eb('observed_at', '<', new Date(now - REPO_STALE_MS)),
          ]),
        )
        .execute();
      const repoDetections = new Map<string, Detection>();
      for (const r of repos) {
        const reason =
          r.verification_status === 'unreachable' || r.verification_status === 'stale'
            ? r.verification_status
            : 'not_observed_recently';
        repoDetections.set(r.id, {
          subjectId: r.id,
          fingerprint: fingerprint({ reason }),
          details: {
            reason,
            sourceUri: r.source_uri,
            verificationStatus: r.verification_status,
            observedAt: r.observed_at ? iso(r.observed_at) : null,
          },
        });
      }

      const edges = await trx
        .selectFrom('dependency_edges as e')
        .innerJoin('applications as pa', 'pa.id', 'e.provider_application_id')
        .innerJoin('interface_versions as v', 'v.id', 'e.interface_version_id')
        .select([
          'e.id',
          'e.consumer_application_id',
          'e.provider_application_id',
          'e.interface_version_id',
          'e.environment',
          'v.semantic_version',
          'v.lifecycle as version_lifecycle',
          'pa.lifecycle_state',
          sql<Date>`coalesce(e.verified_at, e.created_at)`.as('last_observed'),
        ])
        .where('e.company_id', '=', companyId)
        .where('e.retired_at', 'is', null)
        .where('e.provenance', '<>', 'inferred_candidate')
        .where((eb) =>
          eb.or([
            // CAP-015: the version itself is retired, or its whole provider application is.
            eb('v.lifecycle', '=', 'retired'),
            eb('pa.lifecycle_state', '=', 'retired'),
            eb(
              sql`coalesce(e.verified_at, e.created_at)`,
              '<',
              new Date(now - DEPENDENCY_STALE_MS),
            ),
          ]),
        )
        .execute();
      const depDetections = new Map<string, Detection>();
      for (const e of edges) {
        const reason =
          e.version_lifecycle === 'retired' || e.lifecycle_state === 'retired'
            ? 'retired_version'
            : 'not_observed_90_days';
        depDetections.set(e.id, {
          subjectId: e.id,
          fingerprint: fingerprint({ reason, v: e.interface_version_id }),
          details: {
            reason,
            consumerApplicationId: e.consumer_application_id,
            providerApplicationId: e.provider_application_id,
            interfaceVersionId: e.interface_version_id,
            semanticVersion: e.semantic_version,
            environment: e.environment,
            providerLifecycle: e.lifecycle_state,
            versionLifecycle: e.version_lifecycle,
            lastObservedAt: iso(new Date(e.last_observed)),
          },
        });
      }

      const grants = await trx
        .selectFrom('access_grants as g')
        .select(['g.id', 'g.consumer_application_id', 'g.interface_id', 'g.environment'])
        .where('g.company_id', '=', companyId)
        .where('g.status', '=', 'approved')
        // An expired grant no longer authorizes anything, so no version is missing for it.
        .where('g.expires_at', '>', new Date())
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('dependency_edges as e')
                .innerJoin('interface_versions as v', 'v.id', 'e.interface_version_id')
                .select(sql`1`.as('one'))
                .whereRef('e.consumer_application_id', '=', 'g.consumer_application_id')
                .whereRef('v.interface_id', '=', 'g.interface_id')
                .whereRef('e.environment', '=', 'g.environment')
                .where('e.retired_at', 'is', null),
            ),
          ),
        )
        .execute();
      const grantDetections = new Map<string, Detection>();
      for (const g of grants)
        grantDetections.set(g.id, {
          subjectId: g.id,
          fingerprint: fingerprint({ grant: g.id }),
          details: {
            reason: 'no_dependency_version_recorded',
            consumerApplicationId: g.consumer_application_id,
            interfaceId: g.interface_id,
            environment: g.environment,
          },
        });

      // Open API-spec findings whose interface can no longer be compared at all (source cleared,
      // repository no longer verified, interface gone) are closed with that reason. Interfaces
      // that failed to read, or were beyond this run's limit, stay as they are.
      const openSpec = await trx
        .selectFrom('drift_findings')
        .select('subject_id')
        .where('company_id', '=', companyId)
        .where('kind', '=', 'api_spec_drift')
        .where('resolved_at', 'is', null)
        .execute();
      const unknown = openSpec.map((f) => f.subject_id).filter((id) => !evaluated.has(id));
      const unevaluable = new Map<string, string>();
      if (unknown.length) {
        const stillComparable = new Set(
          (
            await trx
              .selectFrom('interfaces as i')
              .innerJoin('repositories as r', 'r.id', 'i.source_repository_id')
              .select('i.id')
              .where('i.id', 'in', unknown)
              .where('i.source_path', 'is not', null)
              .where('r.verification_status', '=', 'verified')
              .where('r.default_branch', 'is not', null)
              .execute()
          ).map((r) => r.id),
        );
        for (const id of unknown)
          if (!stillComparable.has(id))
            unevaluable.set(
              id,
              'The interface source is no longer registered in a verified repository; it cannot be compared.',
            );
      }
      await this.apply(
        trx,
        ctx,
        companyId,
        'api_spec_drift',
        specDetections,
        evaluated,
        counts,
        unevaluable,
      );
      await this.apply(trx, ctx, companyId, 'stale_repository', repoDetections, 'all', counts);
      await this.apply(trx, ctx, companyId, 'stale_dependency', depDetections, 'all', counts);
      await this.apply(
        trx,
        ctx,
        companyId,
        'consumer_missing_version',
        grantDetections,
        'all',
        counts,
      );
    });
    counts.detected = counts.newFindings + counts.stillOpen;
    return counts;
  }

  /**
   * Reconciles one kind's open findings with what was detected now: a known discrepancy is
   * refreshed, one that went away (on a subject that was evaluated) is resolved as
   * `no_longer_detected`, a new one is recorded unless a person already resolved exactly it.
   */
  private async apply(
    trx: Trx,
    ctx: ActorCtx,
    companyId: string,
    kind: DriftKind,
    detected: Map<string, Detection>,
    evaluated: Evaluated,
    counts: DriftCounts,
    unevaluable: Map<string, string> = new Map(),
  ): Promise<void> {
    const wasEvaluated = (id: string) => evaluated === 'all' || evaluated.has(id);
    const now = new Date();
    const actorType = ctx.actorType ?? 'human';
    const audit = (id: string, action: string, metadata: Record<string, unknown>, event: string) =>
      recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        actorType,
        correlationId: ctx.correlationId,
        action,
        resourceType: 'drift_finding',
        resourceId: id,
        metadata,
        event: { type: event, version: 1, payload: { findingId: id, companyId, ...metadata } },
      });
    const open = await trx
      .selectFrom('drift_findings')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('kind', '=', kind)
      .where('resolved_at', 'is', null)
      .execute();
    const pending = new Map(detected);
    for (const f of open) {
      const d = pending.get(f.subject_id);
      if (d && d.fingerprint === f.fingerprint) {
        await trx
          .updateTable('drift_findings')
          .set({ last_seen_at: now, details: JSON.stringify(d.details) })
          .where('id', '=', f.id)
          .execute();
        counts.stillOpen += 1;
        pending.delete(f.subject_id);
      } else if (d || wasEvaluated(f.subject_id) || unevaluable.has(f.subject_id)) {
        await trx
          .updateTable('drift_findings')
          .set({
            resolved_at: now,
            resolved_by: ctx.scope.userId,
            resolution: 'no_longer_detected',
            resolution_reason: d
              ? 'Superseded by a newer discrepancy on the same subject.'
              : (unevaluable.get(f.subject_id) ?? 'No longer detected by reconciliation.'),
          })
          .where('id', '=', f.id)
          .execute();
        await audit(
          f.id,
          'drift.no_longer_detected',
          { kind, subjectId: f.subject_id },
          'DriftNoLongerDetected',
        );
        counts.noLongerDetected += 1;
      }
    }
    // A person's acknowledgement covers one episode: once the subject is seen clean, it lapses,
    // so a later recurrence of the same discrepancy is raised again.
    const clean = evaluated === 'all' ? null : [...evaluated].filter((id) => !detected.has(id));
    if (clean === null || clean.length > 0)
      await trx
        .updateTable('drift_findings')
        .set({ acknowledgement_lapsed_at: now })
        .where('company_id', '=', companyId)
        .where('kind', '=', kind)
        .where('resolution', '=', 'resolved')
        .where('acknowledgement_lapsed_at', 'is', null)
        .$if(clean !== null, (q) => q.where('subject_id', 'in', clean as string[]))
        .$if(clean === null && detected.size > 0, (q) =>
          q.where('subject_id', 'not in', [...detected.keys()]),
        )
        .execute();
    for (const d of pending.values()) {
      const acknowledged = await trx
        .selectFrom('drift_findings')
        .select('id')
        .where('company_id', '=', companyId)
        .where('kind', '=', kind)
        .where('subject_id', '=', d.subjectId)
        .where('fingerprint', '=', d.fingerprint)
        .where('resolution', '=', 'resolved')
        .where('acknowledgement_lapsed_at', 'is', null)
        .executeTakeFirst();
      if (acknowledged) continue;
      const row = await trx
        .insertInto('drift_findings')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          kind,
          subject_type: SUBJECT[kind],
          subject_id: d.subjectId,
          fingerprint: d.fingerprint,
          details: JSON.stringify(d.details),
          detected_by: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await audit(
        row.id,
        'drift.detected',
        { kind, subjectId: d.subjectId, reason: d.details.reason },
        'DriftDetected',
      );
      counts.newFindings += 1;
      if (d.iface) {
        // KNW-010 / LIF-010: what the knowledge store says about this contract may be outdated.
        if (ctx.actorType === 'service' && !can('service', 'knowledge.ingest')) continue;
        const marked = await this.ingest.markInterfaceStale(
          trx,
          ctx,
          { id: d.iface.id, companyId: d.iface.companyId },
          { type: 'interface_version', id: d.iface.versionId },
          { findingId: row.id, reason: d.details.reason },
        );
        counts.knowledgeMarkedStale += marked.length;
        // Restricted items are invisible to the service principal and to people other than
        // owners/admins, so they were not marked: report how many stay current (0 for owners
        // and admins, who see and mark them).
        const r = await sql<{
          n: number | null;
        }>`SELECT auth.restricted_api_spec_knowledge(${d.iface.id}::uuid) AS n`.execute(trx);
        counts.restrictedKnowledgeNotMarked += r.rows[0]?.n ?? 0;
      }
    }
  }

  // ------------------------------------------------------------------ findings API
  async findings(
    scope: TenantScope,
    companyId: string,
    q: z.infer<typeof DriftFindingQuery>,
  ): Promise<z.infer<typeof DriftFindingList>> {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('drift_findings')
        .selectAll()
        .where('company_id', '=', companyId)
        .$if(q.status === 'open', (b) => b.where('resolved_at', 'is', null))
        .$if(q.status === 'resolved', (b) => b.where('resolved_at', 'is not', null))
        .$if(q.kind !== undefined, (b) => b.where('kind', '=', q.kind as DriftKind))
        .orderBy('detected_at', 'desc')
        .orderBy('id')
        .limit(q.limit + 1)
        .execute();
      return {
        items: rows.slice(0, q.limit).map(toDriftFinding),
        truncated: rows.length > q.limit,
      };
    });
  }

  /** A person resolves a finding with a reason (If-Match); terminal. Catalog data is untouched. */
  async resolve(
    ctx: ActorCtx,
    id: string,
    expected: number,
    reason: string,
  ): Promise<z.infer<typeof DriftFinding>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await trx
        .selectFrom('drift_findings')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (cur.resolved_at)
        throw new DomainError('conflict', 'This drift finding is already resolved.');
      const row = await trx
        .updateTable('drift_findings')
        .set({
          resolved_at: new Date(),
          resolved_by: ctx.scope.userId,
          resolution: 'resolved',
          resolution_reason: reason,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'drift.resolved',
        resourceType: 'drift_finding',
        resourceId: id,
        metadata: { kind: row.kind, subjectId: row.subject_id, reason },
        event: {
          type: 'DriftResolved',
          version: 1,
          payload: { findingId: id, companyId: row.company_id, kind: row.kind },
        },
      });
      return toDriftFinding(row);
    });
  }

  // ------------------------------------------------------------------ schedules and runs
  private async company(trx: Trx, companyId: string) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
  }

  private async scheduleView(
    trx: Trx,
    companyId: string,
  ): Promise<z.infer<typeof ReconciliationSchedule>> {
    const s = await trx
      .selectFrom('reconciliation_schedules')
      .selectAll()
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!s)
      return {
        companyId,
        configured: false,
        intervalMinutes: 60,
        enabled: false,
        nextRunAt: null,
        lastRunAt: null,
        version: 0,
      };
    return {
      companyId,
      configured: true,
      intervalMinutes: s.interval_minutes,
      enabled: s.enabled,
      nextRunAt: s.enabled ? iso(s.next_run_at) : null,
      lastRunAt: s.last_run_at ? iso(s.last_run_at) : null,
      version: s.version,
    };
  }

  async schedule(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      return this.scheduleView(trx, companyId);
    });
  }

  /** Creates (If-Match "0") or changes (If-Match current version) the company's schedule. */
  async putSchedule(
    ctx: ActorCtx,
    companyId: string,
    expected: number,
    input: z.infer<typeof ReconciliationScheduleUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.company(trx, companyId);
      // Serialize the first write as well as changes to an existing schedule.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`reconciliation-schedule:${companyId}`},0))`.execute(
        trx,
      );
      const cur = await trx
        .selectFrom('reconciliation_schedules')
        .selectAll()
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if ((cur?.version ?? 0) !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (!cur)
        await trx
          .insertInto('reconciliation_schedules')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            interval_minutes: input.intervalMinutes,
            enabled: input.enabled,
            // The first run is due right away; later runs follow the interval.
            next_run_at: new Date(),
            created_by: ctx.scope.userId,
            updated_by: ctx.scope.userId,
          })
          .execute();
      else
        await trx
          .updateTable('reconciliation_schedules')
          .set({
            interval_minutes: input.intervalMinutes,
            enabled: input.enabled,
            updated_by: ctx.scope.userId,
            // Re-enabling starts a run soon; otherwise the next run keeps its time, but never
            // later than one (new) interval from now.
            next_run_at:
              input.enabled && !cur.enabled
                ? new Date()
                : new Date(
                    Math.min(
                      cur.next_run_at.getTime(),
                      Date.now() + input.intervalMinutes * 60_000,
                    ),
                  ),
          })
          .where('id', '=', cur.id)
          .execute();
      const view = await this.scheduleView(trx, companyId);
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'reconciliation_schedule.updated',
        resourceType: 'company',
        resourceId: companyId,
        metadata: { from: cur?.version ?? 0, to: view.version, ...input },
        event: {
          type: 'ReconciliationScheduleUpdated',
          version: 1,
          payload: { companyId, ...input },
        },
      });
      return view;
    });
  }

  async runs(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const rows = await trx
        .selectFrom('reconciliation_runs')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('finished_at', 'desc')
        .orderBy('id')
        .limit(50)
        .execute();
      return { items: rows.map(toRun) };
    });
  }
}
