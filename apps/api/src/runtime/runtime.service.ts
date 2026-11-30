import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { Logger } from 'pino';
import {
  ServiceError,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
  type Client,
} from '@temporalio/client';
import type {
  Agent,
  AgentCreate,
  AgentRun,
  AgentUpdate,
  CriterionAssessmentInput,
  ReviewedKnowledge,
  ExecutionPolicy,
  ExecutionPolicyUpdate,
  ModelEndpoint,
  ModelEndpointCreate,
  ModelEndpointUpdate,
  CitedEvidence,
  ReviewFeedback,
  RunIntent,
  RunIntentPut,
  RunIntentRenew,
  RunPreview,
  RunReadinessReason,
  RunReviewFeedback,
  RunBrief,
  Task,
  TaskCreate,
  TaskDetail,
  TaskOutcome,
  TaskTransition,
  TaskTransitionResult,
  TaskUpdate,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import { RUN_INTENT_MAX_DAYS, type RUN_CANCEL_DELIVERY } from '@aicos/contracts';
import {
  canTransition,
  DEFAULT_ALLOWED_MODEL_ROUTES,
  isLoopbackEndpointUrl,
  DEFAULT_MAX_COST_MICROS,
  DomainError,
  parseIntegrationToolId,
  POOL_OFFLINE_AFTER_SECONDS,
  poolJobRelease,
  poolWorkerHas,
  TERMINAL_TASK_STATES,
  taskQueueFor,
  type PrincipalRole,
  type Role,
  type TaskState,
  usdFromMicros,
} from '@aicos/domain';
import {
  onlinePoolVersions,
  poolVersionFields,
  poolVersionReason,
  type OnlineVersion,
} from './pool-worker-version.js';
import { assertTestedBaseline } from './tested-baseline.js';
import { codingRepositoryReason, needsWorkingCopy } from './coding-readiness.js';
import {
  assertPinned,
  fileStartPayload,
  fileStartProblem,
  pinFileStart,
  resolveSource,
  type ResolvedSource,
} from './file-start.js';
import {
  DESIGN_TOOLS,
  effectiveTools,
  IMPLEMENTED_TOOLS,
  orderRoutes,
  PULL_REQUEST_TOOLS,
  STATS_WINDOW,
  signEnvelope,
  WORKSPACE_TOOLS,
} from '@aicos/agent-runtime';
import {
  isCheckViolation,
  isForeignKeyViolation,
  isUniqueViolation,
  withTenantTx,
  type AgentRunsTable,
  type AgentsTable,
  type DB as Schema,
  type ModelEndpointsTable,
  type RunAuthzCtx,
  type RunBriefSnapshot,
  type TaskRunIntentsTable,
  type TasksTable,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, LOGGER, SECRET_STORE, TEMPORAL } from '../tokens.js';
import type { SecretStore } from '../secrets/secret-store.js';
import { SpendLedgerWorkers, type LedgerWorkerState } from './ledger-workers.js';
import { ledgerWorkerMessage, paidRoutes, spendLimitNow } from './spend-assessment.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import { recordReviewerChange } from '../notifications/review-handoff.js';
import type { CursorCodec } from '../common/cursor.js';
import { cycle } from '../common/members.js';
import { KnowledgeIngestService } from '../knowledge/knowledge-ingest.service.js';
import { assertReviewedKnowledge } from '../knowledge/review-knowledge.js';
import { assertDesignAcceptance } from '../design/impl-review.service.js';
import {
  firstOpenDependency,
  NON_BLOCKING_STATES,
  openDependencies,
} from '../common/dependencies.js';
import {
  assertEligibleReviewer,
  assertMayReview,
  taskReviewBasis,
} from '../common/review-authority.js';
import {
  assertCriterionAssessments,
  lockReviewedPullRequest,
  recordAcceptanceReceipt,
  taskAcceptance,
  type PullRequestSelection,
} from '../common/acceptance-receipts.js';
import { pinReworkContinuation } from '../engineering/test-profile.service.js';
import { briefChanges, toBrief } from './run-brief.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
  /** Audited actor type; a service principal (the dispatch reconciler) is `service`. */
  actorType?: 'human' | 'service';
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

/** ADR-0190: refusals of a renewal that concern its stored terms or source, not the task. */
const RENEWAL_TERM_CODES: ReadonlySet<string> = new Set([
  'test_repair_unavailable',
  'publish_gate_unavailable',
  'repository_change_unavailable',
  'file_start_unavailable',
  'precondition_failed',
]);
/** ADR-0190: the stored term a renewal refusal names (`errors[].path`); else the employee. */
const RENEWAL_TERM_PATHS: Readonly<Record<string, string>> = {
  test_repair_unavailable: 'testRepair',
  publish_gate_unavailable: 'publishOnlyIfGreen',
  repository_change_unavailable: 'repositoryChangeRequired',
  file_start_unavailable: 'startFrom',
  precondition_failed: 'startFrom',
};
/**
 * ADR-0190: a renewal copies every term, so a term, employee or source that no longer holds is
 * explained as needing a deliberate change; task-level refusals (closed, waits for nothing, an
 * invalid expiry) pass through unchanged.
 */
function renewalRefusal(e: unknown, sourceRunId: string | null): unknown {
  if (!(e instanceof DomainError)) return e;
  // The pinned attempt was not found (gone or no longer this task's): a source problem.
  const sourceGone = e.code === 'not_found' && sourceRunId !== null;
  const term =
    sourceGone || RENEWAL_TERM_CODES.has(e.code) || (e.code === 'conflict' && 'reason' in e.extra);
  if (!term || e.extra.reason === 'intent_exists') return e;
  const why = sourceGone
    ? 'The attempt this authorization starts from can no longer be found.'
    : e.detail;
  const code = sourceGone ? 'file_start_unavailable' : e.code;
  return new DomainError(
    code,
    `${why} Renewing keeps the AI employee, the files and every term of this authorization, so nothing was renewed. Use Change to choose what the run should do now.`,
    {
      ...e.extra,
      errors: [
        {
          path: RENEWAL_TERM_PATHS[code] ?? 'agentId',
          message: 'Renewing keeps this; change it instead.',
        },
      ],
    },
  );
}
export { NON_BLOCKING_STATES };

/**
 * Separation of duties (WORK-002): a person may not name themselves reviewer of work, since the
 * reviewer alone accepts it. Owners and admins may, as they hold that authority anyway.
 */
function assertNotSelfReviewer(ctx: Ctx, role: Role, reviewer: string | null | undefined) {
  if (
    reviewer &&
    reviewer.toLowerCase() === ctx.scope.userId.toLowerCase() &&
    role !== 'owner' &&
    role !== 'admin'
  )
    throw new DomainError(
      'forbidden',
      'You cannot name yourself reviewer; ask another member or an owner/admin to review.',
    );
}
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const digest = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

/** Conservative defaults until an owner saves a policy: read-only tools, local model only. */
export const DEFAULT_POLICY = {
  allowedTools: ['catalog_search', 'task_details'] as ('catalog_search' | 'task_details')[],
  allowedModelRoutes: [...DEFAULT_ALLOWED_MODEL_ROUTES],
  maxSteps: 8,
  maxToolCalls: 10,
  maxTotalTokens: 60_000,
  maxDurationSeconds: 600,
  maxCostMicros: DEFAULT_MAX_COST_MICROS,
  routing: 'ordered' as const,
  sandboxNetwork: 'none' as const,
};

const toAgent = (r: Selectable<AgentsTable>): In<typeof Agent> => ({
  id: r.id,
  companyId: r.company_id,
  departmentId: r.department_id,
  reportsToAgentId: r.reports_to_agent_id,
  slug: r.slug,
  name: r.name,
  roleTitle: r.role_title,
  instructions: r.instructions,
  instructionsDigest: r.instructions_digest,
  allowedTools: r.allowed_tools,
  modelRoute: r.model_routes[0] ?? '',
  modelRoutes: r.model_routes,
  workerPoolId: r.worker_pool_id,
  designRole: r.design_role,
  status: r.status,
  version: r.version,
  createdAt: iso(r.created_at),
});

export const toTask = (r: Selectable<TasksTable>): In<typeof Task> => ({
  id: r.id,
  projectId: r.project_id,
  companyId: r.company_id,
  title: r.title,
  description: r.description,
  acceptanceCriteria: r.acceptance_criteria,
  state: r.state,
  assigneeAgentId: r.assignee_agent_id,
  repositoryId: r.repository_id,
  designBriefId: r.design_brief_id,
  reviewerUserId: r.reviewer_user_id,
  source: r.source,
  sourceRef: r.source_ref,
  createdBy: r.created_by,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const stale = (what: string, version?: number) =>
  new DomainError(
    'precondition_failed',
    `The ${what} changed since you loaded it. Reload and retry.`,
    version === undefined ? {} : { etag: `"${version}"` },
  );

/** Outcome (WORK-002): the decision recorded by the last transition, plus how much evidence exists. */
function outcomeOf(
  state: TaskState,
  transitions: In<typeof TaskTransition>[],
  evidenceCount: number,
): In<typeof TaskOutcome> {
  const status =
    state === 'accepted' || state === 'failed' || state === 'cancelled'
      ? state
      : state === 'in_review'
        ? 'awaiting_review'
        : 'open';
  const decided =
    status === 'open' || status === 'awaiting_review'
      ? undefined
      : transitions.findLast((t) => t.toState === state);
  return {
    status,
    decidedBy: decided?.actorId ?? null,
    decidedByType: decided?.actorType ?? null,
    decidedAt: decided?.createdAt ?? null,
    reason: decided?.reason ?? null,
    evidenceCount,
  };
}

type RunRow = Selectable<AgentRunsTable> & {
  agent_name: string;
  task_title: string;
  cancel_delivery: (typeof RUN_CANCEL_DELIVERY)[number] | null;
};
const toRun = (r: RunRow): In<typeof AgentRun> => ({
  id: r.id,
  taskId: r.task_id,
  taskTitle: r.task_title,
  projectId: r.project_id,
  agentId: r.agent_id,
  agentName: r.agent_name,
  agentVersion: r.agent_version,
  instructionsDigest: r.instructions_digest,
  instructionsPinned: typeof r.instructions_snapshot === 'string',
  testRepair: r.test_repair === true,
  publishOnlyIfGreen: r.publish_only_if_green === true,
  repositoryChangeRequired: r.repository_change_required === true,
  baselineCheckId: r.baseline_check_id ?? null,
  baselineSha: r.baseline_sha ?? null,
  modelProvider: r.model_provider,
  modelId: r.model_id,
  adapterId: r.adapter_id,
  adapterVersion: r.adapter_version,
  modelRoutes: r.model_routes,
  routing: r.routing,
  authzCtx: {
    policyVersion: r.authz_ctx.policyVersion ?? null,
    // Runs queued before 0015 recorded no context: their tool grant is the run's own record.
    tools: r.authz_ctx.tools ?? r.effective_tools,
    connectionIds: r.authz_ctx.connectionIds ?? [],
    grantIds: r.authz_ctx.grantIds ?? [],
  },
  workerPoolId: r.worker_pool_id,
  state: r.state,
  outcome: r.outcome,
  effectiveTools: r.effective_tools,
  // Runs queued before cost budgets (0015) have no cost limit and recorded no cost.
  limits: { ...r.limits, maxCostMicros: r.limits.maxCostMicros ?? null },
  usage: { ...r.usage, costMicros: r.usage.costMicros ?? 0 },
  output: r.output,
  failureReason: r.failure_reason,
  initiatedBy: r.initiated_by,
  correlationId: r.correlation_id,
  cancelRequestedAt: isoOrNull(r.cancel_requested_at),
  cancelRequestedBy: r.cancel_requested_by,
  cancelDelivery: r.cancel_delivery,
  deadlineAt: isoOrNull(r.deadline_at),
  feedbackTransitionId: r.feedback_transition_id,
  createdAt: iso(r.created_at),
  startedAt: isoOrNull(r.started_at),
  endedAt: isoOrNull(r.ended_at),
});

/** Task states a consumed run intent may move to ready (then running) once dependencies clear. */
const INTENT_STARTABLE: readonly TaskState[] = ['proposed', 'blocked', 'failed', 'ready'];
type IntentRow = Selectable<TaskRunIntentsTable> & { agent_name: string };
const toIntent = (r: IntentRow, now = new Date()): In<typeof RunIntent> => ({
  id: r.id,
  taskId: r.task_id,
  agentId: r.agent_id,
  agentName: r.agent_name,
  taskVersion: r.task_version,
  expiresAt: iso(r.expires_at),
  status: r.state === 'active' && r.expires_at <= now ? 'expired' : r.state,
  createdBy: r.created_by,
  createdAt: iso(r.created_at),
  consumedAt: isoOrNull(r.consumed_at),
  runId: r.run_id,
  cancelledAt: isoOrNull(r.cancelled_at),
  cancelledBy: r.cancelled_by,
  failedAt: isoOrNull(r.failed_at),
  failureCode: r.failure_code,
  failureReason: r.failure_reason,
  testRepair: r.test_repair === true,
  publishOnlyIfGreen: r.publish_only_if_green === true,
  repositoryChangeRequired: r.repository_change_required === true,
  // ADR-0170: all four columns or none (database check).
  startFrom:
    typeof r.start_from_run_id === 'string' &&
    typeof r.start_from_terminal_seq === 'number' &&
    typeof r.start_from_manifest_digest === 'string' &&
    typeof r.start_from_base_sha === 'string'
      ? {
          runId: r.start_from_run_id,
          terminalSeq: r.start_from_terminal_seq,
          manifestDigest: r.start_from_manifest_digest,
          baseSha: r.start_from_base_sha,
        }
      : null,
});
/** ADR-0170: the intent's pinned attempt, or null for a clean start. */
const intentPin = (r: Selectable<TaskRunIntentsTable>) =>
  toIntent({ ...r, agent_name: '' }).startFrom;
type IntentOutcome = In<typeof TaskTransitionResult>['runIntents'][number];
/** A run a run intent started, dispatched after commit (RuntimeService.settleAuthorizedStarts). */
export interface AuthorizedStart {
  run: In<typeof AgentRun>;
  intentId: string;
  taskId: string;
  authorizedBy: string;
  cause: Record<string, string>;
  /** The outcome reported to the caller; settled in place after dispatch. */
  outcome: IntentOutcome;
}

/** How a dispatch ended (ADR-0065); `settled`: someone else settled it first. */
export type DispatchResult =
  | { state: 'started' }
  | { state: 'refused'; error: DomainError }
  | { state: 'pending' }
  | { state: 'settled' };

/**
 * Classifies a failed workflow start (ADR-0065). `refused`: Temporal answered and will not
 * accept it (invalid argument, not found, permission denied, failed precondition);
 * `unreachable`: no connection was ever established, so nothing was sent; anything else
 * (a timeout, a dropped or reset connection, an unknown error) may have been accepted.
 */
export function startFailure(e: unknown): 'refused' | 'unreachable' | 'ambiguous' {
  if (!(e instanceof ServiceError)) return 'ambiguous';
  const cause = e.cause as { code?: unknown; details?: unknown } | undefined;
  const code = typeof cause?.code === 'number' ? cause.code : null;
  if (
    code === 14 &&
    typeof cause?.details === 'string' &&
    /^No connection established/.test(cause.details)
  )
    return 'unreachable';
  return code !== null && [3, 5, 7, 9].includes(code) ? 'refused' : 'ambiguous';
}

/** Evidence summaries are snapshotted for the next run; an oversized one is not copied. */
function boundedSummary(summary: unknown): Record<string, unknown> {
  const obj =
    summary && typeof summary === 'object' && !Array.isArray(summary)
      ? (summary as Record<string, unknown>)
      : {};
  return Buffer.byteLength(JSON.stringify(obj)) <= 6000
    ? obj
    : { omitted: 'summary too long to cite' };
}

const toEndpoint = (r: Selectable<ModelEndpointsTable>): In<typeof ModelEndpoint> => ({
  id: r.id,
  companyId: r.company_id,
  alias: r.alias,
  routePrefix: `openai-compatible:${r.alias}:`,
  baseUrl: r.base_url,
  credentialRef: r.credential_ref,
  pricePer1kPromptMicros: r.price_per_1k_prompt_micros,
  pricePer1kCompletionMicros: r.price_per_1k_completion_micros,
  storeCompletions: r.store_completions,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const endpointRejected = (message: string) =>
  new DomainError('validation_failed', message, {
    errors: [{ path: 'baseUrl', message }],
  });

/**
 * The agent's pool must be an active pool of the agent's company (RUN-012). Refusals name the
 * `workerPoolId` field, so a form shows them there (a pool revoked while the form was open).
 */
async function assertUsablePool(
  trx: Trx,
  companyId: string,
  poolId: string | null | undefined,
  enabled: boolean,
) {
  if (!poolId) return;
  const refuse = (code: 'conflict' | 'not_found', detail: string, message: string) =>
    new DomainError(code, detail, { errors: [{ path: 'workerPoolId', message }] });
  // Pools disabled: nothing is bound or routed to a pool, and a run never silently
  // moves to the platform worker instead (the pool may exist to keep code off the platform).
  if (!enabled)
    throw refuse(
      'conflict',
      'Private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true); the agent cannot use its pool.',
      'Private worker pools are disabled on this deployment.',
    );
  const pool = await trx
    .selectFrom('worker_pools')
    .select(['status'])
    .where('id', '=', poolId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!pool)
    throw refuse(
      'not_found',
      'The worker pool was not found in this company.',
      'This pool was not found in this company.',
    );
  if (pool.status !== 'active')
    throw refuse(
      'conflict',
      'The worker pool is revoked and cannot run agents.',
      'This pool was revoked. Choose another pool or the platform worker.',
    );
}

/**
 * Not blocking (ADR-0083): a run is queued on the spend-ledger queue whatever the workers do;
 * without a polling capable worker it waits there.
 */
function ledgerWorkerReasons(state: LedgerWorkerState): In<typeof RunReadinessReason>[] {
  const message = ledgerWorkerMessage(state);
  if (!message) return [];
  return [
    {
      code: state === 'offline' ? 'ledger_worker_offline' : 'ledger_worker_unknown',
      blocking: false,
      message,
    },
  ];
}

@Injectable()
export class RuntimeService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(TEMPORAL) private readonly temporal: Client,
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly log: Logger,
    @Inject(KnowledgeIngestService) private readonly ingest: KnowledgeIngestService,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(SpendLedgerWorkers) private readonly ledgerWorkers: SpendLedgerWorkers,
  ) {}

  private poolsEnabled(): boolean {
    return this.env.POOLS_ENABLED;
  }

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

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    payload: Record<string, unknown>,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      ...(ctx.actorType ? { actorType: ctx.actorType } : {}),
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload },
    });
  }

  // ------------------------------------------------------------------ integration tools (ADR-0036)
  /**
   * Integration tools the company can grant right now: `http:<alias>` of each active REST
   * connection and `mcp:<alias>:<tool>` of each tool an active MCP connection reported on verify.
   */
  private async integrationTools(trx: Trx, companyId: string): Promise<string[]> {
    const rows = await trx
      .selectFrom('connections')
      .select(['provider', 'alias', 'discovered_tools'])
      .where('company_id', '=', companyId)
      .where('status', '=', 'active')
      .where('provider', 'in', ['http', 'mcp'])
      .execute();
    return rows.flatMap((c) =>
      c.provider === 'http'
        ? [`http:${c.alias}`]
        : c.discovered_tools.map((t) => `mcp:${c.alias}:${t.name}`),
    );
  }

  /** Integration tool ids in a grant must name an active connection's tool (discovered on verify). */
  private async assertIntegrationTools(trx: Trx, companyId: string, tools: readonly string[]) {
    const wanted = tools.filter((t) => parseIntegrationToolId(t));
    if (!wanted.length) return;
    const available = new Set(await this.integrationTools(trx, companyId));
    const missing = wanted.filter((t) => !available.has(t));
    if (missing.length)
      throw new DomainError(
        'validation_failed',
        'Integration tools must name an active connection of this company (MCP tools: discovered on verify).',
        {
          errors: missing.map((t) => ({ path: 'allowedTools', message: `${t} is not available` })),
        },
      );
  }

  // ------------------------------------------------------------------ agents
  async createAgent(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof AgentCreate>) {
    await this.company(trx, companyId);
    await assertUsablePool(trx, companyId, input.workerPoolId, this.poolsEnabled());
    await this.assertIntegrationTools(trx, companyId, input.allowedTools);
    let row: Selectable<AgentsTable>;
    try {
      row = await trx
        .insertInto('agents')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          department_id: null,
          slug: input.slug,
          name: input.name,
          role_title: input.roleTitle,
          instructions: input.instructions,
          instructions_digest: digest(input.instructions),
          allowed_tools: [...new Set(input.allowedTools)],
          model_routes: input.modelRoutes ?? [input.modelRoute ?? ''],
          worker_pool_id: input.workerPoolId ?? null,
          design_role: input.designRole,
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError('conflict', 'An agent with this slug already exists in the company.');
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'agent.created',
      'agent',
      row.id,
      {
        slug: row.slug,
        allowedTools: row.allowed_tools,
        modelRoutes: row.model_routes,
        workerPoolId: row.worker_pool_id,
        designRole: row.design_role,
      },
      'AgentCreated',
      { agentId: row.id, companyId },
    );
    return toAgent(row);
  }

  async listAgents(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      // ponytail: agents per company are few; unpaginated with a hard cap of 500.
      const rows = await trx
        .selectFrom('agents')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('name')
        .limit(500)
        .execute();
      return { items: rows.map(toAgent) };
    });
  }

  async getAgent(scope: TenantScope, id: string) {
    const r = await withTenantTx(this.db, scope, (trx) =>
      trx.selectFrom('agents').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!r) throw notFound();
    return toAgent(r);
  }

  /**
   * Changes the persistent configuration of an agent (ORG-002, RUN-001). The row version bumps
   * on every change; runs already recorded keep the version and digest they ran with.
   * Retirement is terminal.
   */
  async updateAgent(ctx: Ctx, id: string, expected: number, input: In<typeof AgentUpdate>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await trx
        .selectFrom('agents')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected) throw stale('agent', cur.version);
      if (cur.status === 'retired')
        throw new DomainError(
          'conflict',
          `Agent ${cur.name} is retired; a retired agent cannot be changed.`,
        );
      if (input.reportsToAgentId === id) throw cycle('agent reporting line');
      if (input.departmentId) {
        const d = await trx
          .selectFrom('departments')
          .select('id')
          .where('id', '=', input.departmentId)
          .where('company_id', '=', cur.company_id)
          .executeTakeFirst();
        if (!d) throw new DomainError('not_found', 'The department was not found in this company.');
      }
      if (input.reportsToAgentId) {
        const m = await trx
          .selectFrom('agents')
          .select('id')
          .where('id', '=', input.reportsToAgentId)
          .where('company_id', '=', cur.company_id)
          .executeTakeFirst();
        if (!m)
          throw new DomainError('not_found', 'The manager agent was not found in this company.');
      }
      // Checked when the pool changes: an unchanged pool is not re-asserted, so an agent whose
      // pool was revoked (or whose deployment turned pools off) can still be edited or paused.
      if (input.workerPoolId && input.workerPoolId !== cur.worker_pool_id)
        await assertUsablePool(trx, cur.company_id, input.workerPoolId, this.poolsEnabled());
      const changes: Partial<{
        worker_pool_id: string | null;
        name: string;
        role_title: string;
        instructions: string;
        instructions_digest: string;
        allowed_tools: string[];
        model_routes: string[];
        status: 'active' | 'paused' | 'retired';
        department_id: string | null;
        reports_to_agent_id: string | null;
        design_role: 'creative_director' | 'product_designer' | 'none';
      }> = {};
      if (input.name !== undefined) changes.name = input.name;
      if (input.roleTitle !== undefined) changes.role_title = input.roleTitle;
      if (input.instructions !== undefined) {
        changes.instructions = input.instructions;
        changes.instructions_digest = digest(input.instructions);
      }
      if (input.allowedTools !== undefined) {
        await this.assertIntegrationTools(trx, cur.company_id, input.allowedTools);
        changes.allowed_tools = [...new Set(input.allowedTools)];
      }
      if (input.modelRoutes !== undefined) changes.model_routes = input.modelRoutes;
      else if (input.modelRoute !== undefined) changes.model_routes = [input.modelRoute];
      if (input.status !== undefined) changes.status = input.status;
      if (input.departmentId !== undefined) changes.department_id = input.departmentId;
      if (input.reportsToAgentId !== undefined)
        changes.reports_to_agent_id = input.reportsToAgentId;
      if (input.workerPoolId !== undefined) changes.worker_pool_id = input.workerPoolId;
      if (input.designRole !== undefined) changes.design_role = input.designRole;
      let row: Selectable<AgentsTable> | undefined;
      try {
        row = await trx
          .updateTable('agents')
          .set(changes)
          .where('id', '=', id)
          .where('version', '=', expected)
          .returningAll()
          .executeTakeFirst();
      } catch (e) {
        if (isCheckViolation(e)) throw cycle('agent reporting line');
        if (isForeignKeyViolation(e)) throw notFound();
        throw e;
      }
      if (!row) throw stale('agent');
      // Instructions are logged by digest only.
      const logged = { ...input, instructions: undefined };
      await this.audit(
        trx,
        ctx,
        'agent.updated',
        'agent',
        id,
        {
          changed: Object.keys(changes),
          ...logged,
          instructionsDigest: row.instructions_digest,
          fromVersion: expected,
          toVersion: row.version,
        },
        'AgentUpdated',
        { agentId: id, companyId: row.company_id, version: row.version },
      );
      return toAgent(row);
    });
  }

  // ------------------------------------------------------------------ policy
  private async policyFor(trx: Trx, companyId: string): Promise<In<typeof ExecutionPolicy>> {
    const p = await trx
      .selectFrom('execution_policies')
      .selectAll()
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!p) return { companyId, isDefault: true, version: 0, ...DEFAULT_POLICY };
    return {
      companyId,
      isDefault: false,
      version: p.version,
      allowedTools: p.allowed_tools,
      allowedModelRoutes: p.allowed_model_routes,
      maxSteps: p.max_steps,
      maxToolCalls: p.max_tool_calls,
      maxTotalTokens: p.max_total_tokens,
      maxDurationSeconds: p.max_duration_seconds,
      maxCostMicros: Number(p.max_cost_micros),
      routing: p.routing,
      sandboxNetwork: p.sandbox_network,
    } as In<typeof ExecutionPolicy>;
  }

  async getPolicy(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      return this.policyFor(trx, companyId);
    });
  }

  /** Optimistic update; version 0 means "create from defaults" (If-Match "0"). */
  async putPolicy(
    ctx: Ctx,
    companyId: string,
    expected: number,
    input: In<typeof ExecutionPolicyUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.company(trx, companyId);
      await this.assertIntegrationTools(trx, companyId, input.allowedTools);
      const current = await this.policyFor(trx, companyId);
      if (current.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'The policy changed since you loaded it. Reload and retry.',
          { etag: `"${current.version}"` },
        );
      const values = {
        allowed_tools: [...new Set(input.allowedTools)],
        allowed_model_routes: [...new Set(input.allowedModelRoutes)],
        max_steps: input.maxSteps,
        max_tool_calls: input.maxToolCalls,
        max_total_tokens: input.maxTotalTokens,
        max_duration_seconds: input.maxDurationSeconds,
        max_cost_micros: input.maxCostMicros,
        routing: input.routing,
        updated_by: ctx.scope.userId,
        updated_at: new Date(),
      };
      if (current.isDefault) {
        const r = await trx
          .insertInto('execution_policies')
          .values({ tenant_id: ctx.scope.tenantId, company_id: companyId, ...values })
          .onConflict((oc) => oc.columns(['tenant_id', 'company_id']).doNothing())
          .returning('version')
          .executeTakeFirst();
        if (!r)
          throw new DomainError(
            'precondition_failed',
            'The policy changed since you loaded it. Reload and retry.',
          );
      } else {
        const r = await trx
          .updateTable('execution_policies')
          .set(values)
          .where('company_id', '=', companyId)
          .where('version', '=', expected)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) !== 1)
          throw new DomainError(
            'precondition_failed',
            'The policy changed since you loaded it. Reload and retry.',
          );
      }
      const saved = await this.policyFor(trx, companyId);
      await this.audit(
        trx,
        ctx,
        'execution_policy.updated',
        'company',
        companyId,
        { ...input, version: saved.version },
        'ExecutionPolicyUpdated',
        { companyId, version: saved.version },
      );
      return saved;
    });
  }

  // ------------------------------------------------------------------ tasks
  async createTask(
    trx: Trx,
    ctx: Ctx,
    role: Role,
    projectId: string,
    input: In<typeof TaskCreate>,
  ) {
    const project = await trx
      .selectFrom('projects')
      .select(['id', 'company_id'])
      .where('id', '=', projectId)
      .executeTakeFirst();
    if (!project) throw notFound();
    if (input.repositoryId) {
      // CAP-006/010: a team may only point its agents at repositories of applications it owns.
      const repo = await trx
        .selectFrom('repositories as r')
        .innerJoin('applications as a', 'a.id', 'r.application_id')
        .select('a.owning_project_id')
        .where('r.id', '=', input.repositoryId)
        .executeTakeFirst();
      if (!repo) throw notFound();
      if (repo.owning_project_id !== projectId)
        throw new DomainError(
          'forbidden',
          'This repository belongs to another team’s application. Raise a capability request instead.',
        );
    }
    // ADR-0094: only someone who can decide the review may be named.
    if (input.reviewerUserId)
      await assertEligibleReviewer(trx, input.reviewerUserId, 'reviewerUserId');
    assertNotSelfReviewer(ctx, role, input.reviewerUserId);
    const row = await trx
      .insertInto('tasks')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: project.company_id,
        project_id: projectId,
        title: input.title,
        description: input.description,
        acceptance_criteria: JSON.stringify(input.acceptanceCriteria),
        assignee_agent_id: null,
        repository_id: input.repositoryId,
        design_brief_id: input.designBriefId,
        reviewer_user_id: input.reviewerUserId,
        source: 'human',
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((e: unknown) => {
        if (isForeignKeyViolation(e))
          throw new DomainError(
            'not_found',
            'The repository or design brief was not found in this company.',
          );
        throw e;
      });
    await this.audit(
      trx,
      ctx,
      'task.created',
      'task',
      row.id,
      { projectId, title: row.title, source: row.source, reviewerUserId: row.reviewer_user_id },
      'TaskCreated',
      { taskId: row.id, projectId },
    );
    return toTask(row);
  }

  async listTasks(
    scope: TenantScope,
    projectId: string,
    cursors: CursorCodec,
    limit: number,
    cursor?: string,
  ) {
    const listScope = `tasks:${scope.tenantId}:${projectId}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('projects')
          .select('id')
          .where('id', '=', projectId)
          .executeTakeFirst())
      )
        throw notFound();
      let q = trx
        .selectFrom('tasks')
        .selectAll()
        .select(sql<string>`created_at::text`.as('cursor_ts'))
        .where('project_id', '=', projectId);
      if (after)
        q = q.where(sql<boolean>`(created_at, id) > (${after.ts}::timestamptz, ${after.id}::uuid)`);
      return q
        .orderBy('created_at')
        .orderBy('id')
        .limit(limit + 1)
        .execute();
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(toTask),
      nextCursor:
        rows.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  private runs(trx: Trx) {
    return trx
      .selectFrom('agent_runs as r')
      .innerJoin('agents as a', 'a.id', 'r.agent_id')
      .innerJoin('tasks as t', 't.id', 'r.task_id')
      .leftJoin('run_cancellations as rc', 'rc.run_id', 'r.id')
      .selectAll('r')
      .select(['a.name as agent_name', 't.title as task_title', 'rc.state as cancel_delivery']);
  }

  /** Evidence cited by each of `transitionIds` (ADR-0056), in citation order. */
  private async citations(trx: Trx, transitionIds: string[]) {
    const out = new Map<string, In<typeof CitedEvidence>[]>();
    if (transitionIds.length === 0) return out;
    const rows = await trx
      .selectFrom('task_transition_evidence')
      .selectAll()
      .where('transition_id', 'in', transitionIds)
      .orderBy('created_at')
      .orderBy('evidence_id')
      .execute();
    for (const e of rows)
      out.set(e.transition_id, [
        ...(out.get(e.transition_id) ?? []),
        {
          evidenceId: e.evidence_id,
          evidenceType: e.evidence_type,
          origin: e.origin,
          artifactUri: e.artifact_uri,
          summary: e.summary,
          contentSha256: e.content_sha256,
          observedAt: isoOrNull(e.observed_at),
        },
      ]);
    return out;
  }

  private intents(trx: Trx) {
    return trx
      .selectFrom('task_run_intents as i')
      .innerJoin('agents as a', 'a.id', 'i.agent_id')
      .selectAll('i')
      .select('a.name as agent_name');
  }

  async getTask(scope: TenantScope, id: string): Promise<In<typeof TaskDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const t = await trx.selectFrom('tasks').selectAll().where('id', '=', id).executeTakeFirst();
      if (!t) throw notFound();
      const transitions = await trx
        .selectFrom('task_transitions')
        .selectAll()
        .where('task_id', '=', id)
        .orderBy('created_at')
        .execute();
      const runs = await this.runs(trx)
        .where('r.task_id', '=', id)
        .orderBy('r.created_at', 'desc')
        .execute();
      const link = (col: 'task_id' | 'depends_on_task_id') => {
        const other = col === 'task_id' ? 'd.depends_on_task_id' : 'd.task_id';
        return trx
          .selectFrom('task_dependencies as d')
          .innerJoin('tasks as o', 'o.id', other)
          .select(['o.id as taskId', 'o.title', 'o.state', 'd.reason'])
          .where(`d.${col}`, '=', id)
          .orderBy('d.created_at')
          .execute();
      };
      const [dependsOn, blocks] = await Promise.all([link('task_id'), link('depends_on_task_id')]);
      const ev = await trx
        .selectFrom('evidence_records')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('subject_id', 'in', [id, ...runs.map((r) => r.id)])
        .executeTakeFirstOrThrow();
      const cited = await this.citations(
        trx,
        transitions.filter((x) => x.from_state === 'in_review').map((x) => x.id),
      );
      const history = transitions.map((x): In<typeof TaskTransition> => ({
        id: x.id,
        fromState: x.from_state,
        toState: x.to_state,
        actorType: x.actor_type,
        actorId: x.actor_id,
        reason: x.reason,
        runId: x.run_id,
        reviewedRunId: x.reviewed_run_id,
        citedEvidence: cited.get(x.id) ?? [],
        createdAt: iso(x.created_at),
      }));
      const intent = await this.intents(trx)
        .where('i.task_id', '=', id)
        .orderBy('i.created_at', 'desc')
        .orderBy('i.id', 'desc')
        .limit(1)
        .executeTakeFirst();
      // ADR-0061: the same effective-dependency and review rules the mutations enforce, so the
      // task page offers only what would be accepted (the mutations still re-check).
      const blocking = await openDependencies(trx, id).orderBy('dd.created_at').execute();
      return {
        task: toTask(t),
        runIntent: intent ? toIntent(intent) : null,
        transitions: history,
        runs: (runs as RunRow[]).map(toRun),
        dependsOn,
        blocks,
        blockingTaskIds: blocking.map((b) => b.id),
        reviewBasis: await taskReviewBasis(trx, id, scope.userId),
        outcome: outcomeOf(t.state, history, Number(ev.n)),
        acceptance: t.state === 'accepted' ? await taskAcceptance(trx, id) : null,
      };
    });
  }

  /**
   * First dependency of `taskId` that still blocks it, if any. Accepted work is done and cancelled
   * work is withdrawn, so neither blocks; a failed dependency still does (it may be retried). A
   * delivered capability request's provider task no longer holds the consumer tasks it links
   * (the shared effective-dependency rule, ADR-0061).
   */
  private openDependency(trx: Trx, taskId: string) {
    return firstOpenDependency(trx, taskId);
  }

  /** ORG-003: work waits for its dependencies. 409 names the task it is waiting for. */
  private async assertDependenciesAccepted(trx: Trx, taskId: string, to: TaskState) {
    const open = await this.openDependency(trx, taskId);
    if (open)
      throw new DomainError(
        'conflict',
        `This task cannot become ${to}: it depends on "${open.title}" (${open.id}), which is ${open.state} and not accepted yet.`,
        { blockingTaskId: open.id },
      );
  }

  /**
   * Moves a task the caller read (and, for a start, locked) to ready by a person's decision:
   * the same rule as the ready transition (a human move from its state, every effective
   * dependency cleared), held to the version read, with its history entry and the usual
   * `task.ready` audit and TaskTransitioned event. A ready task is returned unchanged.
   * `actorId` names the person whose decision it is when that is not the caller (a run intent's
   * author). Shared by the transition endpoint, run intents and plan launch.
   */
  async markReadyTx(
    trx: Trx,
    ctx: Ctx,
    task: Selectable<TasksTable>,
    reason: string,
    opts: { actorId?: string; meta?: Record<string, unknown> } = {},
  ): Promise<Selectable<TasksTable>> {
    if (task.state === 'ready') return task;
    if (!canTransition(task.state, 'ready', 'human'))
      throw new DomainError('conflict', `A person cannot move a task from ${task.state} to ready.`);
    await this.assertDependenciesAccepted(trx, task.id, 'ready');
    const row = await trx
      .updateTable('tasks')
      .set({ state: 'ready' })
      .where('id', '=', task.id)
      .where('version', '=', task.version)
      .returningAll()
      .executeTakeFirst();
    if (!row) throw stale('task');
    await trx
      .insertInto('task_transitions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: task.company_id,
        task_id: task.id,
        from_state: task.state,
        to_state: 'ready',
        actor_type: 'human',
        actor_id: opts.actorId ?? ctx.scope.userId,
        reason,
        run_id: null,
        correlation_id: ctx.correlationId,
      })
      .execute();
    await this.audit(
      trx,
      ctx,
      'task.ready',
      'task',
      task.id,
      { from: task.state, to: 'ready', reason, unblockedDependents: [], ...opts.meta },
      'TaskTransitioned',
      { taskId: task.id, from: task.state, to: 'ready' },
    );
    return row;
  }

  /**
   * Attaches (or replaces, or detaches) the repository and/or design brief of a task row the
   * caller locked: the same rules as the task edit (`assertAttachable`: before the first run,
   * of the task's own project), one new version, the usual `task.updated` audit and
   * TaskUpdated event. Unchanged values are a no-op. Shared by the task edit and plan launch.
   */
  async attachTaskContextTx(
    trx: Trx,
    ctx: Ctx,
    cur: Selectable<TasksTable>,
    input: { repositoryId?: string | null; designBriefId?: string | null },
    meta: Record<string, unknown> = {},
  ): Promise<Selectable<TasksTable>> {
    await this.assertAttachable(trx, cur, input);
    const changes: { repository_id?: string | null; design_brief_id?: string | null } = {};
    if (input.repositoryId !== undefined && input.repositoryId !== cur.repository_id)
      changes.repository_id = input.repositoryId;
    if (input.designBriefId !== undefined && input.designBriefId !== cur.design_brief_id)
      changes.design_brief_id = input.designBriefId;
    if (Object.keys(changes).length === 0) return cur;
    const row = await trx
      .updateTable('tasks')
      .set(changes)
      .where('id', '=', cur.id)
      .where('version', '=', cur.version)
      .returningAll()
      .executeTakeFirst();
    if (!row) throw stale('task');
    await this.audit(
      trx,
      ctx,
      'task.updated',
      'task',
      cur.id,
      {
        changed: [
          ...('repository_id' in changes ? ['repositoryId'] : []),
          ...('design_brief_id' in changes ? ['designBriefId'] : []),
        ],
        reviewerUserId: row.reviewer_user_id,
        repositoryId: row.repository_id,
        designBriefId: row.design_brief_id,
        fromVersion: cur.version,
        toVersion: row.version,
        ...meta,
      },
      'TaskUpdated',
      { taskId: cur.id, version: row.version },
    );
    return row;
  }

  /**
   * Edits task content, the reviewer and, before the first run, the repository and design brief
   * (WORK-002). Accepted or cancelled work is closed. The task row is locked so an attachment
   * and a run start (which locks it too) are serialized: a run never starts from a context that
   * changes under it.
   */
  async updateTask(
    ctx: Ctx,
    role: Role,
    id: string,
    expected: number,
    input: In<typeof TaskUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await trx
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected) throw stale('task', cur.version);
      if (TERMINAL_TASK_STATES.includes(cur.state))
        throw new DomainError('conflict', `The task is ${cur.state}; it can no longer be edited.`);
      await this.assertAttachable(trx, cur, input);
      // ADR-0094: a newly named reviewer must be able to decide the review. An unchanged one stays
      // named (and visible) even after losing eligibility, until a person changes it.
      if (input.reviewerUserId && input.reviewerUserId !== cur.reviewer_user_id)
        await assertEligibleReviewer(trx, input.reviewerUserId, 'reviewerUserId');
      if (input.reviewerUserId !== cur.reviewer_user_id)
        assertNotSelfReviewer(ctx, role, input.reviewerUserId);
      // Once named, a reviewer is replaced only by themselves or an owner/admin; otherwise anyone
      // could swap in themselves and accept (WORK-002 reviewer-only acceptance).
      if (
        input.reviewerUserId !== undefined &&
        cur.reviewer_user_id &&
        input.reviewerUserId !== cur.reviewer_user_id &&
        cur.reviewer_user_id !== ctx.scope.userId &&
        role !== 'owner' &&
        role !== 'admin'
      )
        throw new DomainError(
          'forbidden',
          'Only the current reviewer or an owner/admin can change the reviewer.',
        );
      const changes: Partial<{
        title: string;
        description: string;
        acceptance_criteria: string;
        reviewer_user_id: string | null;
        repository_id: string | null;
        design_brief_id: string | null;
      }> = {};
      if (input.repositoryId !== undefined && input.repositoryId !== cur.repository_id)
        changes.repository_id = input.repositoryId;
      if (input.designBriefId !== undefined && input.designBriefId !== cur.design_brief_id)
        changes.design_brief_id = input.designBriefId;
      if (input.title !== undefined) changes.title = input.title;
      if (input.description !== undefined) changes.description = input.description;
      if (input.acceptanceCriteria !== undefined)
        changes.acceptance_criteria = JSON.stringify(input.acceptanceCriteria);
      if (input.reviewerUserId !== undefined) changes.reviewer_user_id = input.reviewerUserId;
      // Only unchanged attachments were sent: nothing to write, no new version.
      if (Object.keys(changes).length === 0) return toTask(cur);
      const row = await trx
        .updateTable('tasks')
        .set(changes)
        .where('id', '=', id)
        .where('version', '=', expected)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw stale('task');
      await this.audit(
        trx,
        ctx,
        'task.updated',
        'task',
        id,
        {
          changed: Object.keys(changes),
          reviewerUserId: row.reviewer_user_id,
          repositoryId: row.repository_id,
          designBriefId: row.design_brief_id,
          fromVersion: expected,
          toVersion: row.version,
        },
        'TaskUpdated',
        { taskId: id, version: row.version },
      );
      await recordReviewerChange(trx, ctx, cur, row); // ADR-0109: only when the reviewer changed
      return toTask(row);
    });
  }

  /**
   * A repository or design brief may be attached, replaced or detached only before the task's
   * first run (its tools and authorization context were fixed from them), and only one of the
   * task's own project: a repository of an application the project owns (CAP-006/010), a brief
   * of the project. Anything else is 404, as if it did not exist. Unchanged values pass.
   */
  private async assertAttachable(
    trx: Trx,
    cur: Selectable<TasksTable>,
    input: In<typeof TaskUpdate>,
  ) {
    const repo = input.repositoryId !== undefined && input.repositoryId !== cur.repository_id;
    const brief = input.designBriefId !== undefined && input.designBriefId !== cur.design_brief_id;
    if (!repo && !brief) return;
    const ran = await trx
      .selectFrom('agent_runs')
      .select('id')
      .where('task_id', '=', cur.id)
      .limit(1)
      .executeTakeFirst();
    if (ran) {
      const message =
        'This task has already run, so its repository and design brief are fixed. Create a new task for different context.';
      throw new DomainError('conflict', message, {
        errors: [
          ...(repo ? [{ path: 'repositoryId', message }] : []),
          ...(brief ? [{ path: 'designBriefId', message }] : []),
        ],
      });
    }
    if (repo && input.repositoryId) {
      const found = await trx
        .selectFrom('repositories as r')
        .innerJoin('applications as a', 'a.id', 'r.application_id')
        .select('r.id')
        .where('r.id', '=', input.repositoryId)
        .where('a.owning_project_id', '=', cur.project_id)
        .executeTakeFirst();
      if (!found)
        throw new DomainError('not_found', 'The repository was not found in this task’s project.', {
          errors: [{ path: 'repositoryId', message: 'Not a repository of this project.' }],
        });
    }
    if (brief && input.designBriefId) {
      const found = await trx
        .selectFrom('design_briefs')
        .select('id')
        .where('id', '=', input.designBriefId)
        .where('project_id', '=', cur.project_id)
        .executeTakeFirst();
      if (!found)
        throw new DomainError(
          'not_found',
          'The design brief was not found in this task’s project.',
          { errors: [{ path: 'designBriefId', message: 'Not a design brief of this project.' }] },
        );
    }
  }

  /**
   * RUN-009, ADR-0099: a person's verdict is a quality signal for the route that served the final
   * model step (`MODEL_COMPLETED`, so a fallback gets the credit) of the run they reviewed. A
   * named run (already validated as a run of this task) counts only when it succeeded; an
   * unnamed review counts only when the task has exactly one succeeded run, so attribution is
   * never guessed. Same transaction as the transition; the first verdict on a run wins; no
   * eligible run or no completed model step, no signal. Returns the sample written, if any.
   */
  private async recordReviewOutcome(
    trx: Trx,
    ctx: Ctx,
    companyId: string,
    taskId: string,
    reviewedRunId: string | null,
    accepted: boolean,
  ): Promise<{ runId: string; route: string } | null> {
    const res = await sql<{ run_id: string; route: string }>`
      WITH eligible AS (
        SELECT tenant_id, company_id, id FROM agent_runs
         WHERE task_id = ${taskId} AND company_id = ${companyId} AND state = 'succeeded'
           ${reviewedRunId ? sql`AND id = ${reviewedRunId}` : sql``}),
      reviewed AS (SELECT * FROM eligible WHERE (SELECT count(*) FROM eligible) = 1)
      INSERT INTO model_quality_stats (tenant_id, company_id, run_id, route, outcome, reviewed_by)
      SELECT r.tenant_id, r.company_id, r.id, e.payload->>'route',
             ${accepted ? 'accepted' : 'rework'}, ${ctx.scope.userId}
      FROM reviewed r
      JOIN LATERAL (SELECT payload FROM run_events
                    WHERE run_id = r.id AND type = 'MODEL_COMPLETED'
                    ORDER BY seq DESC LIMIT 1) e ON true
      WHERE e.payload->>'route' ~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$'
      ON CONFLICT (tenant_id, company_id, run_id) DO NOTHING
      RETURNING run_id, route`.execute(trx);
    const row = res.rows[0];
    return row ? { runId: row.run_id, route: row.route } : null;
  }

  /**
   * Human transitions only (accept, rework, retry, cancel...). Agents can never accept (WORK-005).
   * A review decision (rework or acceptance) may name the reviewed run and cite evidence
   * (ADR-0056); an acceptance also writes its receipt in this transaction (ADR-0073). Closing a
   * task (accepted or cancelled) consumes the run intents of dependents it was the last open
   * dependency of; their runs are dispatched after commit.
   */
  async transitionTask(
    ctx: Ctx,
    id: string,
    expected: number,
    to: TaskState,
    reason: string,
    review: {
      reviewedRunId?: string | undefined;
      evidenceIds?: string[] | undefined;
      noEvidenceCited?: boolean | undefined;
      continueFrom?: { pullRequestId: string; headSha: string } | undefined;
      reviewedPullRequest?: PullRequestSelection | undefined;
      noPullRequestReviewed?: boolean | undefined;
      criterionAssessments?: In<typeof CriterionAssessmentInput>[] | undefined;
      reviewedKnowledge?: In<typeof ReviewedKnowledge> | undefined;
    } = {},
  ): Promise<In<typeof TaskTransitionResult>> {
    const { result, starts } = await withTenantTx(this.db, ctx.scope, async (trx) => {
      // Locked like the task edit: review authority, the receipt and the move see one version.
      const t = await trx
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!t) throw notFound();
      if (t.version !== expected) throw stale('task', t.version);
      if (!canTransition(t.state, to, 'human'))
        throw new DomainError('conflict', `A person cannot move a task from ${t.state} to ${to}.`);
      const rework = t.state === 'in_review' && to === 'ready';
      // ADR-0061: one review-eligibility rule for accepting and sending back agent work.
      const reviewBasis =
        t.state === 'in_review' && (to === 'accepted' || rework)
          ? await assertMayReview(trx, t, ctx.scope.userId, rework ? 'send back' : 'accept')
          : null;
      const accept = t.state === 'in_review' && to === 'accepted';
      const decision = rework || accept;
      const evidenceIds = [...new Set(review.evidenceIds ?? [])];
      const noneCited = review.noEvidenceCited === true;
      if (!decision && (review.reviewedRunId || evidenceIds.length || noneCited))
        throw new DomainError(
          'validation_failed',
          'Only a review decision (in review → ready or accepted) can name a reviewed run or cite evidence.',
          {
            errors: [
              ...(review.reviewedRunId
                ? [{ path: 'reviewedRunId', message: 'only on a review decision' }]
                : []),
              ...(evidenceIds.length
                ? [{ path: 'evidenceIds', message: 'only on a review decision' }]
                : []),
              ...(noneCited ? [{ path: 'noEvidenceCited', message: 'only on acceptance' }] : []),
            ],
          },
        );
      if (noneCited && (!accept || evidenceIds.length))
        throw new DomainError(
          'validation_failed',
          accept
            ? 'Cite evidence or state that none was cited, not both.'
            : 'Only an acceptance records that no evidence was cited.',
          {
            errors: [
              {
                path: 'noEvidenceCited',
                message: accept ? 'evidence is cited' : 'only on acceptance',
              },
            ],
          },
        );
      const evidence = decision
        ? await this.reviewCitations(trx, id, review.reviewedRunId, evidenceIds)
        : [];
      // ADR-0105: per-criterion assessments name only this acceptance's citations.
      assertCriterionAssessments(
        t,
        accept,
        evidence.map((e) => e.id),
        review.criterionAssessments,
      );
      // ADR-0080: the pull request the reviewer saw, checked (and locked) before anything is
      // written; or their statement that they reviewed none.
      const noPr = review.noPullRequestReviewed === true;
      if ((review.reviewedPullRequest || noPr) && (!accept || (review.reviewedPullRequest && noPr)))
        throw new DomainError(
          'validation_failed',
          accept
            ? 'Name the pull request you reviewed or state that you reviewed none, not both.'
            : 'Only an acceptance names the pull request reviewed.',
          {
            errors: [
              {
                path: review.reviewedPullRequest ? 'reviewedPullRequest' : 'noPullRequestReviewed',
                message: accept ? 'both were given' : 'only on acceptance',
              },
            ],
          },
        );
      const reviewedPr = review.reviewedPullRequest
        ? await lockReviewedPullRequest(
            trx,
            id,
            review.reviewedRunId ?? null,
            review.reviewedPullRequest,
          )
        : null;
      // ADR-0186: the reviewed run's corrected knowledge as the reviewer saw it, rechecked under
      // lock before anything is written.
      await assertReviewedKnowledge(
        trx,
        ctx.scope.tenantId,
        accept,
        review.reviewedRunId ?? null,
        review.reviewedKnowledge,
      );
      // Marking work ready is the one rule plan launch and run intents also use.
      if (to === 'ready' && !rework) {
        const row = await this.markReadyTx(trx, ctx, t, reason);
        return {
          result: { ...toTask(row), unblockedDependents: [], runIntents: [] },
          starts: [] as AuthorizedStart[],
        };
      }
      if (to === 'ready') await this.assertDependenciesAccepted(trx, id, to);
      // DES-004/006: an implementation that deviates from the approved design waits for re-review.
      if (to === 'accepted') await assertDesignAcceptance(trx, id);
      const row = await trx
        .updateTable('tasks')
        .set({ state: to })
        .where('id', '=', id)
        .where('version', '=', expected)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw stale('task');
      const qualitySample = decision
        ? await this.recordReviewOutcome(
            trx,
            ctx,
            t.company_id,
            id,
            review.reviewedRunId ?? null,
            accept,
          )
        : null;
      const transition = await trx
        .insertInto('task_transitions')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: t.company_id,
          task_id: id,
          from_state: t.state,
          to_state: to,
          actor_type: 'human',
          actor_id: ctx.scope.userId,
          reason,
          run_id: null,
          reviewed_run_id: decision ? (review.reviewedRunId ?? null) : null,
          correlation_id: ctx.correlationId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // ADR-0074: a rework may continue the next run from an open pull request of the task.
      if (review.continueFrom) {
        if (!rework)
          throw new DomainError(
            'validation_failed',
            'Only a rework can continue from a pull request.',
            {
              errors: [{ path: 'continueFrom', message: 'only on rework' }],
            },
          );
        await pinReworkContinuation(trx, ctx, t, transition.id, review.continueFrom);
      }
      if (evidence.length)
        await trx
          .insertInto('task_transition_evidence')
          .values(
            evidence.map((e) => ({
              tenant_id: ctx.scope.tenantId,
              company_id: t.company_id,
              task_id: id,
              transition_id: transition.id,
              evidence_id: e.id,
              evidence_type: e.evidence_type,
              origin: e.origin.slice(0, 500),
              artifact_uri: e.artifact_uri && e.artifact_uri.length <= 2000 ? e.artifact_uri : null,
              summary: JSON.stringify(boundedSummary(e.summary)),
              content_sha256: e.content_sha256,
              observed_at: e.observed_at,
              created_by: ctx.scope.userId,
            })),
          )
          .execute();
      // ADR-0073: what exactly was accepted, frozen with the decision.
      const receipt =
        accept && reviewBasis
          ? await recordAcceptanceReceipt(trx, ctx.scope, t, transition.id, {
              source: 'review',
              reviewBasis,
              reason,
              reviewedRunId: review.reviewedRunId ?? null,
              evidenceBasis: evidence.length ? 'cited' : noneCited ? 'none_cited' : 'not_stated',
              criterionAssessments: review.criterionAssessments,
              ...(reviewedPr
                ? { pullRequest: { selection: 'reviewed' as const, row: reviewedPr } }
                : noPr
                  ? { pullRequest: { selection: 'none_reviewed' as const } }
                  : {}),
            })
          : null;
      // KNW-005: accepted work with evidence becomes a summary. A failure is recorded and never
      // fails the acceptance.
      if (to === 'accepted')
        await this.ingest.taskAccepted(trx, ctx, row, reason, {
          citedEvidenceIds: evidence.map((e) => e.id),
          receipt,
        });
      // Dependents whose dependencies are now all accepted. Listed, never moved: a person decides.
      // A delivered capability request's provider task no longer holds the consumer tasks it
      // links (as the delivery's releaseBlocked decided), so a task that delivery held only for
      // another dependency is listed once that dependency is accepted.
      const unblockedDependents =
        to === 'accepted'
          ? await trx
              .selectFrom('task_dependencies as d')
              .innerJoin('tasks as w', 'w.id', 'd.task_id')
              .select(['w.id as taskId', 'w.title', 'w.state'])
              .where('d.depends_on_task_id', '=', id)
              .where('w.state', 'not in', TERMINAL_TASK_STATES)
              .where(({ not, exists }) =>
                not(exists(openDependencies(trx, sql.ref<string>('w.id')).select('dd.task_id'))),
              )
              .orderBy('w.created_at')
              .execute()
          : [];
      await this.audit(
        trx,
        ctx,
        `task.${to}`,
        'task',
        id,
        {
          from: t.state,
          to,
          reason,
          ...(reviewBasis ? { reviewBasis } : {}),
          unblockedDependents: unblockedDependents.map((x) => x.taskId),
          ...(decision
            ? {
                transitionId: transition.id,
                reviewedRunId: review.reviewedRunId ?? null,
                evidenceIds: evidence.map((e) => e.id),
                qualitySample,
              }
            : {}),
          ...(receipt
            ? {
                receipt: {
                  taskVersion: receipt.task_version,
                  evidenceBasis: receipt.evidence_basis,
                  pullRequestId: receipt.pull_request_id,
                  pullRequestHeadSha: receipt.pr_head_sha,
                  pullRequestSelection: receipt.pr_selection,
                  pullRequestObservationSha256: receipt.pr_observation_sha256,
                },
              }
            : {}),
        },
        'TaskTransitioned',
        { taskId: id, from: t.state, to },
      );
      const intents = NON_BLOCKING_STATES.includes(to)
        ? await this.consumeRunIntents(trx, ctx, id)
        : { outcomes: [], starts: [] };
      return {
        result: { ...toTask(row), unblockedDependents, runIntents: intents.outcomes },
        starts: intents.starts,
      };
    });
    // The transition committed and stands whatever the dispatch does.
    await this.settleAuthorizedStarts(ctx, starts);
    return result;
  }

  /**
   * ADR-0056/0073: the run a review names must be a run of this task, and cited evidence must be
   * recorded for this task, one of its runs or one of its pull requests. Anything else is 404 on
   * its field, as if it did not exist.
   */
  private async reviewCitations(
    trx: Trx,
    taskId: string,
    reviewedRunId: string | undefined,
    evidenceIds: string[],
  ) {
    if (reviewedRunId) {
      const run = await trx
        .selectFrom('agent_runs')
        .select('id')
        .where('id', '=', reviewedRunId)
        .where('task_id', '=', taskId)
        .executeTakeFirst();
      if (!run)
        throw new DomainError('not_found', 'The reviewed run is not a run of this task.', {
          errors: [{ path: 'reviewedRunId', message: 'Not a run of this task.' }],
        });
    }
    if (evidenceIds.length === 0) return [];
    const found = await trx
      .selectFrom('evidence_records as e')
      .select([
        'e.id',
        'e.evidence_type',
        'e.origin',
        'e.artifact_uri',
        'e.summary',
        'e.content_sha256',
        'e.observed_at',
      ])
      .where('e.id', 'in', evidenceIds)
      .where((eb) =>
        eb.or([
          eb.and([eb('e.subject_type', '=', 'task'), eb('e.subject_id', '=', taskId)]),
          eb.and([
            eb('e.subject_type', '=', 'run'),
            eb(
              'e.subject_id',
              'in',
              eb.selectFrom('agent_runs').select('id').where('task_id', '=', taskId),
            ),
          ]),
          eb.and([
            eb('e.subject_type', '=', 'pull_request'),
            eb(
              'e.subject_id',
              'in',
              eb.selectFrom('pull_requests').select('id').where('task_id', '=', taskId),
            ),
          ]),
        ]),
      )
      .execute();
    if (found.length !== evidenceIds.length)
      throw new DomainError(
        'not_found',
        'Cited evidence must be recorded for this task, its runs or its pull requests.',
        {
          errors: [
            {
              path: 'evidenceIds',
              message: 'Not evidence of this task, its runs or its pull requests.',
            },
          ],
        },
      );
    // Cited in the order the reviewer gave.
    return evidenceIds.flatMap((x) => found.filter((e) => e.id === x));
  }

  // ------------------------------------------------------------------ runs
  /**
   * Route candidates for a run (RUN-008/009). `ordered`: the agent's list as configured; its
   * preferred route must be allowed, and a later route is used only if the policy allows it when
   * the worker would fall back. `observed`: the agent's allowed routes, ranked by the company's
   * own human review outcomes (acceptance rate; fewer than 5 reviewed runs count as a neutral
   * 0.5), then its own recent calls (success rate, p50 latency, cost). Routes with fewer than 5
   * call samples keep their configured position, whatever their reviews (ADR-0034 decision 13).
   */
  private async runRoutes(
    trx: Trx,
    companyId: string,
    agentRoutes: string[],
    policy: In<typeof ExecutionPolicy>,
  ): Promise<string[]> {
    if (policy.routing === 'ordered') {
      const preferred = agentRoutes[0] ?? '';
      if (!policy.allowedModelRoutes.includes(preferred))
        throw new DomainError(
          'conflict',
          `Model route ${preferred} is not allowed by the company execution policy.`,
        );
      return agentRoutes;
    }
    const allowed = agentRoutes.filter((r) => policy.allowedModelRoutes.includes(r));
    if (allowed.length === 0)
      throw new DomainError(
        'conflict',
        `None of the agent's model routes (${agentRoutes.join(', ')}) is allowed by the company execution policy.`,
      );
    const stats = await sql<{
      route: string;
      samples: number;
      success_rate: number;
      p50: number | null;
      mean_cost: number;
    }>`
      SELECT route, count(*)::int AS samples, avg(ok::int)::float8 AS success_rate,
             (percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ok))::float8 AS p50,
             avg(cost_micros)::float8 AS mean_cost
      FROM (SELECT route, ok, latency_ms, cost_micros,
                   row_number() OVER (PARTITION BY route ORDER BY created_at DESC, id) AS n
            FROM model_call_stats
            WHERE company_id = ${companyId} AND route = ANY(${allowed}::text[])) recent
      WHERE n <= ${STATS_WINDOW}
      GROUP BY route`.execute(trx);
    // Human review outcomes of the same company (the last STATS_WINDOW per route).
    const reviewRows = await sql<{ route: string; n: number; rate: number }>`
      SELECT route, count(*)::int AS n, avg((outcome = 'accepted')::int)::float8 AS rate
      FROM (SELECT route, outcome,
                   row_number() OVER (PARTITION BY route ORDER BY created_at DESC, id) AS k
            FROM model_quality_stats
            WHERE company_id = ${companyId} AND route = ANY(${allowed}::text[])) recent
      WHERE k <= ${STATS_WINDOW}
      GROUP BY route`.execute(trx);
    const reviews = new Map(reviewRows.rows.map((r) => [r.route, r]));
    return orderRoutes(
      allowed,
      'observed',
      stats.rows.map((r) => ({
        route: r.route,
        samples: r.samples,
        successRate: r.success_rate,
        p50LatencyMs: r.p50,
        meanCostMicros: r.mean_cost,
        reviewSamples: reviews.get(r.route)?.n ?? 0,
        reviewAcceptRate: reviews.get(r.route)?.rate ?? 0,
      })),
    );
  }

  /**
   * Authorization context (RUN-010, RUN-011): what this run may use, fixed at queue time. Only the
   * task repository's own active connection, and only approved, unexpired grants whose consumer
   * application is owned by the task's project.
   */
  private async authzFor(
    trx: Trx,
    task: { project_id: string; repository_id: string | null },
    policyVersion: number,
    tools: string[],
  ): Promise<RunAuthzCtx> {
    const connections = task.repository_id
      ? await trx
          .selectFrom('repositories as r')
          .innerJoin('connections as c', 'c.id', 'r.connection_id')
          .select('c.id')
          .where('r.id', '=', task.repository_id)
          .where('c.status', '=', 'active')
          .execute()
      : [];
    const grants = await trx
      .selectFrom('access_grants as g')
      .innerJoin('applications as a', 'a.id', 'g.consumer_application_id')
      .select('g.id')
      .where('a.owning_project_id', '=', task.project_id)
      .where('g.status', '=', 'approved')
      .where((eb) => eb.or([eb('g.expires_at', 'is', null), eb('g.expires_at', '>', new Date())]))
      .orderBy('g.id')
      .execute();
    return {
      policyVersion,
      tools,
      connectionIds: connections.map((c) => c.id),
      grantIds: grants.map((g) => g.id),
    };
  }

  /**
   * Run readiness (RUN-013): every check a run start makes, collected instead of thrown, plus
   * what the run would get. `errors` are the refusals createRun throws, first one first, in the
   * order it always checked them; `reasons` adds what only dispatch or the worker would hit
   * (an offline pool) and non-blocking notes (tools the policy or the task context leave out).
   * createRun and the preview share this, so the preview cannot drift from what a start does.
   */
  private async assessRun(trx: Trx, task: Selectable<TasksTable>, agent: Selectable<AgentsTable>) {
    const reasons: In<typeof RunReadinessReason>[] = [];
    const errors: DomainError[] = [];
    const block = (
      code: In<typeof RunReadinessReason>['code'],
      message: string,
      e?: DomainError,
    ) => {
      reasons.push({ code, blocking: true, message });
      if (e) errors.push(e);
    };
    if (agent.status !== 'active')
      block(
        agent.status === 'paused' ? 'agent_paused' : 'agent_retired',
        agent.status === 'paused'
          ? `${agent.name} is paused. Resume them on the AI employees page to give them runs.`
          : `${agent.name} is retired and can never run again.`,
        new DomainError('conflict', `Agent ${agent.name} is ${agent.status}.`),
      );
    if (!canTransition(task.state, 'running', 'system'))
      block(
        'task_not_ready',
        `Only a ready task can be run; this one is ${task.state.replace('_', ' ')}.`,
        new DomainError('conflict', `Only a ready task can be run (this one is ${task.state}).`),
      );
    const open = await this.openDependency(trx, task.id);
    if (open)
      block(
        'dependency_open',
        `It waits for "${open.title}", which is ${open.state.replace('_', ' ')} and not accepted yet.`,
        new DomainError(
          'conflict',
          `This task cannot become running: it depends on "${open.title}" (${open.id}), which is ${open.state} and not accepted yet.`,
          { blockingTaskId: open.id },
        ),
      );
    // A run uses the pool its agent names at queue time; a revoked pool cannot take new runs.
    let pool: In<typeof RunPreview>['workerPool'] = null;
    if (agent.worker_pool_id) {
      const p = await trx
        .selectFrom('worker_pools')
        .select([
          'id',
          'name',
          'status',
          'last_seen_at',
          'last_version',
          sql<boolean>`coalesce(last_seen_at > now() - make_interval(secs => ${POOL_OFFLINE_AFTER_SECONDS}), false)`.as(
            'online',
          ),
        ])
        .where('id', '=', agent.worker_pool_id)
        .where('company_id', '=', task.company_id)
        .executeTakeFirst();
      // ADR-0129: every version seen in the online window, not only the last heartbeat.
      const seen: OnlineVersion[] = p
        ? ((await onlinePoolVersions(trx, [p.id])).get(p.id) ?? [])
        : [];
      if (p)
        pool = {
          id: p.id,
          name: p.name,
          status: p.status,
          online: p.status === 'active' && p.online,
          lastSeenAt: isoOrNull(p.last_seen_at),
          ...poolVersionFields(p.last_version, seen),
        };
      try {
        await assertUsablePool(trx, task.company_id, agent.worker_pool_id, this.poolsEnabled());
        if (pool && !pool.online)
          block(
            'pool_offline',
            `The private worker pool ${pool.name} is offline (${
              pool.lastSeenAt ? `last seen ${pool.lastSeenAt}` : 'it has never connected'
            }); a run would not start.`,
          );
        // ADR-0123: a known-incompatible worker is refused before a run or reservation exists.
        const v = pool && poolVersionReason(pool, seen);
        if (v?.blocking) block(v.code, v.message, v.error);
        else if (v) reasons.push({ code: v.code, blocking: false, message: v.message });
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        if (!this.poolsEnabled())
          block(
            'pools_disabled',
            `${agent.name} runs on a private worker pool, but pools are disabled on this deployment.`,
            e,
          );
        else
          block(
            'pool_revoked',
            `${agent.name}'s private worker pool ${pool?.name ?? ''} was revoked. Move them to another pool or the platform worker.`,
            e,
          );
      }
    }
    const policy = await this.policyFor(trx, task.company_id);
    let routes: string[] = [];
    try {
      routes = await this.runRoutes(trx, task.company_id, agent.model_routes, policy);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      block(
        'no_model_route',
        `None of ${agent.name}'s models can be used: ${agent.model_routes.join(', ')} ${
          policy.routing === 'ordered' ? '(the preferred one) is' : 'are'
        } not allowed by the execution policy.`,
        e,
      );
    }
    // ADR-0069: a hard monthly limit. The worker's reservation per call is authoritative; this
    // only diagnoses what would certainly be refused.
    const spend = await this.spendLimitNow(trx, task.project_id);
    // ADR-0088: the run's cost budget binds every paid call too. A private-pool job may run more
    // than once, so a paid pool route can never be bounded: refused before dispatch, capped or not.
    if (!spend && agent.worker_pool_id) {
      const paid = await this.paidRoutes(
        trx,
        task.company_id,
        routes.filter((r) => policy.allowedModelRoutes.includes(r)),
      );
      if (paid.length) {
        const message = `${agent.name} runs on a private worker pool with the paid model ${paid.join(', ')}. Every run has a cost budget (${usdFromMicros(policy.maxCostMicros)}), and a paid call on a private pool cannot be bounded in advance (a pool job may run more than once), so it would be refused before sending; use a free local model on the pool, or the platform worker.`;
        block(
          'pool_paid_route_unbounded',
          message,
          new DomainError('model_cost_unbounded', message),
        );
      }
    }
    if (spend) {
      const paid = await this.paidRoutes(
        trx,
        task.company_id,
        routes.filter((r) => policy.allowedModelRoutes.includes(r)),
      );
      if (agent.worker_pool_id && paid.length) {
        const message = `This project has a hard spend limit, and ${agent.name} runs on a private worker pool with the paid model ${paid.join(', ')}. Paid calls on a private pool cannot be bounded in advance, so they are refused; use a free local model on the pool, or the platform worker.`;
        block('pool_paid_route_capped', message, new DomainError('model_cost_unbounded', message));
      } else if (paid.length && spend.available <= 0) {
        const message = `This project's hard spend limit of ${usdFromMicros(spend.limit)} for ${spend.month} is used up (${usdFromMicros(spend.settled)} settled, ${usdFromMicros(spend.held)} held). Raise the limit on the Usage page or wait for the next month.`;
        block(
          'spend_limit_exhausted',
          message,
          new DomainError('project_spend_limit_exceeded', message),
        );
      } else
        reasons.push({
          code: 'spend_limit_active',
          blocking: false,
          message: `This project has a hard spend limit: ${usdFromMicros(spend.available)} of ${usdFromMicros(spend.limit)} is left for ${spend.month}. Each paid call reserves its upper bound first and is refused if it does not fit.`,
        });
    }
    // Context-dependent tools exist only when the task has the context they act on.
    const needsContext = (t: string) =>
      (!task.repository_id && (WORKSPACE_TOOLS.includes(t) || PULL_REQUEST_TOOLS.includes(t))) ||
      (!task.design_brief_id && DESIGN_TOOLS.includes(t));
    const available = [
      ...IMPLEMENTED_TOOLS.filter((t) => !needsContext(t)),
      ...(await this.integrationTools(trx, task.company_id)),
    ];
    const tools = effectiveTools(agent.allowed_tools, policy.allowedTools, available);
    const denied = agent.allowed_tools.filter((t) => !policy.allowedTools.includes(t));
    if (denied.length)
      reasons.push({
        code: 'policy_denies_tool',
        blocking: false,
        message: `The execution policy does not allow ${denied.join(', ')}; the run will not have ${denied.length === 1 ? 'it' : 'them'}.`,
      });
    const missing = agent.allowed_tools.filter(
      (t) => policy.allowedTools.includes(t) && needsContext(t),
    );
    if (missing.length)
      reasons.push({
        code: 'tool_needs_context',
        blocking: false,
        message: `${missing.join(', ')} ${missing.length === 1 ? 'needs' : 'need'} a repository or design brief this task does not have; the run will not have ${missing.length === 1 ? 'it' : 'them'}.`,
      });
    // ADR-0165: tools that need a working copy need one the worker can prepare; the same check
    // the worker makes when the run starts (which stays), read from the records only.
    if (needsWorkingCopy(task.repository_id, tools)) {
      const r = await codingRepositoryReason(trx, task.repository_id ?? '');
      if (r) {
        reasons.push(r);
        errors.push(
          new DomainError('repository_not_codable', r.message, {
            reason: r.code,
            repositoryId: task.repository_id,
          }),
        );
      }
    }
    return { reasons, errors, policy, routes, tools, pool };
  }

  /** The hard limit binding the project this UTC month, with the ledger (ADR-0069). */
  private spendLimitNow(trx: Trx, projectId: string) {
    return spendLimitNow(trx, projectId);
  }

  /** Routes priced above zero: an `openai-compatible` route at its endpoint's price. */
  private paidRoutes(trx: Trx, companyId: string, routes: string[]): Promise<string[]> {
    return paidRoutes(trx, companyId, routes);
  }

  /** What a run of `agentId` on the task would get, and what would stop it (RUN-013). */
  async previewRun(scope: TenantScope, taskId: string, agentId: string, fromRunId?: string) {
    // ADR-0083: the poller observation, read before (never inside) the transaction.
    const workers = await this.ledgerWorkers.state();
    return withTenantTx(this.db, scope, async (trx): Promise<In<typeof RunPreview>> => {
      const task = await trx
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!task) throw notFound();
      const agent = await trx
        .selectFrom('agents')
        .selectAll()
        .where('id', '=', agentId)
        .where('company_id', '=', task.company_id)
        .executeTakeFirst();
      if (!agent) throw new DomainError('not_found', 'The agent was not found in this company.');
      const a = await this.assessRun(trx, task, agent);
      // ADR-0161: a start from an attempt's files is checked as the start checks it.
      const fileStart = fromRunId
        ? await this.fileStartProblemFor(trx, scope.tenantId, task, agent, a.tools, fromRunId)
        : null;
      if (fileStart)
        a.reasons.push({ code: 'file_start_refused', blocking: true, message: fileStart });
      return {
        taskId,
        agentId,
        agentVersion: agent.version,
        ready: !a.reasons.some((r) => r.blocking),
        routing: a.policy.routing,
        // Ordered routing records every route, but the worker skips one the policy disallows.
        modelRoutes: a.routes.filter((r) => a.policy.allowedModelRoutes.includes(r)),
        effectiveTools: a.tools,
        workerPool: a.pool,
        limits: {
          maxSteps: a.policy.maxSteps,
          maxToolCalls: a.policy.maxToolCalls,
          maxTotalTokens: a.policy.maxTotalTokens,
          maxDurationSeconds: a.policy.maxDurationSeconds,
          maxCostMicros: a.policy.maxCostMicros,
        },
        policyVersion: a.policy.version,
        reasons: [...a.reasons, ...ledgerWorkerReasons(workers)],
      };
    });
  }

  /**
   * Starts a bounded run (SAD §10.5 steps 1-4): validates task, agent and policy, records the
   * immutable run configuration and RUN_QUEUED, then dispatches the durable workflow with a
   * signed envelope. Tools = agent grants ∩ company policy ∩ implemented tools. The task row is
   * locked: a concurrent edit of its repository or brief waits for (and then sees) this run.
   */
  async createRun(
    trx: Trx,
    ctx: Ctx,
    taskId: string,
    agentId: string,
    /** Set when a run intent starts the run: the person whose authority it runs on. */
    intent?: { id: string; authorizedBy: string; cause?: Record<string, string> },
    /**
     * ADR-0122: choices made at start, pinned on the run. ADR-0128: `baseline` is the passing
     * check to start from, with the default-branch head the provider reported just before this
     * transaction (null: unreadable); every other fact of the check is re-checked here.
     */
    options: {
      testRepair?: boolean;
      /** ADR-0169: publish only if the final tests pass (pinned on the run). */
      publishOnlyIfGreen?: boolean;
      /** ADR-0179: the run must leave a net repository change before review (pinned). */
      repositoryChangeRequired?: boolean;
      baseline?: { checkId: string; observedHeadSha: string | null };
      /** ADR-0161: the unpublished terminal attempt whose files this run starts from. */
      startFrom?: { runId: string; terminalSeq: number; manifestDigest: string };
    } = {},
  ) {
    const task = await trx
      .selectFrom('tasks')
      .selectAll()
      .where('id', '=', taskId)
      .forUpdate()
      .executeTakeFirst();
    if (!task) throw notFound();
    // ADR-0102: shared lock: an edit of the employee waits for this run, so the prompt pinned
    // below is exactly the version and digest the run records.
    const agent = await trx
      .selectFrom('agents')
      .selectAll()
      .where('id', '=', agentId)
      .forShare()
      .executeTakeFirst();
    if (!agent || agent.company_id !== task.company_id)
      throw new DomainError('not_found', 'The agent was not found in this company.');
    const { errors, policy, routes, tools } = await this.assessRun(trx, task, agent);
    if (errors[0]) throw errors[0];
    // ADR-0122: a final-test repair needs a run that tests and publishes a pull request.
    const testRepair = options.testRepair === true;
    if (testRepair && !(task.repository_id && tools.some((t) => WORKSPACE_TOOLS.includes(t))))
      throw new DomainError(
        'test_repair_unavailable',
        'A repair of failing tests needs a task with a repository and an AI employee with workspace tools.',
      );
    // ADR-0169: publishing only if the final tests pass needs a run that tests and publishes.
    const onlyIfGreen = options.publishOnlyIfGreen === true;
    if (onlyIfGreen && !(task.repository_id && tools.some((t) => WORKSPACE_TOOLS.includes(t))))
      throw new DomainError(
        'publish_gate_unavailable',
        'Publishing only if the final tests pass needs a task with a repository and an AI employee with workspace tools.',
      );
    // ADR-0179: requiring a repository change needs a run that can write to a repository.
    const changeRequired = options.repositoryChangeRequired === true;
    if (changeRequired && !(task.repository_id && tools.includes('workspace_write')))
      throw new DomainError(
        'repository_change_unavailable',
        'Requiring a repository change needs a task with a repository and an AI employee that may write workspace files.',
      );
    // ADR-0128: the tested baseline, re-checked under the task lock and a share lock on the
    // repository's test profile (a concurrent profile change waits for, or beats, this start).
    const baseline = options.baseline
      ? await assertTestedBaseline(trx, task, agent, options.baseline)
      : null;
    // ADR-0107: the requirements linked to the task are held while the brief is pinned below, so a
    // supersession (or agreement) waits for this run; the task row lock above already holds task
    // edits, and a link added or removed meanwhile waits on it (migration 0093).
    await sql`SELECT r.id FROM requirements r
               WHERE r.company_id = ${task.company_id}
                 AND EXISTS (SELECT 1 FROM requirement_links l
                              WHERE l.requirement_id = r.id AND l.subject_type = 'task'
                                AND l.subject_id = ${taskId})
               FOR SHARE OF r`.execute(trx);
    const runId = randomUUID();
    const authz = await this.authzFor(trx, task, policy.version, tools);
    const initiatedBy = intent?.authorizedBy ?? ctx.scope.userId;
    // ADR-0056: the latest rework's feedback (note + cited evidence) goes to this run.
    const feedback = await trx
      .selectFrom('task_transitions')
      .select('id')
      .where('task_id', '=', taskId)
      .where('from_state', '=', 'in_review')
      .where('to_state', '=', 'ready')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    // ADR-0161: the attempt's files, re-resolved under the task lock from its records.
    const fileStart = options.startFrom
      ? await this.fileStartFor(trx, ctx, task, agent, tools, feedback?.id ?? null, {
          ...options,
          startFrom: options.startFrom,
        })
      : null;
    const [provider, ...rest] = (routes[0] ?? '').split(':');
    let run: Selectable<AgentRunsTable>;
    try {
      run = await trx
        .insertInto('agent_runs')
        .values({
          id: runId,
          tenant_id: ctx.scope.tenantId,
          company_id: task.company_id,
          project_id: task.project_id,
          task_id: taskId,
          agent_id: agentId,
          agent_version: agent.version,
          instructions_digest: agent.instructions_digest,
          // ADR-0102: the worker builds the system prompt from these, never the live row. Not
          // copied to events or audit metadata (instructions are logged by digest only).
          agent_name_snapshot: agent.name,
          role_title_snapshot: agent.role_title,
          instructions_snapshot: agent.instructions,
          // ADR-0107: the task brief (title, description, criteria, tracker provenance and the
          // agreed linked requirements) the worker builds the user message from; the database
          // checks it equals the task now. Not copied to events or audit metadata.
          brief_snapshot: sql<string>`agent_run_brief(${taskId}::uuid)`,
          model_provider: provider ?? 'unknown',
          model_id: rest.join(':'),
          // The worker records the adapter that actually serves the run (RUN-011).
          adapter_id: 'pending',
          workflow_id: `agent-run-${runId}`,
          limits: JSON.stringify({
            maxSteps: policy.maxSteps,
            maxToolCalls: policy.maxToolCalls,
            maxTotalTokens: policy.maxTotalTokens,
            maxDurationSeconds: policy.maxDurationSeconds,
            maxCostMicros: policy.maxCostMicros,
          }),
          effective_tools: tools,
          model_routes: routes,
          routing: policy.routing,
          authz_ctx: JSON.stringify(authz),
          worker_pool_id: agent.worker_pool_id,
          initiated_by: initiatedBy,
          correlation_id: ctx.correlationId,
          feedback_transition_id: feedback?.id ?? null,
          // ADR-0081: only spend-ledger workers may execute it (persisted for every retry).
          execution_route: 'ledger',
          // Written only when chosen; the column's default (false) covers every other run.
          ...(testRepair ? { test_repair: true } : {}),
          ...(onlyIfGreen ? { publish_only_if_green: true } : {}),
          ...(changeRequired ? { repository_change_required: true } : {}),
          // ADR-0128: the database fills baseline_sha from the check and re-checks it.
          ...(baseline ? { baseline_check_id: baseline.id } : {}),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError('conflict', 'This task already has a run in progress.');
      if (isForeignKeyViolation(e)) throw notFound();
      throw e;
    }
    if (fileStart) await pinFileStart(trx, ctx.scope, run, fileStart);
    await trx
      .insertInto('run_events')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: task.company_id,
        run_id: runId,
        seq: 0,
        type: 'RUN_QUEUED',
        payload: JSON.stringify({
          initiatedBy,
          correlationId: ctx.correlationId,
          ...(intent ? { runIntentId: intent.id } : {}),
          ...(feedback ? { feedbackTransitionId: feedback.id } : {}),
          tools,
          limits: run.limits,
          modelRoutes: routes,
          routing: policy.routing,
          authz,
          workerPoolId: agent.worker_pool_id,
          ...(testRepair ? { testRepair: true } : {}),
          ...(onlyIfGreen ? { publishOnlyIfGreen: true } : {}),
          ...(changeRequired ? { repositoryChangeRequired: true } : {}),
          ...(baseline ? { baselineCheckId: baseline.id, baselineSha: baseline.commit_sha } : {}),
          ...(fileStart ? fileStartPayload(fileStart) : {}),
        }),
      })
      .execute();
    // ADR-0065: the hand-off is recorded with the run, so a crash after commit leaves a pending
    // dispatch the reconciler finishes instead of a run that is queued forever.
    await trx
      .insertInto('run_dispatches')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: task.company_id,
        task_id: taskId,
        run_id: runId,
        workflow_id: run.workflow_id,
        intent_id: intent?.id ?? null,
        cause: JSON.stringify(intent?.cause ?? {}),
        execution_route: run.execution_route,
        created_by: ctx.scope.userId,
      })
      .execute();
    await trx
      .updateTable('tasks')
      .set({ state: 'running', assignee_agent_id: agentId })
      .where('id', '=', taskId)
      .execute();
    await trx
      .insertInto('task_transitions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: task.company_id,
        task_id: taskId,
        from_state: 'ready',
        to_state: 'running',
        actor_type: 'human',
        actor_id: initiatedBy,
        reason: intent
          ? `started run with ${agent.name}, authorized in advance`
          : `started run with ${agent.name}`,
        run_id: runId,
        correlation_id: ctx.correlationId,
      })
      .execute();
    await this.audit(
      trx,
      ctx,
      'agent_run.queued',
      'agent_run',
      runId,
      {
        taskId,
        agentId,
        tools,
        modelRoutes: routes,
        routing: policy.routing,
        authz,
        workerPoolId: agent.worker_pool_id,
        initiatedBy,
        ...(intent ? { runIntentId: intent.id } : {}),
        feedbackTransitionId: feedback?.id ?? null,
        testRepair,
        ...(onlyIfGreen ? { publishOnlyIfGreen: true } : {}),
        ...(changeRequired ? { repositoryChangeRequired: true } : {}),
        ...(baseline ? { baselineCheckId: baseline.id, baselineSha: baseline.commit_sha } : {}),
        ...(fileStart ? fileStartPayload(fileStart) : {}),
      },
      'AgentRunQueued',
      { runId, taskId, agentId },
    );
    return toRun({ ...run, agent_name: agent.name, task_title: task.title, cancel_delivery: null });
  }

  /**
   * ADR-0161: the source of a start from an attempt's files, or a refusal: a run of another task
   * or tenant is not found; an ineligible attempt or start is 409 `file_start_unavailable`; an
   * attempt whose terminal event or manifest is not the one shown is 412.
   */
  private async fileStartFor(
    trx: Trx,
    ctx: Ctx,
    task: Selectable<TasksTable>,
    agent: Selectable<AgentsTable>,
    tools: readonly string[],
    feedbackId: string | null,
    options: {
      baseline?: unknown;
      startFrom: { runId: string; terminalSeq: number; manifestDigest: string };
    },
  ): Promise<ResolvedSource> {
    if (options.baseline)
      throw new DomainError(
        'file_start_unavailable',
        'A run starts from a tested baseline or from an attempt’s files, not both.',
        { reason: 'baseline' },
      );
    const src = await resolveSource(
      trx,
      ctx.scope.tenantId,
      options.startFrom.runId,
      task.repository_id,
    );
    if (!src || src.taskId !== task.id) throw notFound();
    const problem = await fileStartProblem(trx, ctx.scope.tenantId, task, src, {
      workerPoolId: agent.worker_pool_id,
      coding: this.coding(task, tools),
      continuation: await this.continues(trx, feedbackId),
    });
    if (problem)
      throw new DomainError('file_start_unavailable', problem.message, {
        reason: problem.reason,
        runId: src.runId,
      });
    assertPinned(src, options.startFrom);
    return src;
  }

  /** The preview's refusal of a start from `fromRunId`'s files, or null. */
  private async fileStartProblemFor(
    trx: Trx,
    tenantId: string,
    task: Selectable<TasksTable>,
    agent: Selectable<AgentsTable>,
    tools: readonly string[],
    fromRunId: string,
  ): Promise<string | null> {
    const feedback = await trx
      .selectFrom('task_transitions')
      .select('id')
      .where('task_id', '=', task.id)
      .where('from_state', '=', 'in_review')
      .where('to_state', '=', 'ready')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    const src = await resolveSource(trx, tenantId, fromRunId, task.repository_id);
    const problem = await fileStartProblem(trx, tenantId, task, src, {
      workerPoolId: agent.worker_pool_id,
      coding: this.coding(task, tools),
      continuation: await this.continues(trx, feedback?.id ?? null),
    });
    return problem?.message ?? null;
  }

  /** A run that tests and publishes: a repository and the workspace write tool. */
  private coding(task: Selectable<TasksTable>, tools: readonly string[]) {
    return task.repository_id !== null && tools.includes('workspace_write');
  }

  /** The task's latest rework transition (its feedback goes to the next run), or null. */
  private async latestRework(trx: Trx, taskId: string): Promise<string | null> {
    const t = await trx
      .selectFrom('task_transitions')
      .select('id')
      .where('task_id', '=', taskId)
      .where('from_state', '=', 'in_review')
      .where('to_state', '=', 'ready')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return t?.id ?? null;
  }

  /**
   * ADR-0170: why an intent's pinned attempt cannot start the run now, or null. The checks of a
   * direct start (fileStartFor) plus the base commit recorded at authorization.
   */
  private async intentSourceProblem(
    trx: Trx,
    ctx: Ctx,
    task: Selectable<TasksTable>,
    agent: Selectable<AgentsTable>,
    tools: readonly string[],
    pin: { runId: string; terminalSeq: number; manifestDigest: string; baseSha: string },
  ): Promise<string | null> {
    try {
      const src = await this.fileStartFor(
        trx,
        ctx,
        task,
        agent,
        tools,
        await this.latestRework(trx, task.id),
        { startFrom: pin },
      );
      if (src.source.baseSha !== pin.baseSha)
        return 'The authorized attempt’s base commit is not the one recorded. Authorize the run again.';
      return null;
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      if (e.code === 'not_found') return 'The authorized attempt is no longer a run of this task.';
      if (e.code === 'precondition_failed')
        return 'The authorized attempt’s files are no longer the ones recorded at authorization. Authorize the run again.';
      return `The authorized attempt’s files cannot be used: ${e.detail}`;
    }
  }

  /** Whether the rework `feedbackId` pins a reviewed pull request to continue from. */
  private async continues(trx: Trx, feedbackId: string | null) {
    if (!feedbackId) return false;
    const c = await trx
      .selectFrom('rework_continuations')
      .select('transition_id')
      .where('transition_id', '=', feedbackId)
      .executeTakeFirst();
    return c !== undefined;
  }

  // ------------------------------------------------------------------ run intents (ADR-0056)
  /**
   * Authorizes one run of `agentId` on the task once its dependencies clear. If-Match is the task
   * version: a later change of the task voids the authorization. A new intent replaces the
   * task's active one. Refused when nothing is waited for (start a run instead), when the task is
   * closed or under way, and when the employee could not run it for a reason other than the
   * dependency (the same readiness check a start uses).
   */
  async putRunIntent(
    ctx: Ctx,
    taskId: string,
    expected: number,
    input: In<typeof RunIntentPut>,
  ): Promise<In<typeof RunIntent>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const task = await trx
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', taskId)
        .forUpdate()
        .executeTakeFirst();
      if (!task) throw notFound();
      if (task.version !== expected) throw stale('task', task.version);
      // ADR-0174: a renewal or change names the pending authorization it replaces. Another tab
      // can replace or cancel it without changing the task version, so the version alone cannot
      // tell a stale form from a current one. The pending row is locked: a cancellation waits for
      // (and then finds nothing to cancel) or beats this, and a clearance holds the task lock.
      const replaces = input.replacesIntentId;
      // ADR-0185: the replaced authorization's "repository change required" choice, kept when
      // the replacement omits it (an explicit false turns it off; a new one defaults to false).
      let kept = false;
      if (replaces !== undefined) {
        const pending = await trx
          .selectFrom('task_run_intents')
          .select(['id', 'run_id', 'repository_change_required'])
          .where('task_id', '=', taskId)
          .where('state', '=', 'active')
          .forUpdate()
          .executeTakeFirst();
        kept = pending?.repository_change_required === true;
        if ((pending?.id ?? null) !== replaces || (pending && pending.run_id !== null))
          throw new DomainError(
            'precondition_failed',
            pending?.run_id
              ? 'The authorization you were changing was just used: its run is starting. Nothing was changed.'
              : 'The run authorization changed since you opened it (a teammate replaced, cancelled or used it). Review the current authorization; nothing was changed.',
            { intentId: pending?.id ?? null },
          );
      }
      return this.putRunIntentTx(
        trx,
        ctx,
        task,
        {
          agentId: input.agentId,
          expiresAt: new Date(input.expiresAt),
          testRepair: input.testRepair === true,
          publishOnlyIfGreen: input.publishOnlyIfGreen === true,
          repositoryChangeRequired:
            input.repositoryChangeRequired ?? (typeof replaces === 'string' && kept),
          ...(input.startFrom ? { startFrom: input.startFrom } : {}),
        },
        {
          replace: true,
          ...(replaces ? { replaceId: replaces, meta: { replacesIntentId: replaces } } : {}),
        },
      );
    });
  }

  /**
   * ADR-0190: renews the pending authorization `input.intentId` by changing only its expiry.
   * Under the task lock and the pending row's lock (the same order as a change), the employee,
   * the exact source (run, terminal event, manifest digest, base commit) and every execution term
   * are copied from the stored row into its immutable successor through putRunIntentTx, which
   * checks eligibility and the source again. Another pending row, or one already used, is 412; a
   * term or source that no longer holds is refused with its reason and `renewal:
   * 'terms_unavailable'`, so the person makes a deliberate change instead. Nothing is written on
   * any refusal.
   */
  async renewRunIntent(
    ctx: Ctx,
    taskId: string,
    expected: number,
    input: In<typeof RunIntentRenew>,
  ): Promise<In<typeof RunIntent>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const task = await trx
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', taskId)
        .forUpdate()
        .executeTakeFirst();
      if (!task) throw notFound();
      if (task.version !== expected) throw stale('task', task.version);
      const pending = await trx
        .selectFrom('task_run_intents')
        .selectAll()
        .where('task_id', '=', taskId)
        .where('state', '=', 'active')
        .forUpdate()
        .executeTakeFirst();
      if (!pending || pending.id !== input.intentId || pending.run_id !== null)
        throw new DomainError(
          'precondition_failed',
          pending?.run_id
            ? 'The authorization you were renewing was just used: its run is starting. Nothing was renewed.'
            : 'The run authorization changed since you opened it (a teammate replaced, cancelled or used it). Review the current authorization; nothing was renewed.',
          { intentId: pending?.id ?? null },
        );
      // The stored source, exactly: all four parts or none (a clean start).
      const r = pending;
      const stored =
        r.start_from_run_id === null
          ? null
          : r.start_from_terminal_seq !== null &&
              r.start_from_manifest_digest !== null &&
              r.start_from_base_sha !== null
            ? {
                startFrom: {
                  runId: r.start_from_run_id,
                  terminalSeq: r.start_from_terminal_seq,
                  manifestDigest: r.start_from_manifest_digest,
                },
                startFromBaseSha: r.start_from_base_sha,
              }
            : undefined;
      if (stored === undefined)
        throw renewalRefusal(
          new DomainError(
            'file_start_unavailable',
            'The files this authorization starts from are not fully recorded on it.',
          ),
          r.start_from_run_id,
        );
      try {
        return await this.putRunIntentTx(
          trx,
          ctx,
          task,
          {
            agentId: r.agent_id,
            expiresAt: new Date(input.expiresAt),
            testRepair: r.test_repair,
            publishOnlyIfGreen: r.publish_only_if_green,
            repositoryChangeRequired: r.repository_change_required,
            ...(stored ?? {}),
          },
          {
            replace: true,
            replaceId: pending.id,
            meta: { replacesIntentId: pending.id, renewal: true },
          },
        );
      } catch (e) {
        throw renewalRefusal(e, r.start_from_run_id);
      }
    });
  }

  /**
   * Records a run intent on a task row the caller locked and holds to the version it was
   * authorized for (ADR-0056): the task must be startable later and wait for effective open work,
   * the expiry within RUN_INTENT_MAX_DAYS, the employee one of the company who could run it for
   * any reason other than the dependency (the readiness check a start makes, under the lock).
   * `replace` cancels the task's pending intent first (the task page); without it an existing
   * authorization is never replaced (a plan launch) and the call is refused. Audited.
   */
  async putRunIntentTx(
    trx: Trx,
    ctx: Ctx,
    task: Selectable<TasksTable>,
    input: {
      agentId: string;
      expiresAt: Date;
      testRepair?: boolean;
      /** ADR-0174: publish only if the final tests pass (ADR-0169), for the run it starts. */
      publishOnlyIfGreen?: boolean;
      /** ADR-0179: the run it starts must leave a net repository change before review. */
      repositoryChangeRequired?: boolean;
      /** ADR-0170: the earlier attempt's files the run starts from, as the person saw them. */
      startFrom?: { runId: string; terminalSeq: number; manifestDigest: string };
      /** ADR-0190: a renewal's stored base commit; the resolved source must still have it. */
      startFromBaseSha?: string;
    },
    opts: {
      replace: boolean;
      /** ADR-0174: replace exactly this pending intent (checked by the caller under lock). */
      replaceId?: string;
      meta?: Record<string, unknown>;
    },
  ): Promise<In<typeof RunIntent>> {
    const taskId = task.id;
    if (!INTENT_STARTABLE.includes(task.state))
      throw new DomainError(
        'conflict',
        `A ${task.state.replace('_', ' ')} task cannot be authorized to start later.`,
      );
    if (!(await this.openDependency(trx, taskId)))
      throw new DomainError(
        'conflict',
        'This task waits for nothing; start a run now instead of authorizing one in advance.',
      );
    const expiresAt = input.expiresAt;
    const now = Date.now();
    if (
      Number.isNaN(expiresAt.getTime()) ||
      expiresAt.getTime() <= now + 60_000 ||
      expiresAt.getTime() > now + RUN_INTENT_MAX_DAYS * 86_400_000
    )
      throw new DomainError(
        'validation_failed',
        `The authorization must expire between one minute and ${RUN_INTENT_MAX_DAYS} days from now.`,
        { errors: [{ path: 'expiresAt', message: `within ${RUN_INTENT_MAX_DAYS} days` }] },
      );
    const agent = await trx
      .selectFrom('agents')
      .selectAll()
      .where('id', '=', input.agentId)
      .where('company_id', '=', task.company_id)
      .executeTakeFirst();
    if (!agent)
      throw new DomainError('not_found', 'The agent was not found in this company.', {
        errors: [{ path: 'agentId', message: 'Not an AI employee of this company.' }],
      });
    const assessed = await this.assessRun(trx, { ...task, state: 'ready' }, agent);
    const blocking = assessed.reasons.find((r) => r.blocking && r.code !== 'dependency_open');
    if (blocking) throw new DomainError('conflict', blocking.message, { reason: blocking.code });
    // ADR-0128: the one-repair choice needs a run that tests and publishes, as at a start.
    const testRepair = input.testRepair === true;
    if (testRepair) {
      if (!(task.repository_id && assessed.tools.some((t) => WORKSPACE_TOOLS.includes(t))))
        throw new DomainError(
          'test_repair_unavailable',
          'A repair of failing tests needs a task with a repository and an AI employee with workspace tools.',
        );
    }
    // ADR-0174: the publish gate needs a run that tests and publishes and, on a private pool, an
    // online worker that can withhold a failing publication: now, and again when it is unblocked.
    const onlyIfGreen = input.publishOnlyIfGreen === true;
    if (onlyIfGreen) {
      const problem = await this.publishGateProblem(trx, task, agent, assessed.tools);
      if (problem) throw new DomainError('publish_gate_unavailable', problem);
    }
    // ADR-0179: as at a start, now; the run creator checks it again when the intent is used.
    const changeRequired = input.repositoryChangeRequired === true;
    if (changeRequired && !(task.repository_id && assessed.tools.includes('workspace_write')))
      throw new DomainError(
        'repository_change_unavailable',
        'Requiring a repository change needs a task with a repository and an AI employee that may write workspace files.',
      );
    // ADR-0170: the pinned attempt is resolved now with the direct start's checks (ownership,
    // repository, artifacts, deletions, private-worker limits, rework continuation) and must be
    // the files shown; it is resolved again under the task lock when the last blocker clears.
    const source = input.startFrom
      ? await this.fileStartFor(
          trx,
          ctx,
          task,
          agent,
          assessed.tools,
          await this.latestRework(trx, taskId),
          { startFrom: input.startFrom },
        )
      : null;
    if (
      source &&
      input.startFromBaseSha !== undefined &&
      source.source.baseSha !== input.startFromBaseSha
    )
      throw new DomainError(
        'precondition_failed',
        'The attempt’s files now resolve to another base commit than the one authorized.',
        { runId: source.runId },
      );
    if (!opts.replace) {
      const existing = await trx
        .selectFrom('task_run_intents')
        .select('id')
        .where('task_id', '=', taskId)
        .where('state', '=', 'active')
        .executeTakeFirst();
      if (existing)
        throw new DomainError(
          'conflict',
          'This task already has an active run authorization; it was kept. Change it on the task page.',
          { reason: 'intent_exists', intentId: existing.id },
        );
    }
    const replaced = opts.replace
      ? await trx
          .updateTable('task_run_intents')
          .set({ state: 'cancelled', cancelled_at: new Date(), cancelled_by: ctx.scope.userId })
          .where('task_id', '=', taskId)
          .where('state', '=', 'active')
          // An intent whose run was started is being dispatched: it is no longer pending.
          .where('run_id', 'is', null)
          .$if(opts.replaceId !== undefined, (q) => q.where('id', '=', opts.replaceId ?? ''))
          .returning(['id', 'expires_at'])
          .executeTakeFirst()
      : undefined;
    if (replaced)
      await this.audit(
        trx,
        ctx,
        'task.run_intent.cancelled',
        'task',
        taskId,
        {
          intentId: replaced.id,
          replaced: true,
          // ADR-0174: a renewal replaces an authorization that had expired.
          ...(replaced.expires_at <= new Date() ? { expired: true } : {}),
        },
        'TaskRunIntentCancelled',
        { taskId, intentId: replaced.id },
      );
    const row = await trx
      .insertInto('task_run_intents')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: task.company_id,
        task_id: taskId,
        agent_id: agent.id,
        task_version: task.version,
        expires_at: expiresAt,
        created_by: ctx.scope.userId,
        // Written only when chosen; the column's default (false) covers every other intent.
        ...(testRepair ? { test_repair: true } : {}),
        ...(onlyIfGreen ? { publish_only_if_green: true } : {}),
        ...(changeRequired ? { repository_change_required: true } : {}),
        ...(source
          ? {
              start_from_run_id: source.runId,
              start_from_terminal_seq: source.source.terminal?.seq ?? null,
              start_from_manifest_digest: source.source.manifestDigest,
              start_from_base_sha: source.source.baseSha,
            }
          : {}),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((e: unknown) => {
        if (isUniqueViolation(e))
          throw new DomainError('conflict', 'Another run intent was just recorded. Reload.');
        throw e;
      });
    await this.audit(
      trx,
      ctx,
      'task.run_intent.authorized',
      'task',
      taskId,
      {
        intentId: row.id,
        agentId: agent.id,
        taskVersion: task.version,
        expiresAt: iso(expiresAt),
        testRepair,
        ...(onlyIfGreen ? { publishOnlyIfGreen: true } : {}),
        ...(changeRequired ? { repositoryChangeRequired: true } : {}),
        ...(source ? fileStartPayload(source) : {}),
        ...opts.meta,
      },
      'TaskRunIntentAuthorized',
      { taskId, intentId: row.id, agentId: agent.id },
    );
    return toIntent({ ...row, agent_name: agent.name });
  }

  /** Cancels the task's active run intent. 404 when there is none (already used, failed or gone). */
  async cancelRunIntent(ctx: Ctx, taskId: string): Promise<In<typeof RunIntent>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      if (!(await trx.selectFrom('tasks').select('id').where('id', '=', taskId).executeTakeFirst()))
        throw notFound();
      // Waits for a consumption in flight (it locks the same row), then sees its result.
      const row = await trx
        .updateTable('task_run_intents')
        .set({ state: 'cancelled', cancelled_at: new Date(), cancelled_by: ctx.scope.userId })
        .where('task_id', '=', taskId)
        .where('state', '=', 'active')
        // An intent whose run was started is being dispatched: it is no longer pending.
        .where('run_id', 'is', null)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new DomainError('not_found', 'This task has no active run intent to cancel.');
      await this.audit(
        trx,
        ctx,
        'task.run_intent.cancelled',
        'task',
        taskId,
        { intentId: row.id },
        'TaskRunIntentCancelled',
        { taskId, intentId: row.id },
      );
      const agent = await trx
        .selectFrom('agents')
        .select('name')
        .where('id', '=', row.agent_id)
        .executeTakeFirstOrThrow();
      return toIntent({ ...row, agent_name: agent.name });
    });
  }

  /**
   * Called in the transaction that closed `closedTaskId` (accepted or cancelled): evaluates the
   * run intents of its dependents (ADR-0056, ADR-0061 §2).
   */
  private async consumeRunIntents(trx: Trx, ctx: Ctx, closedTaskId: string) {
    const dependents = await trx
      .selectFrom('task_dependencies as d')
      .innerJoin('task_run_intents as i', (j) =>
        j.onRef('i.task_id', '=', 'd.task_id').on('i.state', '=', 'active'),
      )
      .select('d.task_id')
      .where('d.depends_on_task_id', '=', closedTaskId)
      .execute();
    return this.startAuthorizedWork(
      trx,
      ctx,
      dependents.map((d) => d.task_id),
      { closedTaskId },
    );
  }

  /**
   * Starts work authorized in advance once its last blocker clears (ADR-0056, ADR-0061 §2). Called
   * in the transaction that cleared a blocker: a dependency closed, a capability delivery released
   * its consumer tasks, or a dependency edge was removed. For each task (locked in id order and
   * re-read after the lock, so concurrent clearances serialize and the later one sees both) with
   * an active intent and no effective open dependency, re-checks the expiry, the authorized task
   * version (before anything moves the task), the author's CURRENT right to start runs and run
   * readiness; then moves the task to ready, creates exactly one run and binds the intent to it.
   * One active intent per task, one live run per task and one intent per run are unique.
   *
   * The intent stays active, bound to its run in flight, until `settleAuthorizedStarts` dispatches the
   * run after commit: consumed when the dispatch succeeds, failed with the dispatch's reason when
   * it does not. A failed check fails the intent with its reason; the clearance itself always
   * stands. Returns each outcome and the runs to dispatch.
   */
  async startAuthorizedWork(
    trx: Trx,
    ctx: Ctx,
    taskIds: readonly string[],
    cause: Record<string, string>,
  ): Promise<{ outcomes: IntentOutcome[]; starts: AuthorizedStart[] }> {
    const outcomes: IntentOutcome[] = [];
    const starts: AuthorizedStart[] = [];
    for (const taskId of [...new Set(taskIds)].sort()) {
      const task = await trx
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', taskId)
        .forUpdate()
        .executeTakeFirst();
      if (!task || (await this.openDependency(trx, taskId))) continue;
      const intent = await trx
        .selectFrom('task_run_intents')
        .selectAll()
        .where('task_id', '=', taskId)
        .where('state', '=', 'active')
        .forUpdate()
        .executeTakeFirst();
      if (!intent) continue; // none, or cancelled meanwhile
      // Already started by a clearance that committed first; its dispatch settles the intent.
      if (intent.run_id) continue;
      const fail = async (code: NonNullable<IntentRow['failure_code']>, message: string) => {
        await this.failIntent(trx, ctx, intent.id, taskId, code, message, null, cause);
        outcomes.push({
          taskId,
          intentId: intent.id,
          status: 'failed',
          runId: null,
          failureReason: message,
        });
      };
      if (intent.expires_at <= new Date()) {
        await fail('expired', 'The authorization expired before the dependencies cleared.');
        continue;
      }
      if (task.version !== intent.task_version) {
        await fail(
          'task_changed',
          `The task changed after the run was authorized (version ${intent.task_version}, now ${task.version}). Authorize it again.`,
        );
        continue;
      }
      const author = await trx
        .selectFrom('memberships')
        .select(['role', 'state'])
        .where('user_id', '=', intent.created_by)
        .executeTakeFirst();
      if (author?.state !== 'active' || !can(author.role as PrincipalRole, 'run.start')) {
        await fail(
          'author_not_allowed',
          'The person who authorized the run can no longer start runs in this organization.',
        );
        continue;
      }
      if (!INTENT_STARTABLE.includes(task.state)) {
        await fail('not_ready', `The task is ${task.state.replace('_', ' ')}, so no run started.`);
        continue;
      }
      const agent = await trx
        .selectFrom('agents')
        .selectAll()
        .where('id', '=', intent.agent_id)
        .executeTakeFirstOrThrow();
      const assessed = await this.assessRun(trx, { ...task, state: 'ready' }, agent);
      // ADR-0170: the pinned attempt, re-resolved under the task lock with the direct start's
      // checks. An unusable or changed source fails the intent; nothing else is started.
      const pin = intentPin(intent);
      if (pin) {
        const problem = await this.intentSourceProblem(trx, ctx, task, agent, assessed.tools, pin);
        if (problem) {
          await fail('source_unavailable', problem);
          continue;
        }
      }
      const blocking = assessed.reasons.find((r) => r.blocking);
      if (blocking) {
        await fail('not_ready', blocking.message);
        continue;
      }
      // ADR-0174: the publish gate chosen at authorization (false on older intents), re-checked
      // now: the repository, the workspace tools and, on a private pool, an online worker that
      // can withhold a failing publication. Without them the intent fails here, before any run
      // or dispatch; it never starts a run that could publish a failing draft.
      const onlyIfGreen = intent.publish_only_if_green === true;
      if (onlyIfGreen) {
        const problem = await this.publishGateProblem(trx, task, agent, assessed.tools);
        if (problem) {
          await fail('publish_gate_unavailable', problem);
          continue;
        }
      }
      await sql`SAVEPOINT run_intent`.execute(trx);
      try {
        await this.markReadyTx(
          trx,
          ctx,
          task,
          'ready: its dependencies cleared and a run was authorized in advance',
          { actorId: intent.created_by, meta: { runIntentId: intent.id } },
        );
        // ADR-0128: the one-repair choice made at authorization (false on older intents); the
        // run creator re-checks the repository and workspace tools now.
        const run = await this.createRun(
          trx,
          ctx,
          taskId,
          agent.id,
          { id: intent.id, authorizedBy: intent.created_by, cause },
          {
            testRepair: intent.test_repair === true,
            ...(onlyIfGreen ? { publishOnlyIfGreen: true } : {}),
            // ADR-0179: the choice made at authorization (false on older intents), pinned now.
            ...(intent.repository_change_required === true
              ? { repositoryChangeRequired: true }
              : {}),
            ...(pin ? { startFrom: pin } : {}),
          },
        );
        // In flight: still active, now bound to its run, until the dispatch settles it.
        await trx
          .updateTable('task_run_intents')
          .set({ run_id: run.id })
          .where('id', '=', intent.id)
          .where('state', '=', 'active')
          .executeTakeFirstOrThrow();
        await sql`RELEASE SAVEPOINT run_intent`.execute(trx);
        const outcome: IntentOutcome = {
          taskId,
          intentId: intent.id,
          status: 'consumed',
          runId: run.id,
          failureReason: null,
        };
        outcomes.push(outcome);
        starts.push({
          run,
          intentId: intent.id,
          taskId,
          authorizedBy: intent.created_by,
          cause,
          outcome,
        });
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        await sql`ROLLBACK TO SAVEPOINT run_intent`.execute(trx);
        // ADR-0170: a pinned source refused by the run creator fails as the source.
        await fail(
          pin && ['file_start_unavailable', 'precondition_failed'].includes(e.code)
            ? 'source_unavailable'
            : e.code === 'publish_gate_unavailable'
              ? 'publish_gate_unavailable'
              : 'not_ready',
          e.detail,
        );
      }
    }
    return { outcomes, starts };
  }

  /**
   * ADR-0174: why a run of `agent` on `task` could not withhold a failing publication now, or
   * null. The run must test and publish (a repository and workspace tools, as at a direct start,
   * ADR-0169) and, on a private pool, an online worker of the pool must be a release with the
   * feature (the lease never gives such a publish job to any other).
   */
  private async publishGateProblem(
    trx: Trx,
    task: Selectable<TasksTable>,
    agent: Selectable<AgentsTable>,
    tools: readonly string[],
  ): Promise<string | null> {
    if (!(task.repository_id && tools.some((t) => WORKSPACE_TOOLS.includes(t))))
      return 'Publishing only if the final tests pass needs a task with a repository and an AI employee with workspace tools.';
    if (!agent.worker_pool_id) return null;
    const online =
      (await onlinePoolVersions(trx, [agent.worker_pool_id])).get(agent.worker_pool_id) ?? [];
    if (online.some((v) => poolWorkerHas(v.version, 'publish_only_if_green'))) return null;
    const release = poolJobRelease(['publish_only_if_green']);
    return online.length === 0
      ? `Publishing only if the final tests pass needs an online worker of ${agent.name}’s private worker pool (${release} or later), and none has been seen recently.`
      : `Publishing only if the final tests pass needs a worker of ${agent.name}’s private worker pool that can withhold a failing publication (${release} or later); running now: ${online.map((v) => v.version).join(', ')}.`;
  }

  private async failIntent(
    trx: Trx,
    ctx: Ctx,
    intentId: string,
    taskId: string,
    code: NonNullable<IntentRow['failure_code']>,
    message: string,
    runId: string | null,
    cause: Record<string, string>,
  ) {
    const failed = await trx
      .updateTable('task_run_intents')
      .set({
        state: 'failed',
        failed_at: new Date(),
        failure_code: code,
        failure_reason: message.slice(0, 2000),
      })
      .where('id', '=', intentId)
      .where('state', '=', 'active')
      .executeTakeFirst();
    if (Number(failed.numUpdatedRows) === 0) return;
    await this.audit(
      trx,
      ctx,
      'task.run_intent.failed',
      'task',
      taskId,
      { intentId, code, reason: message, ...(runId ? { runId } : {}), ...cause },
      'TaskRunIntentFailed',
      { taskId, intentId, code },
    );
  }

  /**
   * After the clearing transaction committed: dispatches each run an intent started. The
   * dispatch settles the intent from the confirmed hand-off (ADR-0065): consumed with its run
   * when the workflow started, failed with the refusal's reason (the run records
   * dispatch_failed and the task is ready again) when it was refused. An ambiguous hand-off
   * leaves the intent in flight for the dispatch reconciler. Never throws for a dispatch
   * failure: the clearance committed and stands. Updates the outcomes it was given in place.
   */
  async settleAuthorizedStarts(ctx: Ctx, starts: readonly AuthorizedStart[]) {
    for (const s of starts) {
      try {
        const r = await this.dispatchRun(ctx, s.run.id, 'now');
        if (r.state === 'refused')
          Object.assign(s.outcome, {
            status: 'failed',
            runId: s.run.id,
            failureReason: r.error.detail,
          });
      } catch (e) {
        // The run and the clearance stand; the pending dispatch is finished by the reconciler.
        this.log.error({ err: e, intentId: s.intentId }, 'run intent not settled');
      }
    }
  }

  /** What a run was given to fix, and the rework that rejected it (ADR-0056). */
  async runReviewFeedback(
    scope: TenantScope,
    runId: string,
  ): Promise<In<typeof RunReviewFeedback>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs')
        .select(['id', 'task_id', 'feedback_transition_id'])
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!run) throw notFound();
      const load = async (
        by: 'id' | 'reviewed_run_id',
        value: string,
      ): Promise<In<typeof ReviewFeedback> | null> => {
        const t = await trx
          .selectFrom('task_transitions')
          .select(['id', 'reason', 'reviewed_run_id', 'actor_id', 'created_at'])
          .where('task_id', '=', run.task_id)
          .where('from_state', '=', 'in_review')
          .where('to_state', '=', 'ready')
          .where(by, '=', value)
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (!t) return null;
        return {
          transitionId: t.id,
          reason: t.reason,
          reviewedRunId: t.reviewed_run_id,
          reviewerId: t.actor_id,
          createdAt: iso(t.created_at),
          evidence: (await this.citations(trx, [t.id])).get(t.id) ?? [],
        };
      };
      return {
        given: run.feedback_transition_id ? await load('id', run.feedback_transition_id) : null,
        rejectedWith: await load('reviewed_run_id', runId),
      };
    });
  }

  /**
   * ADR-0107: the brief the run was queued with and how the task differs from it now. A run
   * queued before briefs were pinned reports `captured: false` and no changes.
   */
  async runBrief(scope: TenantScope, runId: string): Promise<In<typeof RunBrief>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs')
        .select(['id', 'task_id', 'created_at', 'brief_snapshot'])
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!run) throw notFound();
      const now = await sql<{
        brief: RunBriefSnapshot | null;
      }>`SELECT agent_run_brief(${run.task_id}::uuid) AS brief`.execute(trx);
      const current = now.rows[0]?.brief;
      if (!current) throw notFound();
      const pinned = run.brief_snapshot ? toBrief(run.brief_snapshot) : null;
      const gone = pinned
        ? pinned.requirements
            .map((r) => r.id)
            .filter((id) => !current.requirements.some((c) => c.id === id))
        : [];
      const statuses = new Map(
        gone.length
          ? (
              await trx
                .selectFrom('requirements')
                .select(['id', 'status'])
                .where('id', 'in', gone)
                .execute()
            ).map((r) => [r.id, r.status] as const)
          : [],
      );
      return {
        runId: run.id,
        taskId: run.task_id,
        captured: pinned !== null,
        capturedAt: pinned ? iso(run.created_at) : null,
        brief: pinned,
        current: toBrief(current),
        changes: pinned ? briefChanges(pinned, toBrief(current), (id) => statuses.get(id)) : [],
      };
    });
  }

  // ------------------------------------------------------------------ dispatch (ADR-0065)
  /** After commit: hand the run to the durable workflow. A refusal is recorded and thrown. */
  async dispatch(scope: TenantScope, run: In<typeof AgentRun>) {
    const correlationId = run.correlationId ?? randomUUID();
    const r = await this.dispatchRun({ scope, correlationId }, run.id, 'now');
    if (r.state === 'refused') throw r.error;
  }

  /**
   * Hands a committed run to its workflow `agent-run-<id>` and settles its dispatch record
   * (ADR-0065). The after-commit path (`now`) and the reconciler (`recover`) share it:
   *
   * - the record is no longer pending: someone settled it first; nothing to do;
   * - the run is no longer queued: a workflow took it (the worker moved it on) or it ended, so
   *   the record settles from the run (refused only when the run records dispatch_failed);
   * - cancel was requested before any workflow took it: a missing workflow ends the run
   *   cancelled, an existing one is cancelled again and the record settles started;
   * - a private pool that is offline refuses the run (RUN-012);
   * - otherwise the workflow is started with duplicate ids rejected: started, or "already
   *   started" (the other dispatcher won, or Temporal accepted before a crash), is success.
   *   A definitive refusal (invalid request, missing namespace, permission, precondition, and
   *   on the `now` path an execution service that could not be reached at all) fails the run
   *   `dispatch_failed`; anything else — a timeout, a dropped connection — may have been
   *   accepted, so the record stays pending and is retried later with the same workflow id.
   */
  async dispatchRun(ctx: Ctx, runId: string, mode: 'now' | 'recover'): Promise<DispatchResult> {
    const { rec, run } = await withTenantTx(this.db, ctx.scope, async (trx) => ({
      rec: await trx
        .selectFrom('run_dispatches')
        .selectAll()
        .where('run_id', '=', runId)
        .executeTakeFirst(),
      run: await trx
        .selectFrom('agent_runs')
        .selectAll()
        .where('id', '=', runId)
        .executeTakeFirst(),
    }));
    if (!run) throw notFound();
    // Runs from before 0051 have no record: they were dispatched (or failed) without one.
    if (!rec || rec.state !== 'pending') return { state: 'settled' };
    if (run.state !== 'queued')
      return this.settleDispatch(
        ctx,
        rec,
        run.outcome === 'dispatch_failed'
          ? { state: 'refused', reason: run.failure_reason ?? 'The run was not started.' }
          : { state: 'started' },
        mode,
      );
    const handle = this.temporal.workflow.getHandle(rec.workflow_id);
    if (run.cancel_requested_at) {
      try {
        await handle.describe();
      } catch (e) {
        if (e instanceof WorkflowNotFoundError)
          return this.settleDispatch(
            ctx,
            rec,
            {
              state: 'refused',
              reason: 'The run was cancelled before the execution service started it.',
              end: { state: 'cancelled', outcome: 'cancelled', event: 'RUN_CANCELLED' },
            },
            mode,
          );
        return this.deferDispatch(ctx, rec, e);
      }
      try {
        await handle.cancel();
      } catch (e) {
        if (!(e instanceof WorkflowNotFoundError)) return this.deferDispatch(ctx, rec, e);
      }
      return this.settleDispatch(ctx, rec, { state: 'started' }, mode);
    }
    if (run.worker_pool_id) {
      const offline = await this.poolOffline(ctx.scope, run.worker_pool_id);
      if (offline)
        return this.settleDispatch(
          ctx,
          rec,
          {
            state: 'refused',
            reason: offline,
            error: new DomainError(
              'pool_offline',
              `The agent's private worker pool is offline (no heartbeat in the last 2 minutes). Run ${run.id} was not started (dispatch_failed) and the task is ready again.`,
            ),
            end: { state: 'failed', outcome: 'dispatch_failed', event: 'RUN_FAILED' },
          },
          mode,
        );
    }
    const token = signEnvelope(
      {
        runId: run.id,
        tenantId: ctx.scope.tenantId,
        exp: Math.floor(Date.now() / 1000) + run.limits.maxDurationSeconds + 3600,
      },
      this.env.WORKER_ENVELOPE_KEY,
    );
    try {
      // The persisted route decides the queue (ADR-0081): a recovered or retried dispatch of a
      // ledger run never reaches a worker without the spend ledger; an older run stays on the
      // queue it was created for.
      await this.temporal.workflow.start('agentRun', {
        taskQueue: taskQueueFor(run.execution_route, {
          base: this.env.TEMPORAL_TASK_QUEUE,
          ledger: this.env.SPEND_LEDGER_TASK_QUEUE,
        }),
        workflowId: rec.workflow_id,
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        args: [token],
        workflowExecutionTimeout: `${run.limits.maxDurationSeconds + 600} seconds`,
      });
    } catch (e) {
      if (!(e instanceof WorkflowExecutionAlreadyStartedError)) {
        const kind = startFailure(e);
        if (kind === 'ambiguous' || (kind === 'unreachable' && mode === 'recover'))
          return this.deferDispatch(ctx, rec, e);
        this.log.error({ err: e, runId: run.id }, 'workflow dispatch refused');
        return this.settleDispatch(
          ctx,
          rec,
          {
            state: 'refused',
            reason: 'The run could not be handed to the execution service.',
            error: new DomainError(
              'not_ready',
              'The execution service is unavailable. The run was not started and the task is ready again.',
            ),
            end: { state: 'failed', outcome: 'dispatch_failed', event: 'RUN_FAILED' },
          },
          mode,
        );
      }
    }
    return this.settleDispatch(ctx, rec, { state: 'started' }, mode);
  }

  /**
   * Settles a pending dispatch once (the record row is locked and must still be pending), and
   * with it the run intent the run was started on: consumed when started, failed with the
   * reason when refused. A refusal that ends the run does so only while it is still queued, and
   * only then moves the task (whose running state is that run's: one live run per task) back
   * to ready, so a later run is never reset.
   */
  private async settleDispatch(
    ctx: Ctx,
    rec: {
      run_id: string;
      intent_id: string | null;
      task_id: string;
      cause: Record<string, string>;
    },
    v:
      | { state: 'started' }
      | {
          state: 'refused';
          reason: string;
          error?: DomainError;
          end?: {
            state: 'failed' | 'cancelled';
            outcome: 'dispatch_failed' | 'cancelled';
            event: 'RUN_FAILED' | 'RUN_CANCELLED';
          };
        },
    mode: 'now' | 'recover',
  ): Promise<DispatchResult> {
    const settled = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await trx
        .selectFrom('run_dispatches')
        .select(['state'])
        .where('run_id', '=', rec.run_id)
        .forUpdate()
        .executeTakeFirst();
      if (cur?.state !== 'pending') return false;
      if (v.state === 'refused' && v.end) {
        const ended = await trx
          .updateTable('agent_runs')
          .set({
            state: v.end.state,
            outcome: v.end.outcome,
            failure_reason: v.end.state === 'failed' ? v.reason : null,
            ended_at: new Date(),
          })
          .where('id', '=', rec.run_id)
          .where('state', '=', 'queued')
          .returning(['company_id', 'task_id', 'agent_id'])
          .executeTakeFirst();
        if (ended) {
          await trx
            .insertInto('run_events')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: ended.company_id,
              run_id: rec.run_id,
              seq: 1,
              type: v.end.event,
              payload: JSON.stringify({ outcome: v.end.outcome, reason: v.reason }),
            })
            .execute();
          const moved = await trx
            .updateTable('tasks')
            .set({ state: 'ready' })
            .where('id', '=', ended.task_id)
            .where('state', '=', 'running')
            .executeTakeFirst();
          if (Number(moved.numUpdatedRows) > 0)
            await trx
              .insertInto('task_transitions')
              .values({
                tenant_id: ctx.scope.tenantId,
                company_id: ended.company_id,
                task_id: ended.task_id,
                from_state: 'running',
                to_state: 'ready',
                actor_type: ctx.actorType ?? 'human',
                actor_id: ctx.scope.userId,
                reason: `run ${v.end.outcome.replace('_', ' ')}: ${v.reason}`.slice(0, 2000),
                run_id: rec.run_id,
                correlation_id: ctx.correlationId,
              })
              .execute();
        }
      }
      await trx
        .updateTable('run_dispatches')
        .set({
          state: v.state,
          settled_at: new Date(),
          ...(v.state === 'refused' ? { last_error: v.reason.slice(0, 2000) } : {}),
        })
        .where('run_id', '=', rec.run_id)
        .where('state', '=', 'pending')
        .executeTakeFirstOrThrow();
      // A normal hand-off is on record as agent_run.queued; a recovery or refusal is audited.
      if (v.state === 'refused' || mode === 'recover')
        await this.audit(
          trx,
          ctx,
          v.state === 'started' ? 'agent_run.dispatch_recovered' : 'agent_run.dispatch_refused',
          'agent_run',
          rec.run_id,
          v.state === 'started' ? { mode } : { reason: v.reason, mode },
          v.state === 'started' ? 'AgentRunDispatchRecovered' : 'AgentRunDispatchRefused',
          { runId: rec.run_id, taskId: rec.task_id },
        );
      if (!rec.intent_id) return true;
      if (v.state === 'refused') {
        await this.failIntent(
          trx,
          ctx,
          rec.intent_id,
          rec.task_id,
          'not_ready',
          v.error?.detail ?? v.reason,
          rec.run_id,
          rec.cause,
        );
        return true;
      }
      const consumed = await trx
        .updateTable('task_run_intents')
        .set({ state: 'consumed', consumed_at: new Date() })
        .where('id', '=', rec.intent_id)
        .where('state', '=', 'active')
        .returning(['created_by'])
        .executeTakeFirst();
      if (consumed)
        await this.audit(
          trx,
          ctx,
          'task.run_intent.consumed',
          'task',
          rec.task_id,
          {
            intentId: rec.intent_id,
            runId: rec.run_id,
            authorizedBy: consumed.created_by,
            ...rec.cause,
          },
          'TaskRunIntentConsumed',
          { taskId: rec.task_id, intentId: rec.intent_id, runId: rec.run_id },
        );
      return true;
    });
    if (!settled) return { state: 'settled' };
    if (v.state === 'started') return { state: 'started' };
    return {
      state: 'refused',
      error: v.error ?? new DomainError('not_ready', `${v.reason} The task is ready again.`),
    };
  }

  /** An ambiguous hand-off: the record stays pending and is retried later, backing off. */
  private async deferDispatch(
    ctx: Ctx,
    rec: { run_id: string; attempts: number },
    e: unknown,
  ): Promise<DispatchResult> {
    this.log.warn({ err: e, runId: rec.run_id }, 'workflow dispatch inconclusive; retried later');
    const backoff = Math.min(30 * 2 ** rec.attempts, 600);
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 2000) || 'unknown error';
    await withTenantTx(this.db, ctx.scope, (trx) =>
      trx
        .updateTable('run_dispatches')
        .set({
          attempts: sql<number>`attempts + 1`,
          last_error: message,
          due_at: sql<Date>`now() + make_interval(secs => ${backoff})`,
        })
        .where('run_id', '=', rec.run_id)
        .where('state', '=', 'pending')
        .execute(),
    );
    return { state: 'pending' };
  }

  /**
   * RUN-012: a pool that has not sent a heartbeat for POOL_OFFLINE_AFTER_SECONDS (or was revoked
   * since) gets no work: returns the reason the run is not started, or null when online.
   */
  private async poolOffline(scope: TenantScope, poolId: string): Promise<string | null> {
    const pool = await withTenantTx(this.db, scope, (trx) =>
      trx
        .selectFrom('worker_pools')
        .select([
          'name',
          'status',
          'last_seen_at',
          sql<boolean>`coalesce(last_seen_at > now() - make_interval(secs => ${POOL_OFFLINE_AFTER_SECONDS}), false)`.as(
            'online',
          ),
        ])
        .where('id', '=', poolId)
        .executeTakeFirst(),
    );
    if (pool?.status === 'active' && pool.online) return null;
    return `pool_offline: the private worker pool ${pool?.name ?? ''} ${
      pool?.status === 'revoked'
        ? 'was revoked'
        : pool?.last_seen_at
          ? `was last seen at ${pool.last_seen_at.toISOString()}`
          : 'has never connected'
    }; the run was not started.`;
  }

  async getRun(scope: TenantScope, id: string) {
    const r = await withTenantTx(this.db, scope, (trx) =>
      this.runs(trx).where('r.id', '=', id).executeTakeFirst(),
    );
    if (!r) throw notFound();
    return toRun(r as RunRow);
  }

  /**
   * Requests cancellation (ADR-0092): the request commits first, then it is delivered to the
   * run's own workflow. Delivery never fails the request: a Temporal outage or an API that stops
   * right after the commit leaves the delivery pending for the cancellation reconciler, and the
   * effect fence already refuses the run's next model call, pool job, tool effect and
   * publication. The workflow records RUN_CANCELLED and returns the task to ready.
   */
  async cancelRun(ctx: Ctx, id: string) {
    await this.requestCancellation(ctx, id);
    await this.deliverCancellation(ctx, id, 'now').catch((e: unknown) =>
      this.log.warn({ err: e, runId: id }, 'run cancellation not delivered; retried later'),
    );
    return this.getRun(ctx.scope, id);
  }

  /**
   * The committed half of a cancellation. Takes `run_effect_lock` before the run row, the same
   * lock every effect authorization takes, so whichever commits first decides (ADR-0092). A
   * repeated request on a live run changes nothing: the original actor and time stay.
   */
  async requestCancellation(ctx: Ctx, id: string): Promise<{ repeated: boolean }> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const seen = await trx
        .selectFrom('agent_runs')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!seen) throw notFound();
      await sql`SELECT run_effect_lock(${id}::uuid)`.execute(trx);
      const r = await trx
        .selectFrom('agent_runs')
        .selectAll()
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      if (r.state !== 'queued' && r.state !== 'running')
        throw new DomainError('conflict', `The run already ended (${r.state}).`);
      if (r.cancel_requested_at) return { repeated: true };
      const at = new Date();
      await trx
        .updateTable('agent_runs')
        .set({ cancel_requested_at: at, cancel_requested_by: ctx.scope.userId })
        .where('id', '=', id)
        .execute();
      await trx
        .insertInto('run_cancellations')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: r.company_id,
          run_id: id,
          workflow_id: r.workflow_id,
          requested_by: ctx.scope.userId,
          requested_at: at,
        })
        .execute();
      // A pool run's open job is cancelled with it: no pool leases it any more and a late
      // result is refused (409). ADR-0046.
      if (r.worker_pool_id)
        await trx
          .updateTable('pool_jobs')
          .set({ status: 'cancelled', lease_expires_at: null, finished_at: new Date() })
          .where('run_id', '=', id)
          .where('status', 'in', ['queued', 'leased'])
          .execute();
      await this.audit(
        trx,
        ctx,
        'agent_run.cancel_requested',
        'agent_run',
        id,
        {},
        'AgentRunCancelRequested',
        { runId: id },
      );
      return { repeated: false };
    });
  }

  /**
   * Delivers a pending cancellation to the run's workflow `agent-run-<id>` and settles it
   * (ADR-0092). Shared by the after-commit path (`now`) and the reconciler (`recover`):
   * - the record is no longer pending: settled before; nothing to do;
   * - the run already ended: `run_ended`;
   * - the run's own dispatch is still pending: the dispatch delivers it (a missing workflow ends
   *   the run cancelled, ADR-0065), so this record waits and is retried;
   * - Temporal accepted the cancel request: `delivered` (Temporal keeps it in the history);
   * - the workflow no longer exists: `workflow_closed` (an ended workflow without an outcome is
   *   the outcome reconciler's, ADR-0093);
   * - anything else (an outage, a timeout): pending, retried after a backoff.
   */
  async deliverCancellation(
    ctx: Ctx,
    runId: string,
    mode: 'now' | 'recover',
  ): Promise<'delivered' | 'run_ended' | 'workflow_closed' | 'pending' | 'settled'> {
    const found = await withTenantTx(this.db, ctx.scope, async (trx) => ({
      rec: await trx
        .selectFrom('run_cancellations')
        .selectAll()
        .where('run_id', '=', runId)
        .executeTakeFirst(),
      run: await trx
        .selectFrom('agent_runs')
        .select(['state'])
        .where('id', '=', runId)
        .executeTakeFirst(),
      dispatch: await trx
        .selectFrom('run_dispatches')
        .select(['state'])
        .where('run_id', '=', runId)
        .executeTakeFirst(),
    }));
    const { rec, run } = found;
    if (!rec || !run || rec.state !== 'pending') return 'settled';
    if (run.state !== 'queued' && run.state !== 'running')
      return this.settleCancellation(ctx, rec, 'run_ended', mode);
    if (found.dispatch?.state === 'pending')
      return this.deferCancellation(ctx, rec, 'the run is still being handed to its workflow');
    try {
      await this.temporal.workflow.getHandle(rec.workflow_id).cancel();
    } catch (e) {
      if (e instanceof WorkflowNotFoundError)
        return this.settleCancellation(ctx, rec, 'workflow_closed', mode);
      return this.deferCancellation(ctx, rec, e);
    }
    return this.settleCancellation(ctx, rec, 'delivered', mode);
  }

  private async settleCancellation(
    ctx: Ctx,
    rec: { run_id: string },
    state: 'delivered' | 'run_ended' | 'workflow_closed',
    mode: 'now' | 'recover',
  ) {
    const settled = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const row = await trx
        .updateTable('run_cancellations')
        .set({ state, settled_at: new Date() })
        .where('run_id', '=', rec.run_id)
        .where('state', '=', 'pending')
        .returning('run_id')
        .executeTakeFirst();
      if (row && mode === 'recover')
        await this.audit(
          trx,
          ctx,
          'agent_run.cancel_recovered',
          'agent_run',
          rec.run_id,
          { state },
          'AgentRunCancelRecovered',
          { runId: rec.run_id, state },
        );
      return Boolean(row);
    });
    return settled ? state : 'settled';
  }

  private async deferCancellation(
    ctx: Ctx,
    rec: { run_id: string; attempts: number },
    e: unknown,
  ): Promise<'pending'> {
    const message =
      (typeof e === 'string' ? e : e instanceof Error ? e.message : String(e)).slice(0, 2000) ||
      'unknown error';
    if (typeof e !== 'string')
      this.log.warn({ err: e, runId: rec.run_id }, 'run cancellation not delivered; retried later');
    const backoff = Math.min(15 * 2 ** rec.attempts, 300);
    await withTenantTx(this.db, ctx.scope, (trx) =>
      trx
        .updateTable('run_cancellations')
        .set({
          attempts: sql<number>`attempts + 1`,
          last_error: message,
          due_at: sql<Date>`now() + make_interval(secs => ${backoff})`,
        })
        .where('run_id', '=', rec.run_id)
        .where('state', '=', 'pending')
        .execute(),
    );
    return 'pending';
  }
  // ------------------------------------------------------------------ model endpoints (RUN-007)
  /** ALLOW_LOOPBACK_MODEL_ENDPOINTS (ADR-0034): off in production unless enabled. */
  private assertEndpointUrl(baseUrl: string) {
    // Decided from the RAW environment at startup: the schema's NODE_ENV default must not
    // enable loopback endpoints on a deployment that left NODE_ENV unset.
    if (isLoopbackEndpointUrl(baseUrl) && !this.env.LOOPBACK_MODELS)
      throw endpointRejected('Loopback model endpoints are disabled on this deployment.');
  }

  async createEndpoint(
    trx: Trx,
    ctx: Ctx,
    companyId: string,
    input: In<typeof ModelEndpointCreate>,
  ) {
    await this.company(trx, companyId);
    // Its own env namespace, operator-shared refs, or an active vault: secret of this company.
    await this.secrets.assertUsable(trx, ctx.scope.tenantId, companyId, [
      ['credentialRef', input.credentialRef],
    ]);
    this.assertEndpointUrl(input.baseUrl);
    let row: Selectable<ModelEndpointsTable>;
    try {
      row = await trx
        .insertInto('model_endpoints')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          alias: input.alias,
          base_url: input.baseUrl,
          credential_ref: input.credentialRef,
          price_per_1k_prompt_micros: input.pricePer1kPromptMicros,
          price_per_1k_completion_micros: input.pricePer1kCompletionMicros,
          store_completions: input.storeCompletions,
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError(
          'conflict',
          'A model endpoint with this alias already exists in the company.',
        );
      // Defense in depth: the database CHECK disagrees with the input rule (never a 500).
      if (isCheckViolation(e)) throw endpointRejected('The base URL is not allowed.');
      throw e;
    }
    const out = toEndpoint(row);
    await this.audit(
      trx,
      ctx,
      'model_endpoint.created',
      'model_endpoint',
      row.id,
      { ...input },
      'ModelEndpointCreated',
      { endpointId: row.id, companyId, alias: row.alias },
    );
    return out;
  }

  async listEndpoints(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      // ponytail: endpoints per company are few; unpaginated with a hard cap of 200.
      const rows = await trx
        .selectFrom('model_endpoints')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('alias')
        .limit(200)
        .execute();
      return { items: rows.map(toEndpoint) };
    });
  }

  async getEndpoint(scope: TenantScope, id: string) {
    const r = await withTenantTx(this.db, scope, (trx) =>
      trx.selectFrom('model_endpoints').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!r) throw notFound();
    return toEndpoint(r);
  }

  async updateEndpoint(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof ModelEndpointUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await trx
        .selectFrom('model_endpoints')
        .select(['id', 'version', 'company_id'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected) throw stale('model endpoint', cur.version);
      await this.secrets.assertUsable(trx, ctx.scope.tenantId, cur.company_id, [
        ['credentialRef', input.credentialRef],
      ]);
      if (input.baseUrl !== undefined) this.assertEndpointUrl(input.baseUrl);
      const changes: Partial<{
        base_url: string;
        credential_ref: string | null;
        price_per_1k_prompt_micros: number;
        price_per_1k_completion_micros: number;
        store_completions: boolean;
      }> = {};
      if (input.baseUrl !== undefined) changes.base_url = input.baseUrl;
      if (input.credentialRef !== undefined) changes.credential_ref = input.credentialRef;
      if (input.pricePer1kPromptMicros !== undefined)
        changes.price_per_1k_prompt_micros = input.pricePer1kPromptMicros;
      if (input.pricePer1kCompletionMicros !== undefined)
        changes.price_per_1k_completion_micros = input.pricePer1kCompletionMicros;
      if (input.storeCompletions !== undefined) changes.store_completions = input.storeCompletions;
      let row: Selectable<ModelEndpointsTable> | undefined;
      try {
        row = await trx
          .updateTable('model_endpoints')
          .set(changes)
          .where('id', '=', id)
          .where('version', '=', expected)
          .returningAll()
          .executeTakeFirst();
      } catch (e) {
        if (isCheckViolation(e)) throw endpointRejected('The base URL is not allowed.');
        throw e;
      }
      if (!row) throw stale('model endpoint');
      await this.audit(
        trx,
        ctx,
        'model_endpoint.updated',
        'model_endpoint',
        id,
        { changed: Object.keys(changes), ...input, fromVersion: expected, toVersion: row.version },
        'ModelEndpointUpdated',
        { endpointId: id, companyId: row.company_id, version: row.version },
      );
      return toEndpoint(row);
    });
  }
}
