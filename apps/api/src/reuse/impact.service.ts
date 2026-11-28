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
import { ImpactVersionResult } from '@aicos/contracts';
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
function requiredChecks(compatibility: Compat): string[] {
  const breakingish = compatibility !== 'compatible';
  return [
    ...(breakingish
      ? ['Consumer contract tests for every known consumer pass against the candidate']
      : []),
    ...(compatibility === 'unknown'
      ? ['Manual compatibility review of the changes the rules could not decide']
      : []),
    'Provider tests pass for the candidate',
  ];
}

/** Outcomes that need an independently approved change proposal before publication. */
export const GATED: ReadonlySet<Compat> = new Set<Compat>(['breaking', 'unknown']);

/**
 * The evidence an approval approves (ADR-0070): the candidate, the rules, the baseline, every
 * version that matters with its digest, outcome and reason, and every consumer pin. Computed
 * the same way when a proposal is recorded and when a gated publication is revalidated.
 */
export function impactEvidenceDigest(e: {
  candidateDigest: string;
  rulesVersion: string;
  baselineId: string;
  baselineDigest: string;
  versions: In<typeof VersionComparison>[];
  pins: { edgeId: string; versionId: string; environment: string; consumerId: string }[];
}): string {
  const canon = {
    candidate: e.candidateDigest,
    rules: e.rulesVersion,
    baseline: [e.baselineId, e.baselineDigest],
    versions: e.versions
      .map((v) => [v.versionId, v.digest, v.latest, v.compatibility, v.reason] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    pins: e.pins
      .map((p) => [p.edgeId, p.versionId, p.environment, p.consumerId] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(canon)).digest('hex')}`;
}
/** Stored per-version results, parsed strictly (ADR-0070); null before migration 0056. */
function versionComparisons(raw: unknown[] | null): In<typeof VersionComparison>[] | null {
  if (!raw) return null;
  return raw.map((r) => {
    const v: Partial<In<typeof ImpactVersionResult>> = ImpactVersionResult.parse(r);
    delete v.interfaceId;
    return v as In<typeof VersionComparison>;
  });
}
const pinsOf = (edges: Edge[]) =>
  edges.map((e) => ({
    edgeId: e.id,
    versionId: e.interface_version_id,
    environment: e.environment,
    consumerId: e.consumer_application_id,
  }));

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
    const recorded = versionComparisons(p.version_results);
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
      versionComparisons: recorded,
      worstAcrossVersions: recorded
        ? worstCompatibility(recorded.map((v) => v.compatibility))
        : null,
      evidenceDigest: p.evidence_digest ?? null,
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
    budget: ComparisonBudget,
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
    // One bounded comparison (ADR-0066) shared by simulations, proposals and the gate (ADR-0070).
    const versions = await this.compareVersions(
      trx,
      iface.protocol,
      baseline.id,
      diff,
      contract,
      edges,
      budget,
    );
    const worst = worstCompatibility(versions.map((v) => v.compatibility));
    return {
      iface,
      baseline,
      diff,
      edges,
      indirect,
      versions,
      worst,
      requiredChecks: requiredChecks(worst),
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
      const { iface, baseline, diff, edges, indirect, versions, worst, requiredChecks } =
        await this.analyse(trx, interfaceId, input.contract, comparisonBudget());
      // Worst across every version that matters: an older pin can make it breaking (ADR-0070).
      const breakingish = worst !== 'compatible';
      // Known up front so migration tasks can name the proposal they come from (WORK-002).
      const proposalId = randomUUID();
      const consumers = [];
      for (const e of edges) {
        let migrationTaskId: string | null = null;
        if (breakingish) {
          // The findings for the version this consumer pins, else those versus the latest.
          const own = versions.find((v) => v.versionId === e.interface_version_id);
          const outcome = own && own.compatibility !== 'compatible' ? own : null;
          const lines = outcome
            ? outcome.findings.map((f) => `- ${f.location}: ${f.message}`)
            : diff.findings
                .filter((f) => f.severity !== 'info')
                .map((f) => `- ${f.location}: ${f.message}`);
          const t = await trx
            .insertInto('tasks')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: iface.company_id,
              project_id: e.owning_project_id,
              title: `Migrate ${e.name} for ${iface.name} ${input.semanticVersion}`,
              description: `A ${(outcome?.compatibility ?? worst).replace('_', ' ')} change to ${iface.name} is proposed (${baseline.semantic_version} → ${input.semanticVersion}; ${e.name} is on ${e.semantic_version}). ${outcome?.reason ? 'Not compared within the comparison limit.' : `Findings:\n${lines.join('\n')}`}`,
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
          version_results: JSON.stringify(versions.map((v) => ({ interfaceId, ...v }))),
          evidence_digest: impactEvidenceDigest({
            candidateDigest: contractDigest(input.contract),
            rulesVersion: diff.rulesVersion,
            baselineId: baseline.id,
            baselineDigest: baseline.contract_digest,
            versions,
            pins: pinsOf(edges),
          }),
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
          worstAcrossVersions: worst,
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
      const { iface, baseline, diff, edges, indirect, versions, worst, requiredChecks } =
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
        // The publication gate decides on the worst across versions (ADR-0070).
        requiresApprovedProposal: GATED.has(worst),
        versionComparisons: versions,
        worstAcrossVersions: worst,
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
   * Serialises publication of one interface with everything its gate reads (ADR-0070), for the
   * rest of the publishing transaction: other publications of the interface (advisory lock),
   * consumers pinning or re-pinning one of its versions (FOR UPDATE on the versions conflicts
   * with the FK check of a dependency edge insert), and retirement of a current pin (FOR SHARE
   * on the active edges). The gate's comparison and evidence check therefore hold at commit.
   */
  async lockForPublication(trx: Trx, interfaceId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`interface_publication:${interfaceId}`}, 0))`.execute(
      trx,
    );
    await trx
      .selectFrom('interface_versions')
      .select('id')
      .where('interface_id', '=', interfaceId)
      .forUpdate()
      .execute();
    await trx
      .selectFrom('dependency_edges as e')
      .innerJoin('interface_versions as v', 'v.id', 'e.interface_version_id')
      .select('e.id')
      .where('v.interface_id', '=', interfaceId)
      .where('e.retired_at', 'is', null)
      .forShare('e')
      .execute();
  }

  /**
   * Release gate used by version publication (SAD §13.3, ADR-0070). The candidate is compared
   * with the latest version and every version an active registered consumer pins, with the same
   * bounded comparison simulations and proposals make. A breaking or unknown outcome on ANY of
   * them (a comparison-limit unknown included) needs a proposal for exactly this content,
   * approved by someone other than its proposer, whose recorded evidence (baseline, versions,
   * outcomes, pins) still matches now. Call `lockForPublication` first in the same transaction.
   * Returns the proposal id to mark as published, or null when the change is not gated.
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
      .select(['v.id', 'v.contract', 'v.contract_digest', 'v.semantic_version', 'i.protocol'])
      .where('v.interface_id', '=', interfaceId)
      .orderBy('v.published_at', 'desc')
      .executeTakeFirst();
    if (!latest) return null;
    const diff = diffForProtocol(latest.protocol, latest.contract, contract);
    const digest = contractDigest(contract);
    const edges = await knownConsumerEdges(trx, interfaceId);
    const versions = await this.compareVersions(
      trx,
      latest.protocol,
      latest.id,
      diff,
      contract,
      edges,
      comparisonBudget(),
    );
    const worst = worstCompatibility(versions.map((v) => v.compatibility));
    if (!GATED.has(worst)) {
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
      // GATED: at least one version has the worst (breaking or unknown) outcome.
      const worstV = versions.find((v) => v.compatibility === worst) ?? versions[0];
      const why = !worstV
        ? worst
        : worstV.reason
          ? `${worstV.semanticVersion} could not be compared within the comparison limit`
          : `${worst} versus ${worstV.semanticVersion}${worstV.latest ? '' : ', which consumers still pin'} (${worstV.findings.filter((f) => f.severity === 'breaking' || f.severity === 'unknown').length} findings)`;
      throw new DomainError(
        'conflict',
        `This change is ${why}. Create a change proposal and get it approved before publishing.`,
      );
    }
    const p = await trx
      .selectFrom('change_proposals')
      .selectAll()
      .where('id', '=', changeProposalId)
      .forUpdate()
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
    // Defence in depth: the table CHECK already forbids self-approval.
    if (!p.decided_by || p.decided_by === p.proposed_by)
      throw new DomainError('conflict', 'The change proposal was not independently approved.');
    const recorded = versionComparisons(p.version_results);
    if (!recorded || !p.evidence_digest)
      throw new DomainError(
        'publication_evidence_stale',
        'The change proposal was approved before impact on pinned versions was recorded. Propose the change again for a fresh review.',
        { staleReasons: ['versions_not_checked'] },
      );
    const now = impactEvidenceDigest({
      candidateDigest: digest,
      rulesVersion: diff.rulesVersion,
      baselineId: latest.id,
      baselineDigest: latest.contract_digest,
      versions,
      pins: pinsOf(edges),
    });
    if (now !== p.evidence_digest) {
      const set = (xs: string[]) => [...new Set(xs)].sort().join('|');
      const reasons: string[] = [];
      if (p.baseline_version_id !== latest.id) reasons.push('baseline_changed');
      if (
        set(recorded.map((v) => `${v.versionId}:${v.digest}`)) !==
        set(versions.map((v) => `${v.versionId}:${v.digest}`))
      )
        reasons.push('versions_changed');
      if (
        set(p.known_consumers.map((c) => `${c.edgeId}:${c.semanticVersion}:${c.environment}`)) !==
        set(edges.map((e) => `${e.id}:${e.semantic_version}:${e.environment}`))
      )
        reasons.push('consumers_changed');
      if (p.rules_version !== diff.rulesVersion) reasons.push('rules_changed');
      if (reasons.length === 0) reasons.push('outcomes_changed');
      throw new DomainError(
        'publication_evidence_stale',
        `The approved change proposal no longer describes this publication (${reasons.map((r) => r.replace('_', ' ')).join(', ')}). Propose the change again for a fresh review.`,
        { staleReasons: reasons },
      );
    }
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
