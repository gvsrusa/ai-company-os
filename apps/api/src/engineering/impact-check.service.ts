import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  ImpactCheckStaleReason,
  PullRequestImpactCheck,
  PullRequestImpactCheckLatest,
  PullRequestImpactInterface,
} from '@aicos/contracts';
import { contractDigest } from '@aicos/application-catalog';
import { DomainError } from '@aicos/domain';
import { ProviderError } from '@aicos/integrations';
import {
  withTenantTx,
  type DB as Schema,
  type PullRequestImpactChecksTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { COVERAGE_NOTE, ImpactService, knownConsumerEdges } from '../reuse/impact.service.js';
import { EngineeringService, providerError, type Ctx } from './engineering.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type Result = In<typeof PullRequestImpactInterface>;
type Compat = Result['compatibility'];
type Env = 'development' | 'staging' | 'production';

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
/** Interfaces one check reads; an application with more is refused rather than half-checked. */
const MAX_INTERFACES = 25;
const MAX_FINDINGS = 50;
const ENV_ORDER: Env[] = ['development', 'staging', 'production'];
/** Worst first: a definite break outranks "could not decide". */
const RANK: Record<Compat, number> = {
  compatible: 0,
  potentially_breaking: 1,
  unknown: 2,
  breaking: 3,
};

export const IMPACT_CHECK_COVERAGE = `${COVERAGE_NOTE} Interfaces are checked when their registered source file is in this pull request's repository; a spec that is missing, unreadable or invalid at the head is reported as unknown, never as compatible.`;

/**
 * Pull request impact checks (ADR-0060): for every registered interface of the pull request's
 * application whose contract source lives in the pull request's repository, reads the spec at
 * the pull request head, compares it with the latest published version (ImpactService.simulate,
 * read-only) and records the outcome with the registered consumers it reaches. A recorded check
 * is never updated; reading it says whether it is stale (head or baseline changed since).
 */
@Injectable()
export class ImpactCheckService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(EngineeringService) private readonly eng: EngineeringService,
    @Inject(ImpactService) private readonly impact: ImpactService,
  ) {}

  /** Interfaces of the application with a source in this repository (registration order). */
  private eligible(trx: Trx, applicationId: string, repositoryId: string) {
    return trx
      .selectFrom('interfaces')
      .select(['id', 'name', 'source_path'])
      .where('application_id', '=', applicationId)
      .where('source_repository_id', '=', repositoryId)
      .where('source_path', 'is not', null)
      .orderBy('created_at')
      .orderBy('id')
      .limit(MAX_INTERFACES + 1)
      .execute();
  }

  private async latestVersions(trx: Trx, interfaceIds: string[]) {
    if (interfaceIds.length === 0) return new Map<string, string>();
    const rows = await trx
      .selectFrom('interface_versions')
      .select(['id', 'interface_id'])
      .distinctOn('interface_id')
      .where('interface_id', 'in', interfaceIds)
      .orderBy('interface_id')
      .orderBy('published_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    return new Map(rows.map((r) => [r.interface_id, r.id]));
  }

  private async consumers(trx: Trx, interfaceId: string): Promise<Result['consumers']> {
    const edges = await knownConsumerEdges(trx, interfaceId);
    return edges.map((e) => ({
      consumerApplicationId: e.consumer_application_id,
      consumerName: e.name,
      environment: e.environment as Env,
      semanticVersion: e.semantic_version,
    }));
  }

  async run(ctx: Ctx, pullRequestId: string, expectedHeadSha: string) {
    // 1. The pull request, its repository's adapter, and the interfaces to check.
    const plan = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const pr = await trx
        .selectFrom('pull_requests')
        .selectAll()
        .where('id', '=', pullRequestId)
        .executeTakeFirst();
      if (!pr) throw notFound();
      if (pr.head_sha !== expectedHeadSha)
        throw new DomainError(
          'precondition_failed',
          'The pull request head changed since you loaded it. Reload and run the check again.',
          { headSha: pr.head_sha },
        );
      const repo = await trx
        .selectFrom('repositories')
        .selectAll()
        .where('id', '=', pr.repository_id)
        .executeTakeFirstOrThrow();
      const ifaces = await this.eligible(trx, repo.application_id, repo.id);
      if (ifaces.length > MAX_INTERFACES)
        throw new DomainError(
          'conflict',
          `The application has more than ${MAX_INTERFACES} interfaces with a source in this repository; an impact check reads at most ${MAX_INTERFACES}.`,
        );
      const client = ifaces.length
        ? await this.eng.repositoryClient(trx, ctx.scope.tenantId, repo)
        : null;
      return { pr, repo, ifaces, client };
    });

    // 2. Read each spec at the head and compare it (no transaction held while GitHub answers).
    const results: Result[] = [];
    const client = plan.client;
    for (const i of plan.ifaces) {
      // Resolved in step 1 whenever there is an interface to read.
      if (!client) throw new Error('ImpactCheckService: no repository client');
      const { service, secret } = client;
      const path = i.source_path as string;
      const base: Omit<Result, 'compatibility' | 'reason'> = {
        interfaceId: i.id,
        interfaceName: i.name,
        sourcePath: path,
        baselineVersionId: null,
        baselineSemanticVersion: null,
        baselineDigest: null,
        candidateDigest: null,
        blobSha: null,
        findings: [],
        findingCount: 0,
        consumers: [],
        indirectConsumerCount: 0,
      };
      const unknown = (reason: NonNullable<Result['reason']>, extra: Partial<Result> = {}) =>
        results.push({ ...base, ...extra, compatibility: 'unknown', reason });
      let content: Uint8Array;
      try {
        const file = await service.getFile(
          plan.repo.owner_name,
          plan.repo.repo_name,
          path,
          plan.pr.head_sha,
        );
        content = file.content;
        base.blobSha = file.blobSha;
      } catch (e) {
        if (e instanceof ProviderError && e.status === 404) {
          unknown('missing');
          continue;
        }
        if (e instanceof ProviderError && e.status === 413) {
          unknown('too_large');
          continue;
        }
        // An outage is not an outcome: nothing is recorded, the caller retries.
        if (e instanceof ProviderError && e.transient) providerError(e, secret ?? '');
        if (e instanceof ProviderError) {
          unknown('unreadable');
          continue;
        }
        throw e;
      }
      let contract: unknown;
      try {
        contract = JSON.parse(Buffer.from(content).toString('utf8'));
      } catch {
        unknown('unparseable');
        continue;
      }
      if (typeof contract !== 'object' || contract === null || Array.isArray(contract)) {
        unknown('invalid');
        continue;
      }
      base.candidateDigest = contractDigest(contract);
      try {
        const sim = await this.impact.simulate(ctx.scope, i.id, {
          contract: contract as Record<string, unknown>,
        });
        const significant = sim.findings.filter((f) => f.severity !== 'info');
        results.push({
          ...base,
          baselineVersionId: sim.baselineVersionId,
          baselineSemanticVersion: sim.baselineSemanticVersion,
          compatibility: sim.compatibility,
          reason: null,
          findings: significant.slice(0, MAX_FINDINGS),
          findingCount: sim.findings.length,
          indirectConsumerCount: sim.indirectConsumers.length,
        });
      } catch (e) {
        if (e instanceof DomainError && e.code === 'validation_failed') unknown('invalid');
        else if (e instanceof DomainError && e.code === 'conflict') unknown('no_baseline');
        else throw e;
      }
    }

    // 3. Record the check (baseline digests and consumers read in the same transaction).
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const versionIds = results.flatMap((r) => (r.baselineVersionId ? [r.baselineVersionId] : []));
      const digests = versionIds.length
        ? await trx
            .selectFrom('interface_versions')
            .select(['id', 'contract_digest'])
            .where('id', 'in', versionIds)
            .execute()
        : [];
      const digestOf = new Map(digests.map((d) => [d.id, d.contract_digest]));
      const environments = new Set<Env>();
      for (const r of results) {
        if (r.baselineVersionId) r.baselineDigest = digestOf.get(r.baselineVersionId) ?? null;
        r.consumers = await this.consumers(trx, r.interfaceId);
        if (r.compatibility !== 'compatible')
          for (const c of r.consumers) environments.add(c.environment);
      }
      const compatibility = results.length
        ? results.reduce<Compat>(
            (w, r) => (RANK[r.compatibility] > RANK[w] ? r.compatibility : w),
            'compatible',
          )
        : null;
      const status =
        results.length === 0
          ? 'no_interfaces'
          : results.some((r) => r.reason)
            ? 'partial'
            : 'complete';
      const row = await trx
        .insertInto('pull_request_impact_checks')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: plan.pr.company_id,
          pull_request_id: plan.pr.id,
          application_id: plan.repo.application_id,
          head_sha: plan.pr.head_sha,
          status,
          compatibility,
          results: JSON.stringify(results),
          environments: ENV_ORDER.filter((e) => environments.has(e)),
          coverage_note: IMPACT_CHECK_COVERAGE,
          requested_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        actorType: ctx.actorType ?? 'human',
        correlationId: ctx.correlationId,
        action: 'pull_request.impact_checked',
        resourceType: 'pull_request',
        resourceId: plan.pr.id,
        metadata: {
          checkId: row.id,
          headSha: row.head_sha,
          status,
          compatibility,
          interfaces: results.length,
        },
        event: {
          type: 'PullRequestImpactChecked',
          version: 1,
          payload: { pullRequestId: plan.pr.id, checkId: row.id, compatibility },
        },
      });
      return this.view(trx, row, plan.pr.head_sha);
    });
  }

  async latest(
    scope: TenantScope,
    pullRequestId: string,
  ): Promise<In<typeof PullRequestImpactCheckLatest>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const pr = await trx
        .selectFrom('pull_requests')
        .select(['id', 'head_sha'])
        .where('id', '=', pullRequestId)
        .executeTakeFirst();
      if (!pr) throw notFound();
      const row = await trx
        .selectFrom('pull_request_impact_checks')
        .selectAll()
        .where('pull_request_id', '=', pr.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .executeTakeFirst();
      return {
        pullRequestId: pr.id,
        headSha: pr.head_sha,
        check: row ? await this.view(trx, row, pr.head_sha) : null,
      };
    });
  }

  /** The stored check plus whether it still holds for the current head and catalog. */
  private async view(
    trx: Trx,
    row: Selectable<PullRequestImpactChecksTable>,
    currentHead: string,
  ): Promise<In<typeof PullRequestImpactCheck>> {
    const results = row.results as Result[];
    const reasons: In<typeof ImpactCheckStaleReason>[] = [];
    if (row.head_sha !== currentHead) reasons.push('head_changed');
    const latest = await this.latestVersions(
      trx,
      results.map((r) => r.interfaceId),
    );
    if (results.some((r) => (latest.get(r.interfaceId) ?? null) !== r.baselineVersionId))
      reasons.push('baseline_changed');
    const repo = await trx
      .selectFrom('pull_requests')
      .select('repository_id')
      .where('id', '=', row.pull_request_id)
      .executeTakeFirstOrThrow();
    const now = (await this.eligible(trx, row.application_id, repo.repository_id)).map((i) => i.id);
    const then = results.map((r) => r.interfaceId);
    if (now.length !== then.length || now.some((id) => !then.includes(id)))
      reasons.push('interfaces_changed');
    return {
      id: row.id,
      pullRequestId: row.pull_request_id,
      applicationId: row.application_id,
      headSha: row.head_sha,
      status: row.status,
      compatibility: row.compatibility,
      interfaces: results,
      environments: row.environments,
      coverageNote: row.coverage_note,
      requestedBy: row.requested_by,
      createdAt: row.created_at.toISOString(),
      stale: reasons.length > 0,
      staleReasons: reasons,
    };
  }
}
