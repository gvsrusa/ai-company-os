import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  ChangeProposal,
  ChangeProposalCreate,
  ChangeProposalDecision,
  ChangeSimulation,
  ChangeSimulationRequest,
  EnvironmentConsumers,
  VersionComparison,
} from '@aicos/contracts';
import {
  affectedOperations,
  contractDigest,
  diffForProtocol,
  PROTOCOL_LABEL,
  validateContract,
  type DiffResult,
} from '@aicos/application-catalog';
import { DomainError } from '@aicos/domain';
import {
  withTenantTx,
  type ChangeProposalsTable,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { AssetGraphService } from '../knowledge/asset-graph.service.js';
import { PROVIDER_OPEN_STATES } from './capability.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

const ENV_ORDER = ['development', 'staging', 'production'];
/** Direct consumers grouped by the environment of their dependency (LIF-011). */
export function consumersByEnvironment(
  consumers: { edgeId: string; consumerApplicationId: string; environment: string }[],
): In<typeof EnvironmentConsumers>[] {
  const out = new Map<string, In<typeof EnvironmentConsumers>>();
  for (const c of consumers) {
    // dependency_edges.environment is CHECK-constrained to these three values.
    const e = out.get(c.environment) ?? {
      environment: c.environment as In<typeof EnvironmentConsumers>['environment'],
      consumerApplicationIds: [],
      edgeIds: [],
    };
    if (!e.consumerApplicationIds.includes(c.consumerApplicationId))
      e.consumerApplicationIds.push(c.consumerApplicationId);
    e.edgeIds.push(c.edgeId);
    out.set(c.environment, e);
  }
  return [...out.values()].sort(
    (a, b) => ENV_ORDER.indexOf(a.environment) - ENV_ORDER.indexOf(b.environment),
  );
}

/**
 * Known consumers of an interface: active dependency edges on ANY of its versions (consumers may
 * migrate at different paces), excluding unconfirmed inferred candidates. Shared by change
 * proposals, simulations and pull request impact checks so they agree on who is a consumer.
 */
export function knownConsumerEdges(trx: Trx, interfaceId: string) {
  return trx
    .selectFrom('dependency_edges as e')
    .innerJoin('interface_versions as v', 'v.id', 'e.interface_version_id')
    .innerJoin('applications as a', 'a.id', 'e.consumer_application_id')
    .select([
      'e.id',
      'e.consumer_application_id',
      'e.interface_version_id',
      'a.name',
      'a.owning_project_id',
      'v.semantic_version',
      'e.environment',
      'e.provenance',
    ])
    .where('v.interface_id', '=', interfaceId)
    .where('e.retired_at', 'is', null)
    .where('e.provenance', '!=', 'inferred_candidate')
    .orderBy('e.environment')
    .orderBy('a.name')
    .orderBy('e.id')
    .execute();
}

type Edge = Awaited<ReturnType<typeof knownConsumerEdges>>[number];
type Compat = In<typeof VersionComparison>['compatibility'];
type Env = In<typeof EnvironmentConsumers>['environment'];

/** Worst first: a definite break outranks "could not decide". */
export const COMPAT_RANK: Record<Compat, number> = {
  compatible: 0,
  potentially_breaking: 1,
  unknown: 2,
  breaking: 3,
};
export const worstCompatibility = (list: Compat[]): Compat =>
  list.reduce<Compat>((w, c) => (COMPAT_RANK[c] > COMPAT_RANK[w] ? c : w), 'compatible');

/**
 * Bounds on comparison work (ADR-0066). The latest version is always compared (it is the
 * change's own baseline); each other pinned version costs one comparison and its contract size
 * plus the candidate's. Per interface at most MAX_PINNED_COMPARISONS pinned versions are
 * compared; a budget may be shared across the interfaces of one pull request check. Versions
 * beyond either bound are reported `unknown` (comparison_limit), never `compatible`.
 */
export const MAX_PINNED_COMPARISONS = 4;
export const MAX_VERSION_FINDINGS = 20;
export interface ComparisonBudget {
  comparisons: number;
  bytes: number;
}
export const comparisonBudget = (): ComparisonBudget => ({
  comparisons: 40,
  bytes: 24 * 1024 * 1024,
});

const PIN_ENV_RANK: Record<string, number> = { production: 0, staging: 1, development: 2 };

/** A version that matters for a candidate: the latest, or one an active consumer pins. */
export interface VersionThatMatters {
  id: string;
  semanticVersion: string;
  digest: string;
  bytes: number;
  latest: boolean;
  consumers: In<typeof VersionComparison>['consumers'];
}

/**
 * The latest version and every distinct version an active registered consumer pins, latest
 * first, then pins with production consumers, staging, development, newest first: the order in
 * which a bounded comparison spends its budget.
 */
export async function versionsThatMatter(
  trx: Trx,
  latestId: string | null,
  edges: Edge[],
): Promise<VersionThatMatters[]> {
  const ids = [
    ...new Set([...(latestId ? [latestId] : []), ...edges.map((e) => e.interface_version_id)]),
  ];
  if (ids.length === 0) return [];
  const rows = await trx
    .selectFrom('interface_versions')
    .select([
      'id',
      'semantic_version',
      'contract_digest',
      'published_at',
      sql<number>`octet_length(contract::text)`.as('bytes'),
    ])
    .where('id', 'in', ids)
    .execute();
  const out = rows.map((r) => {
    const pinned = edges.filter((e) => e.interface_version_id === r.id);
    return {
      v: {
        id: r.id,
        semanticVersion: r.semantic_version,
        digest: r.contract_digest,
        bytes: Number(r.bytes),
        latest: r.id === latestId,
        consumers: pinned.map((e) => ({
          consumerApplicationId: e.consumer_application_id,
          consumerName: e.name,
          environment: e.environment as Env,
        })),
      },
      rank: Math.min(3, ...pinned.map((e) => PIN_ENV_RANK[e.environment] ?? 3)),
      at: r.published_at.getTime(),
    };
  });
  out.sort(
    (a, b) =>
      Number(b.v.latest) - Number(a.v.latest) ||
      a.rank - b.rank ||
      b.at - a.at ||
      (a.v.id < b.v.id ? -1 : 1),
  );
  return out.map((o) => o.v);
}

/** Every version that matters, uncompared (the candidate itself could not be compared). */
export const uncomparedVersions = (
  versions: VersionThatMatters[],
): In<typeof VersionComparison>[] =>
  versions.map((v) => ({
    versionId: v.id,
    semanticVersion: v.semanticVersion,
    digest: v.digest,
    latest: v.latest,
    compatibility: 'unknown',
    reason: 'not_compared',
    findings: [],
    findingCount: 0,
    consumers: v.consumers,
  }));

const significant = (d: DiffResult) =>
  d.findings
    .filter((f) => f.severity !== 'info')
    .slice(0, MAX_VERSION_FINDINGS)
    .map((f) => ({ severity: f.severity, rule: f.rule, location: f.location, message: f.message }));

/** Never "safe": the catalog can only speak for consumers that were registered (SAD §13.3). */
export const COVERAGE_NOTE =
  'Only registered consumers are known. Applications that call this interface without a registered dependency are not covered by this assessment.';

/**
 * Change impact (LIF-006, NFR-012): compares a candidate contract with the latest published
 * version, resolves every known consumer of the interface, creates migration tasks in their
 * projects, and records a proposal that must be approved by someone other than the proposer
 * before a breaking or unknown change can be published.
 */
function requiredChecks(diff: DiffResult): string[] {
  const breakingish = diff.compatibility !== 'compatible';
  return [
    ...(breakingish
      ? ['Consumer contract tests for every known consumer pass against the candidate']
      : []),
    ...(diff.compatibility === 'unknown'
      ? ['Manual compatibility review of the changes the rules could not decide']
      : []),
    'Provider tests pass for the candidate',
  ];
}

@Injectable()
export class ImpactService {
  /** Candidate documents that passed `precheck` (identity; garbage-collected with the request). */
  private readonly prechecked = new WeakSet<object>();
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(AssetGraphService) private readonly assets: AssetGraphService,
  ) {}

  private async toProposal(
    trx: Trx,
    p: Selectable<ChangeProposalsTable>,
  ): Promise<In<typeof ChangeProposal>> {
    const base = await trx
      .selectFrom('interface_versions')
      .select('semantic_version')
      .where('id', '=', p.baseline_version_id)
      .executeTakeFirstOrThrow();
    return {
      id: p.id,
      interfaceId: p.interface_id,
      applicationId: p.application_id,
      baselineVersionId: p.baseline_version_id,
      baselineSemanticVersion: base.semantic_version,
      candidateSemanticVersion: p.candidate_semantic_version,
      candidateDigest: p.candidate_digest,
      compatibility: p.compatibility,
      findings: p.findings,
      rulesVersion: p.rules_version,
      knownConsumers: p.known_consumers,
      consumersByEnvironment: consumersByEnvironment(p.known_consumers),
      indirectConsumers: p.indirect_consumers,
      coverageNote: p.coverage_note,
      requiredChecks: p.required_checks,
      status: p.status,
      proposedBy: p.proposed_by,
      decidedBy: p.decided_by,
      decisionReason: p.decision_reason,
      publishedVersionId: p.published_version_id,
      version: p.version,
      createdAt: p.created_at.toISOString(),
    };
  }

  /**
   * Validates a candidate under the interface's protocol (ADR-0044) before any long transaction:
   * one short read of the (immutable) protocol, then the CPU-bound validation with no database
   * connection held. Callers run this before `propose`/`simulate` open their transaction.
   */
  async precheck(scope: TenantScope, interfaceId: string, contract: unknown): Promise<void> {
    const row = await withTenantTx(this.db, scope, (trx) =>
      trx
        .selectFrom('interfaces')
        .select('protocol')
        .where('id', '=', interfaceId)
        .executeTakeFirst(),
    );
    if (!row) throw notFound();
    const check = await validateContract(row.protocol, contract);
    if (!check.ok)
      throw new DomainError(
        'validation_failed',
        `The candidate is not a valid, self-contained ${PROTOCOL_LABEL[row.protocol]}.`,
        { errors: check.errors.map((message) => ({ path: 'contract', message })) },
      );
    this.prechecked.add(contract as object);
  }

  /**
   * What a candidate changes versus the latest version, and who consumes the interface: shared
   * by proposals (which then record it) and simulations (which only return it). Reads only.
   */
  private async analyse(
    trx: Trx,
    interfaceId: string,
    contract: unknown,
    budget?: ComparisonBudget,
  ) {
    // Diffing an unvalidated (unbounded) document is never allowed, whoever the caller is.
    if (typeof contract !== 'object' || contract === null || !this.prechecked.has(contract))
      throw new Error('ImpactService: the candidate contract was not prechecked');
    const iface = await trx
      .selectFrom('interfaces')
      .selectAll()
      .where('id', '=', interfaceId)
      .executeTakeFirst();
    if (!iface) throw notFound();
    const baseline = await trx
      .selectFrom('interface_versions')
      .selectAll()
      .where('interface_id', '=', interfaceId)
      .orderBy('published_at', 'desc')
      .executeTakeFirst();
    if (!baseline)
      throw new DomainError('conflict', 'Publish a first version before proposing changes.');
    const diff = diffForProtocol(iface.protocol, baseline.contract, contract);
    const edges = await knownConsumerEdges(trx, interfaceId);
    // Transitive consumers through consumes + derives_from (KNW-007, LIF-011), listed with the
    // path that reaches them. The coverage note still applies: only recorded relations count.
    const indirect = await this.assets.indirectConsumers(
      trx,
      iface.company_id,
      interfaceId,
      new Set(edges.map((e) => e.consumer_application_id)),
    );
    const versions = budget
      ? await this.compareVersions(trx, iface.protocol, baseline.id, diff, contract, edges, budget)
      : [];
    return {
      iface,
      baseline,
      diff,
      edges,
      indirect,
      versions,
      requiredChecks: requiredChecks(diff),
    };
  }

  /**
   * The candidate versus the latest version (the diff already made) and versus each distinct
   * version an active registered consumer pins, within the budget (ADR-0066). Contracts are read
   * one at a time, only for the versions actually compared.
   */
  private async compareVersions(
    trx: Trx,
    protocol: Parameters<typeof diffForProtocol>[0],
    latestId: string,
    latestDiff: DiffResult,
    contract: unknown,
    edges: Edge[],
    budget: ComparisonBudget,
  ): Promise<In<typeof VersionComparison>[]> {
    const versions = await versionsThatMatter(trx, latestId, edges);
    const candidateBytes = Buffer.byteLength(JSON.stringify(contract), 'utf8');
    const out: In<typeof VersionComparison>[] = [];
    let pinned = 0;
    for (const v of versions) {
      const base = {
        versionId: v.id,
        semanticVersion: v.semanticVersion,
        digest: v.digest,
        latest: v.latest,
        consumers: v.consumers,
      };
      let diff: DiffResult | null = null;
      if (v.latest) diff = latestDiff;
      else {
        const cost = v.bytes + candidateBytes;
        if (pinned < MAX_PINNED_COMPARISONS && budget.comparisons > 0 && budget.bytes >= cost) {
          pinned += 1;
          budget.comparisons -= 1;
          budget.bytes -= cost;
          const row = await trx
            .selectFrom('interface_versions')
            .select('contract')
            .where('id', '=', v.id)
            .executeTakeFirstOrThrow();
          diff = diffForProtocol(protocol, row.contract, contract);
        }
      }
      out.push(
        diff
          ? {
              ...base,
              compatibility: diff.compatibility,
              reason: null,
              findings: significant(diff),
              findingCount: diff.findings.length,
            }
          : {
              ...base,
              compatibility: 'unknown',
              reason: 'comparison_limit',
              findings: [],
              findingCount: 0,
            },
      );
    }
    return out;
  }

  async propose(
    ctx: Ctx,
    interfaceId: string,
    input: In<typeof ChangeProposalCreate>,
    outer?: Trx,
  ) {
    // The controller prechecks before opening its idempotent transaction; direct callers here.
    if (!outer) await this.precheck(ctx.scope, interfaceId, input.contract);
    const run = async (trx: Trx) => {
      const { iface, baseline, diff, edges, indirect, requiredChecks } = await this.analyse(
        trx,
        interfaceId,
        input.contract,
      );
      const breakingish = diff.compatibility !== 'compatible';
      // Known up front so migration tasks can name the proposal they come from (WORK-002).
      const proposalId = randomUUID();
      const consumers = [];
      for (const e of edges) {
        let migrationTaskId: string | null = null;
        if (breakingish) {
          const t = await trx
            .insertInto('tasks')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: iface.company_id,
              project_id: e.owning_project_id,
              title: `Migrate ${e.name} for ${iface.name} ${input.semanticVersion}`,
              description: `A ${diff.compatibility.replace('_', ' ')} change to ${iface.name} is proposed (${baseline.semantic_version} → ${input.semanticVersion}). Findings:\n${diff.findings
                .filter((f) => f.severity !== 'info')
                .map((f) => `- ${f.location}: ${f.message}`)
                .join('\n')}`,
              acceptance_criteria: JSON.stringify([
                `${e.name} works against ${iface.name} ${input.semanticVersion}`,
                'Consumer contract tests pass against the candidate contract',
              ]),
              assignee_agent_id: null,
              source: 'change_proposal',
              source_ref: proposalId,
              created_by: ctx.scope.userId,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          migrationTaskId = t.id;
        }
        consumers.push({
          edgeId: e.id,
          consumerApplicationId: e.consumer_application_id,
          consumerName: e.name,
          owningProjectId: e.owning_project_id,
          semanticVersion: e.semantic_version,
          environment: e.environment,
          provenance: e.provenance,
          migrationTaskId,
        });
      }
      const artBytes = Buffer.from(JSON.stringify(input.contract), 'utf8');
      const art = await trx
        .insertInto('artifacts')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: iface.company_id,
          kind: 'file_content',
          content_type: 'text/plain; charset=utf-8',
          sha256: `sha256:${createHash('sha256').update(artBytes).digest('hex')}`,
          size_bytes: artBytes.byteLength,
          bytes: artBytes,
          run_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const p = await trx
        .insertInto('change_proposals')
        .values({
          id: proposalId,
          tenant_id: ctx.scope.tenantId,
          company_id: iface.company_id,
          interface_id: interfaceId,
          application_id: iface.application_id,
          baseline_version_id: baseline.id,
          candidate_semantic_version: input.semanticVersion,
          candidate_digest: contractDigest(input.contract),
          candidate_contract_artifact_id: art.id,
          compatibility: diff.compatibility,
          findings: JSON.stringify(diff.findings),
          rules_version: diff.rulesVersion,
          known_consumers: JSON.stringify(consumers),
          indirect_consumers: JSON.stringify(indirect),
          coverage_note: COVERAGE_NOTE,
          required_checks: JSON.stringify(requiredChecks),
          proposed_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'change_proposal.created',
        resourceType: 'change_proposal',
        resourceId: p.id,
        metadata: {
          interfaceId,
          compatibility: diff.compatibility,
          knownConsumers: consumers.length,
          indirectConsumers: indirect.length,
          migrationTasks: consumers.filter((c) => c.migrationTaskId).length,
        },
        event: {
          type: 'ChangeProposed',
          version: 1,
          payload: { proposalId: p.id, interfaceId, compatibility: diff.compatibility },
        },
      });
      return this.toProposal(trx, p);
    };
    return outer ? run(outer) : withTenantTx(this.db, ctx.scope, run);
  }

  /**
   * Change simulation (LIF-011): the full impact report of a candidate — diff, direct consumers
   * per environment, indirect consumers (ADR-0032 traversal), affected grants and affected open
   * capability requests — computed in a READ ONLY transaction, so nothing can be written: no
   * proposal, no migration task, no artifact, no audit or outbox event.
   */
  async simulate(
    scope: TenantScope,
    interfaceId: string,
    input: In<typeof ChangeSimulationRequest>,
    budget: ComparisonBudget = comparisonBudget(),
  ): Promise<In<typeof ChangeSimulation>> {
    await this.precheck(scope, interfaceId, input.contract);
    return withTenantTx(this.db, scope, async (trx) => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx);
      const { iface, baseline, diff, edges, indirect, versions, requiredChecks } =
        await this.analyse(trx, interfaceId, input.contract, budget);
      const grants = await trx
        .selectFrom('access_grants')
        .select([
          'id',
          'consumer_application_id',
          'environment',
          'status',
          'operations',
          'expires_at',
        ])
        .where('interface_id', '=', interfaceId)
        .where('status', 'in', ['requested', 'approved'])
        .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', new Date())]))
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      const affectedGrants = grants.flatMap((g) => {
        const ops = affectedOperations(diff.findings, g.operations);
        return ops.length
          ? [
              {
                grantId: g.id,
                consumerApplicationId: g.consumer_application_id,
                environment: g.environment as In<typeof EnvironmentConsumers>['environment'],
                status: g.status as 'requested' | 'approved',
                operations: g.operations,
                affectedOperations: ops,
                expiresAt: g.expires_at ? g.expires_at.toISOString() : null,
              },
            ]
          : [];
      });
      const requests = await trx
        .selectFrom('capability_requests as c')
        .leftJoin('interface_versions as v', 'v.id', 'c.delivered_version_id')
        .select([
          'c.id',
          'c.title',
          'c.state',
          'c.consumer_application_id',
          'c.provider_application_id',
          'v.interface_id',
        ])
        .where((eb) =>
          eb.or([
            eb.and([
              eb('c.provider_application_id', '=', iface.application_id),
              eb('c.state', 'in', PROVIDER_OPEN_STATES),
            ]),
            eb.and([
              eb('v.interface_id', '=', interfaceId),
              eb('c.state', '=', 'consumer_integration'),
            ]),
          ]),
        )
        .orderBy('c.created_at')
        .orderBy('c.id')
        .execute();
      return {
        interfaceId,
        applicationId: iface.application_id,
        protocol: iface.protocol,
        baselineVersionId: baseline.id,
        baselineSemanticVersion: baseline.semantic_version,
        candidateSemanticVersion: input.semanticVersion ?? null,
        candidateDigest: contractDigest(input.contract),
        compatibility: diff.compatibility,
        findings: diff.findings,
        rulesVersion: diff.rulesVersion,
        knownConsumers: edges.map((e) => ({
          edgeId: e.id,
          consumerApplicationId: e.consumer_application_id,
          consumerName: e.name,
          owningProjectId: e.owning_project_id,
          semanticVersion: e.semantic_version,
          environment: e.environment,
          provenance: e.provenance,
          migrationTaskId: null,
        })),
        consumersByEnvironment: consumersByEnvironment(
          edges.map((e) => ({
            edgeId: e.id,
            consumerApplicationId: e.consumer_application_id,
            environment: e.environment,
          })),
        ),
        indirectConsumers: indirect,
        affectedGrants,
        affectedCapabilityRequests: requests.map((r) => ({
          requestId: r.id,
          title: r.title,
          state: r.state,
          consumerApplicationId: r.consumer_application_id,
          reason:
            r.interface_id === interfaceId && r.state === 'consumer_integration'
              ? ('delivered_on_interface' as const)
              : ('open_request' as const),
        })),
        coverageNote: COVERAGE_NOTE,
        requiredChecks,
        requiresApprovedProposal:
          diff.compatibility === 'breaking' || diff.compatibility === 'unknown',
        versionComparisons: versions,
        worstAcrossVersions: worstCompatibility(versions.map((v) => v.compatibility)),
      };
    });
  }

  async decide(ctx: Ctx, id: string, expected: number, input: In<typeof ChangeProposalDecision>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const p = await trx
        .selectFrom('change_proposals')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!p) throw notFound();
      if (p.version !== expected)
        throw new DomainError('precondition_failed', 'The proposal changed since you loaded it.', {
          etag: `"${p.version}"`,
        });
      if (p.status !== 'pending_review')
        throw new DomainError('conflict', `The proposal is already ${p.status}.`);
      if (p.proposed_by === ctx.scope.userId)
        throw new DomainError('forbidden', 'The person who proposed a change cannot approve it.');
      const row = await trx
        .updateTable('change_proposals')
        .set({
          status: input.decision,
          decided_by: ctx.scope.userId,
          decided_at: new Date(),
          decision_reason: input.reason,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: `change_proposal.${input.decision}`,
        resourceType: 'change_proposal',
        resourceId: id,
        metadata: { reason: input.reason },
        event: {
          type: 'ChangeDecided',
          version: 1,
          payload: { proposalId: id, decision: input.decision },
        },
      });
      return this.toProposal(trx, row);
    });
  }

  async get(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const p = await trx
        .selectFrom('change_proposals')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!p) throw notFound();
      return this.toProposal(trx, p);
    });
  }

  async list(scope: TenantScope, interfaceId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('interfaces')
          .select('id')
          .where('id', '=', interfaceId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('change_proposals')
        .selectAll()
        .where('interface_id', '=', interfaceId)
        .orderBy('created_at', 'desc')
        .limit(100)
        .execute();
      return { items: await Promise.all(rows.map((r) => this.toProposal(trx, r))) };
    });
  }

  /**
   * Release gate used by version publication (SAD §13.3): a breaking/unknown change versus the
   * latest version needs an approved proposal for exactly this content. Returns the proposal id
   * to mark as published, or null when the change is compatible.
   */
  async gate(
    trx: Trx,
    interfaceId: string,
    contract: unknown,
    changeProposalId: string | undefined,
  ): Promise<string | null> {
    const latest = await trx
      .selectFrom('interface_versions as v')
      .innerJoin('interfaces as i', 'i.id', 'v.interface_id')
      .select(['v.contract', 'v.semantic_version', 'i.protocol'])
      .where('v.interface_id', '=', interfaceId)
      .orderBy('v.published_at', 'desc')
      .executeTakeFirst();
    if (!latest) return null;
    const diff = diffForProtocol(latest.protocol, latest.contract, contract);
    const digest = contractDigest(contract);
    if (diff.compatibility === 'compatible' || diff.compatibility === 'potentially_breaking') {
      if (!changeProposalId) return null;
      // A proposal named on an ungated change is recorded only when it is exactly this change.
      const own = await trx
        .selectFrom('change_proposals')
        .select('id')
        .where('id', '=', changeProposalId)
        .where('interface_id', '=', interfaceId)
        .where('candidate_digest', '=', digest)
        .executeTakeFirst();
      if (!own)
        throw new DomainError(
          'conflict',
          'The change proposal does not match this interface and contract.',
        );
      return own.id;
    }
    if (!changeProposalId) {
      throw new DomainError(
        'conflict',
        `This change is ${diff.compatibility} versus ${latest.semantic_version} (${diff.findings.filter((f) => f.severity === 'breaking' || f.severity === 'unknown').length} findings). Create a change proposal and get it approved before publishing.`,
      );
    }
    const p = await trx
      .selectFrom('change_proposals')
      .select(['status', 'candidate_digest', 'interface_id'])
      .where('id', '=', changeProposalId)
      .executeTakeFirst();
    if (!p || p.interface_id !== interfaceId)
      throw new DomainError('not_found', 'The change proposal was not found for this interface.');
    if (p.candidate_digest !== digest)
      throw new DomainError(
        'conflict',
        'The contract differs from the one that was reviewed. Propose the change again.',
      );
    if (p.status !== 'approved')
      throw new DomainError(
        'conflict',
        `The change proposal is ${p.status.replace('_', ' ')}, not approved.`,
      );
    return changeProposalId;
  }

  async markPublished(trx: Trx, proposalId: string, interfaceId: string, versionId: string) {
    await trx
      .updateTable('change_proposals')
      .set({ status: 'published', published_version_id: versionId })
      .where('id', '=', proposalId)
      .where('interface_id', '=', interfaceId)
      .where('status', '=', 'approved')
      .execute();
  }
}
