import path from 'node:path';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import {
  AGENT_RUNTIME_VERSION,
  authorizeToolCall,
  callCostMicros,
  ModelError,
  modelStepSeqs,
  nextFallback,
  parseOpenAICompatibleRoute,
  stepOutputAllowance,
  systemPrompt,
  taskMessage,
  TOOL_SPECS,
  toolError,
  untrusted,
  verifyEnvelope,
  EnvelopeRejected,
  type ChatMessage,
  type ModelAdapter,
  type ModelResponse,
  type ReworkFeedback,
  type RunLimits,
  type RunUsage,
  type ToolCall,
  type ToolRefusal,
  type ToolSpec,
  type WorkspaceRead,
  POOL_MODEL_MAX_MESSAGES,
  HOSTED_MODEL_INPUT_MAX_BYTES,
  type WorkEnvelope,
  WORKSPACE_CHILDREN_GRANT,
  WORKSPACE_CHILDREN_SPEC,
  WORKSPACE_CHILDREN_TOOL,
  WORKSPACE_DELETE_GRANT,
  WORKSPACE_DELETE_SPEC,
  WORKSPACE_DELETE_TOOL,
  WORKSPACE_EDIT_GRANT,
  WORKSPACE_EDIT_SPEC,
  WORKSPACE_EDIT_TOOL,
  WORKSPACE_READ_REVISION_SPEC,
  WORKSPACE_SEARCH_GRANT,
  WORKSPACE_SEARCH_SPEC,
  WORKSPACE_SEARCH_TOOL,
  WORKSPACE_TOOLS,
  WORKSPACE_WRITE_GUARDED_SPEC,
  WRITE_PRECONDITION,
  COMPACT_RECOVERY,
  DESIGN_TOOLS,
  modelTool,
  PULL_REQUEST_TOOLS,
} from '@aicos/agent-runtime';
import {
  endRunOnce,
  searchCatalog,
  withRunTx,
  type DB,
  type RunBriefSnapshot,
  type RunEventType,
} from '@aicos/database';
import {
  DEFAULT_ALLOWED_MODEL_ROUTES,
  parseIntegrationToolId,
  toolIdFromModelName,
  toolModelName,
  POOL_JOB_ERROR_TYPES,
  POOL_JOB_MAX_BYTES,
  POOL_JOB_PICKUP_SECONDS,
  POOL_OFFLINE_AFTER_SECONDS,
  poolJobRelease,
  poolWorkerHas,
  poolWorkerLacks,
  PRIVATE_WORKER_REQUIRED,
  type PoolJobKind,
  type TestProfileSnapshot,
} from '@aicos/domain';
import { vaultSecretName, type MasterKeyring, type RepositoryService } from '@aicos/integrations';
import type { ModelRegistry } from './models.js';
import { resolveInTx } from './vault.js';
import { keyRotation, loadKeyGroup, type KeyRotation } from './key-rotation.js';
import {
  artifactText,
  assertContinuationRepository,
  codingTarget,
  committedState,
  continuationPayload,
  correlationOf,
  prepareWorkspace,
  publishChanges,
  recordedWrites,
  repairRequested,
  repairSummary,
  withheldAt,
  runContinuation,
  runTestProfile,
  storeArtifact,
  submitDesignConcept,
  ToolInputError,
  workspaceTool,
  type CodingTarget,
  type PreparedContinuation,
} from './coding.js';
import {
  changeMissingAt,
  recordChangeMissing,
  unchangedOutcome,
  type Unchanged,
} from './required-change.js';
import { KNOWLEDGE_SEARCH_TOOL, knowledgeSearchTool } from './knowledge-receipts.js';
import {
  firstIssue,
  publicationProblem,
  POOL_OUTPUT_ALLOWANCE_FIELD,
  POOL_PUBLISH_FILES_FIELD,
  POOL_READ_REVISION_FIELD,
  POOL_READ_WINDOW_FIELD,
  POOL_WORKSPACE_RECOVERY_FIELD,
  POOL_WRITE_GUARD_FIELD,
  POOL_WORKSPACE_DELETE_TOOL,
  POOL_WORKSPACE_STATE_FIELD,
  PoolModelOutcome,
  PoolPrepared,
  PoolPublished,
  PoolWorkspaceToolResult,
  repairableFailure,
  repairMessage,
  withheldReason,
  testLog,
  testReport,
  unsupportedLog,
  type PoolModelInput,
  type PoolPrepareInput,
  type PoolPublishInput,
  type PoolRepo,
} from './pool-contract.js';
import { poolReadyDespiteTests } from './pool-discrepancy.js';
import { finalFiles, listingDir, opSha, pageProblem, writtenFiles } from './working-copy.js';
import { deleteHolds, deleteRequest } from './workspace-delete.js';
import { guardHolds, writeGuardRequest, type WriteGuard } from './workspace-write-guard.js';
import {
  decodeReadCursor,
  isBoundedRead,
  readPath,
  readRequest,
  windowEvent,
  windowProblem,
} from './read-window.js';
import { readIdentity } from './read-identity.js';
import { MAX_FILE_BYTES, WorkspacePathError } from './workspace.js';
import { applyEdit, editRequest, fileRevision } from './workspace-edit.js';
import {
  decodeSearchCursor,
  searchEvent,
  searchProblem,
  searchRequest,
} from './workspace-search.js';
import {
  childrenEvent,
  childrenProblem,
  childrenRequest,
  decodeChildrenCursor,
} from './workspace-children.js';
import {
  poolCompactRecovery,
  poolPublication,
  privateDeleteRefusal,
  privateEditBound,
  privateWriteRefusal,
} from './publication-limit.js';
import { argumentsDigest, REFUSABLE_TOOLS, workspaceRefusal } from './tool-refusal.js';
import { baselinePayload, runBaselinePin } from './baseline-pin.js';
import { fileStartNotice, inheritedWrites } from './file-start.js';
import { poolPickupFailure } from './pool-wait.js';
import { conflictMessage, runBranch, workspaceRevision } from './publication.js';
import { requestPullRequestMerge } from './approvals.js';
import {
  authorizedChat,
  closeRunHolds,
  isSpendRefusal,
  keepAmbiguous,
  refusalFailure,
  reserveCall,
  settleCall,
} from './spend.js';
import { integrationCatalog, runIntegrationTool } from './integration-tools.js';
import {
  authorizeEffect,
  boundedTimeout,
  cancelRequested,
  deadlinePassed,
  fenced,
  remainingMs,
  RUN_DEADLINE_PASSED,
} from './run-fence.js';

export type Outcome = 'completed_unverified' | 'failed' | 'cancelled' | 'budget_exhausted';

export interface RunContext {
  terminal: boolean;
  limits: RunLimits;
  tools: ToolSpec[];
  effectiveTools: string[];
  messages: ChatMessage[];
  /** Ordered route candidates recorded on the run (RUN-008). */
  modelRoutes: string[];
  nextSeq: number;
  /** True when the task changes a repository: the workflow prepares a working copy and publishes a PR. */
  coding: boolean;
  taskTitle: string;
  /**
   * Private worker pool of the run (RUN-012): model, workspace and sandbox work is handed to the
   * pool as pool jobs (ADR-0046); database activities stay on the platform worker. Absent for
   * platform runs (and on runs started before pools existed).
   */
  pool?: { taskQueue: string; workspaceTools: string[] } | null;
  /**
   * The run's absolute deadline (epoch ms; started_at + maxDurationSeconds, ADR-0092), fixed by
   * the database when the run started. Absent on runs whose start was recorded before 0079.
   */
  deadlineAt?: number | null;
  /**
   * ADR-0122: the run-start choice of one repair for a failing final test (pinned on the run).
   * Absent on runs started before it.
   */
  testRepair?: boolean;
  /**
   * ADR-0179: the run-start choice that the run must leave a net repository change before
   * review (pinned on the run; coding runs only). Absent on runs started before it.
   */
  requireChange?: boolean;
}

/** Endpoint coordinates sent to a pool: the credential by reference name only. */
type PoolEndpoint = PoolModelInput['endpoint'];

interface Decided {
  companyId: string;
  next?: PoolStepNext;
  fail?: ApplicationFailure;
  stat?: { ok: boolean; costMicros?: number; error?: string };
}

/**
 * ADR-0122: what a publication attempt produced: the pull request, a repair the workflow returns
 * to the run (nothing published), or null (nothing changed). A conflict is a failure.
 */
export type PublishOutcome =
  | { url: string; number: number; testsPassed: boolean | null }
  | { repair: { message: string } }
  /** ADR-0169: the final tests did not pass; nothing was written to the repository. */
  | { withheld: { reason: string } }
  /** ADR-0179: the run must change the repository and its final files change nothing. */
  | { unchanged: Unchanged }
  | null;

export const PUBLICATION_CONFLICT = 'PublicationConflict';
const publicationConflict = (message: string) =>
  ApplicationFailure.nonRetryable(
    `publication_conflict: ${message}; nothing was recorded as published. The branch and pull request are shown with the run.`,
    PUBLICATION_CONFLICT,
  );

/** What the workflow does next after a pool model call was recorded. */
export type PoolStepNext =
  | { done: StepResult }
  | { retry: string }
  | { fallback: { route: string; routeIndex: number; endpoint: PoolEndpoint } };

export interface Deps {
  db: Kysely<DB>;
  envelopeKey: string;
  /** Resolves a model route recorded on the run (and its company endpoint) to an adapter. */
  modelFor: ModelRegistry;
  log: Logger;
  /** WORKER_POOLS_ENABLED (ADR-0035); default on (development and tests). */
  poolsEnabled?: boolean;
  /** ALLOW_LOOPBACK_INTEGRATION_TARGETS (ADR-0036); default off. */
  loopbackIntegrations?: boolean;
  /** SECRET_STORE_MASTER_KEY_REF (ADR-0047); absent/null: vault: references are refused. */
  secretKeyring?: MasterKeyring | null;
  /**
   * How long a pool job may wait for a pool worker to lease it before the step fails with
   * pool_offline (ADR-0046). Default POOL_JOB_PICKUP_SECONDS; shorter only in tests.
   */
  poolPickupSeconds?: number;
  /** Deadline of one model call (default 150 s); shorter only in tests. */
  modelTimeoutMs?: number;
  /** Repository adapter for a resolved token; GitHub by default (tests use a local stand-in). */
  repoFor?: (token: string) => RepositoryService;
  /**
   * ADR-0136: the size a private run's publication and rebuild must fit when a write is
   * accepted. Default (and at most) POOL_JOB_MAX_BYTES; smaller only in tests, where the
   * conversation would otherwise reach the model-step job limit first.
   */
  poolWriteLimitBytes?: number;
}

const PREVIEW = 500;
const preview = (s: string) => (s.length > PREVIEW ? `${s.slice(0, PREVIEW)}…` : s);

function envelope(token: string, key: string): WorkEnvelope {
  try {
    return verifyEnvelope(token, key);
  } catch (e) {
    // A forged, expired or tampered envelope must never be retried into success.
    if (e instanceof EnvelopeRejected)
      throw ApplicationFailure.nonRetryable(
        `work envelope rejected: ${e.message}`,
        'EnvelopeRejected',
      );
    throw e;
  }
}

/** Idempotent: a retried activity re-inserting the same (run, seq) is a no-op. */
async function emit(
  trx: Transaction<DB>,
  env: WorkEnvelope,
  companyId: string,
  seq: number,
  type: RunEventType,
  payload: Record<string, unknown> = {},
) {
  await trx
    .insertInto('run_events')
    .values({
      tenant_id: env.tenantId,
      company_id: companyId,
      run_id: env.runId,
      seq,
      type,
      payload: JSON.stringify(payload),
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'run_id', 'seq']).doNothing())
    .execute();
}

/** The live task title (runs queued before the brief snapshot). */
async function taskTitleOf(trx: Transaction<DB>, taskId: string): Promise<string> {
  const t = await trx
    .selectFrom('tasks')
    .select('title')
    .where('id', '=', taskId)
    .executeTakeFirst();
  return t?.title ?? '';
}

async function runRow(trx: Transaction<DB>, env: WorkEnvelope) {
  const r = await trx
    .selectFrom('agent_runs')
    .selectAll()
    .where('id', '=', env.runId)
    .executeTakeFirst();
  // RLS hides every other run, so "not found" also covers an envelope for a run in another tenant.
  if (!r) throw ApplicationFailure.nonRetryable('run not found for this envelope', 'RunNotFound');
  return r;
}

/**
 * ADR-0102: the employee identity and instructions the run was authorized with. A run queued
 * since migration 0089 carries them pinned (the database checked them against the recorded
 * version and digest). An older queued run has none: it may use the live employee only while
 * that row is still the recorded version with the recorded digest; otherwise it is refused here,
 * before any model call, tool effect or charge, with a reason that says what to do.
 */
export async function authorizedPersona(
  trx: Transaction<DB>,
  run: {
    agent_id: string;
    agent_version: number;
    instructions_digest: string;
    agent_name_snapshot: string | null;
    role_title_snapshot: string | null;
    instructions_snapshot: string | null;
  },
): Promise<{ name: string; roleTitle: string; instructions: string }> {
  if (
    run.agent_name_snapshot !== null &&
    run.role_title_snapshot !== null &&
    run.instructions_snapshot !== null
  )
    return {
      name: run.agent_name_snapshot,
      roleTitle: run.role_title_snapshot,
      instructions: run.instructions_snapshot,
    };
  const agent = await trx
    .selectFrom('agents')
    .select(['name', 'role_title', 'instructions', 'version', 'instructions_digest'])
    .where('id', '=', run.agent_id)
    .executeTakeFirst();
  if (
    !agent ||
    agent.version !== run.agent_version ||
    agent.instructions_digest !== run.instructions_digest
  )
    throw ApplicationFailure.nonRetryable(
      `instructions_changed: the AI employee was ${agent ? `edited (now version ${agent.version})` : 'removed'} after this run was queued with version ${run.agent_version} (${run.instructions_digest.slice(0, 19)}…), and the run did not keep a copy of those instructions; nothing was sent to a model. Start a new run to use the employee's current instructions.`,
      'InstructionsChanged',
    );
  return { name: agent.name, roleTitle: agent.role_title, instructions: agent.instructions };
}

/**
 * ADR-0107: the task brief the run was authorized with. A run queued since migration 0093 has it
 * pinned (the database checked it against the task at that moment): title, description, ordered
 * criteria, tracker provenance and the agreed requirements linked to the task. An older run never
 * captured one; it keeps its historical behaviour and reads the live task, without requirements.
 */
export async function authorizedBrief(
  trx: Transaction<DB>,
  run: { brief_snapshot: RunBriefSnapshot | null },
  task: { id: string; title: string; description: string; acceptance_criteria: string[] | null },
): Promise<RunBriefSnapshot> {
  if (run.brief_snapshot) return run.brief_snapshot;
  const trackerText = Boolean(
    await trx
      .selectFrom('tracker_links')
      .select('id')
      .where('task_id', '=', task.id)
      .where('tracker_text_at', 'is not', null)
      .executeTakeFirst(),
  );
  return {
    title: task.title,
    description: task.description,
    acceptanceCriteria: task.acceptance_criteria ?? [],
    trackerText,
    requirements: [],
  };
}

/**
 * The rework feedback the run snapshotted when it was queued (ADR-0056). RLS lets the worker read
 * only that one transition and its citations; the text goes to the model as untrusted data.
 */
export async function reworkFeedback(
  trx: Transaction<DB>,
  transitionId: string | null,
): Promise<ReworkFeedback | null> {
  if (!transitionId) return null;
  const t = await trx
    .selectFrom('task_transitions')
    .select(['reason', 'created_at'])
    .where('id', '=', transitionId)
    .executeTakeFirst();
  if (!t) return null;
  const evidence = await trx
    .selectFrom('task_transition_evidence')
    .select(['evidence_type', 'origin', 'artifact_uri', 'summary'])
    .where('transition_id', '=', transitionId)
    .orderBy('created_at')
    .orderBy('evidence_id')
    .execute();
  return {
    reason: t.reason,
    reviewedAt: t.created_at.toISOString(),
    evidence: evidence.map((e) => ({
      evidenceType: e.evidence_type,
      origin: e.origin,
      artifactUri: e.artifact_uri,
      summary: e.summary,
    })),
  };
}

/** Model step result: the response plus which route served it and what it cost. */
export interface StepResult extends ModelResponse {
  routeIndex: number;
  costMicros: number;
}

const poolFailure = (message: string) =>
  ApplicationFailure.nonRetryable(message, 'PoolResultInvalid');

/**
 * A run on a private pool may use only that pool while it is active and of the run's company
 * (revocation takes effect at the next plan or record step). With pools disabled a
 * pool run is refused; it never moves to the platform worker instead.
 */
export async function poolOf(
  trx: Transaction<DB>,
  deps: Deps,
  run: { worker_pool_id: string | null; company_id: string },
) {
  if (!run.worker_pool_id) return null;
  if (deps.poolsEnabled === false)
    throw ApplicationFailure.nonRetryable(
      'private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true)',
      'PoolUnavailable',
    );
  const pool = await trx
    .selectFrom('worker_pools')
    .select(['task_queue', 'status', 'company_id'])
    .where('id', '=', run.worker_pool_id)
    .executeTakeFirst();
  if (!pool || pool.status !== 'active' || pool.company_id !== run.company_id)
    throw ApplicationFailure.nonRetryable(
      "the run's private worker pool was revoked",
      'PoolUnavailable',
    );
  return pool;
}

/**
 * ADR-0147: the workspace operations a run's executor runs (the targeted edit included).
 * ADR-0151: and the literal search. ADR-0156: and a directory's immediate entries.
 */
const WORKSPACE_OPS = [
  ...WORKSPACE_TOOLS,
  WORKSPACE_EDIT_TOOL,
  WORKSPACE_SEARCH_TOOL,
  WORKSPACE_CHILDREN_TOOL,
  // ADR-0164: and a revision-checked deletion.
  WORKSPACE_DELETE_TOOL,
];
/**
 * ADR-0147: the grant a tool call is authorized by (the edit: the write grant).
 * ADR-0151: the search: the read grant. ADR-0156: a directory's entries: the read grant.
 */
const grantOf = (name: string) =>
  name === WORKSPACE_EDIT_TOOL
    ? WORKSPACE_EDIT_GRANT
    : name === WORKSPACE_SEARCH_TOOL
      ? WORKSPACE_SEARCH_GRANT
      : name === WORKSPACE_CHILDREN_TOOL
        ? WORKSPACE_CHILDREN_GRANT
        : name === WORKSPACE_DELETE_TOOL
          ? WORKSPACE_DELETE_GRANT
          : name;
/** ADR-0151: RUN_STARTED `offeredFeatures`: a bounded read may ask for the file's revision. */
const PAGE_REVISION = 'read_revision';

/**
 * ADR-0147: the pool features (of `workspace_edit`, ADR-0151: `workspace_search`,
 * `read_revision`) a worker of the run's pool implements (a recognized release with the
 * feature) and reported within the online window.
 */
async function poolOffers(
  trx: Transaction<DB>,
  poolId: string,
): Promise<
  (
    f:
      | 'workspace_edit'
      | 'workspace_search'
      | 'read_revision'
      | 'workspace_children'
      | 'write_precondition'
      | 'compact_recovery'
      | 'workspace_delete'
      | 'publish_only_if_green'
      | 'require_change',
  ) => boolean
> {
  const online = await trx
    .selectFrom('worker_pool_versions')
    .select('version')
    .where('pool_id', '=', poolId)
    .where(
      'last_seen_at',
      '>',
      sql<Date>`now() - make_interval(secs => ${POOL_OFFLINE_AFTER_SECONDS})`,
    )
    .execute();
  return (f) => online.some((v) => poolWorkerHas(v.version, f));
}

/** ADR-0147/0151: what the run offers beyond its grants, as recorded when it started. */
async function runOffers(
  trx: Transaction<DB>,
  env: WorkEnvelope,
): Promise<{ tools: string[]; features: string[] }> {
  const started = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('seq', '=', 1)
    .where('type', '=', 'RUN_STARTED')
    .executeTakeFirst();
  const p = started?.payload as { offeredTools?: unknown; offeredFeatures?: unknown } | undefined;
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  return { tools: strings(p?.offeredTools), features: strings(p?.offeredFeatures) };
}

/** ADR-0147: the run offers workspace_edit, as recorded when it started (RUN_STARTED). */
async function editOffered(trx: Transaction<DB>, env: WorkEnvelope): Promise<boolean> {
  return (await runOffers(trx, env)).tools.includes(WORKSPACE_EDIT_TOOL);
}

/** Endpoint row for an `openai-compatible:` route as a pool receives it (no secret values). */
/**
 * ADR-0137: the structured refusal of a deterministic workspace call, keyed over the operation,
 * its arguments, the refusal and the run's committed workspace state (unknown state: none).
 */
async function refusalOf(
  trx: Transaction<DB>,
  env: WorkEnvelope,
  name: string,
  args: Record<string, unknown>,
  message: string,
): Promise<ToolRefusal | undefined> {
  if (!REFUSABLE_TOOLS.includes(name)) return undefined;
  let state: string | null;
  try {
    state = await committedState(trx, env);
  } catch {
    return undefined;
  }
  return workspaceRefusal(name, args, message, state);
}

/** ADR-0147: the recorded counts and bytes of a hosted step's window (whole numbers only). */
function windowRecord(w: Record<string, unknown>): Record<string, number> {
  const n = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);
  const sent = n(w.messages);
  const bytes = n(w.bytes);
  return {
    messagesSent: sent,
    messagesTotal: n(w.fullMessages),
    bytesSent: bytes,
    bytesTotal: n(w.fullBytes),
    bytesOmitted: Math.max(0, n(w.fullBytes) - bytes),
    shortenedTurns: n(w.shortenedTurns),
    omittedTurns: n(w.omittedTurns),
    limitBytes: HOSTED_MODEL_INPUT_MAX_BYTES,
  };
}

/**
 * ADR-0137: the indispensable model-step job measured for the step's route and for its fallback
 * (the next route, when it resolves), with the step's allowance: over the pool job limit or the
 * message cap, the step cannot be sent on either and is refused before any spend is held.
 */
async function indispensableOverLimit(
  trx: Transaction<DB>,
  companyId: string,
  routes: readonly string[],
  index: number,
  out: {
    tenantId: string;
    runId: string;
    route: string;
    endpoint: PoolEndpoint;
    maxOutputTokens: number;
  },
  window: { payloadBytes: number; messages: number },
): Promise<{ bytes: number; limitBytes: number; messages: number; reason: string } | null> {
  const fields = (route: string, endpoint: PoolEndpoint) =>
    Buffer.byteLength(
      JSON.stringify({
        tenantId: out.tenantId,
        runId: out.runId,
        route,
        endpoint,
        messages: [],
        tools: [],
        maxOutputTokens: out.maxOutputTokens,
      }),
    );
  let widest = fields(out.route, out.endpoint);
  const next = routes[index + 1];
  if (next) {
    try {
      widest = Math.max(widest, fields(next, await poolEndpoint(trx, companyId, next)));
    } catch {
      // A fallback that cannot be resolved is refused when it is chosen (MODEL_FAILED).
    }
  }
  const bytes = widest + Math.max(0, Math.floor(window.payloadBytes));
  const messages = Math.max(0, Math.floor(window.messages));
  if (bytes <= POOL_JOB_MAX_BYTES && messages <= POOL_MODEL_MAX_MESSAGES) return null;
  const reason =
    bytes > POOL_JOB_MAX_BYTES
      ? `model_job_too_large: the smallest conversation this model step can send (the instructions, the run brief, any repair request and the latest turn) makes the private worker job ${bytes} bytes, more than its limit of ${POOL_JOB_MAX_BYTES} bytes; nothing was sent to the model`
      : `model_job_too_large: the smallest conversation this model step can send has ${messages} messages, more than the ${POOL_MODEL_MAX_MESSAGES} one private model call carries; nothing was sent to the model`;
  return { bytes, limitBytes: POOL_JOB_MAX_BYTES, messages, reason };
}

async function poolEndpoint(
  trx: Transaction<DB>,
  companyId: string,
  route: string,
): Promise<PoolEndpoint> {
  const compatible = parseOpenAICompatibleRoute(route);
  if (!compatible) return null;
  const e = await trx
    .selectFrom('model_endpoints')
    .selectAll()
    .where('company_id', '=', companyId)
    .where('alias', '=', compatible.alias)
    .executeTakeFirst();
  if (!e)
    throw ApplicationFailure.nonRetryable(
      `model route ${route} is unavailable: no model endpoint "${compatible.alias}" is configured for this company`,
      'ModelRouteUnavailable',
    );
  return {
    alias: e.alias,
    baseUrl: e.base_url,
    credentialRef: e.credential_ref === null ? null : poolCredential(e.credential_ref),
    pricing: {
      promptPer1kMicros: e.price_per_1k_prompt_micros,
      completionPer1kMicros: e.price_per_1k_completion_micros,
    },
  };
}

/**
 * Private pools resolve credentials from their own environment (ADR-0046) and are never sent
 * secret store material: a `vault:` credential fails the run clearly instead (ADR-0047).
 */
function poolCredential(ref: string): string {
  if (vaultSecretName(ref) !== null)
    throw ApplicationFailure.nonRetryable(
      `the credential ${ref} is in the secret store, which private worker pools cannot use; give the pool an env: reference it resolves itself`,
      'SecretUnavailable',
    );
  return ref;
}

const poolRepo = (env: WorkEnvelope, t: CodingTarget): PoolRepo => ({
  tenantId: env.tenantId,
  runId: env.runId,
  owner: t.owner,
  name: t.name,
  credentialRef: poolCredential(t.credentialRef),
});

const routesOf = (run: { model_routes: string[]; model_provider: string; model_id: string }) =>
  run.model_routes.length ? run.model_routes : [`${run.model_provider}:${run.model_id}`];

/**
 * The adapter for one of the run's routes. An `openai-compatible:<alias>:<model>` route reads its
 * company endpoint through the run-bound policy (only endpoints the run's routes name). The price
 * is the endpoint's for those routes and the adapter's declared one otherwise (RUN-003).
 */
async function adapterFor(
  trx: Transaction<DB>,
  deps: Deps,
  env: WorkEnvelope,
  companyId: string,
  route: string,
): Promise<{
  adapter: ModelAdapter;
  pricing: ModelAdapter['pricing'];
  endpointVersion: number | null;
  /** ADR-0225 item 7: the endpoint's key group, rotated instead of its single credential. */
  keys?: KeyRotation;
}> {
  try {
    const compatible = parseOpenAICompatibleRoute(route);
    const e = compatible
      ? await trx
          .selectFrom('model_endpoints')
          .selectAll()
          .where('company_id', '=', companyId)
          .where('alias', '=', compatible.alias)
          .executeTakeFirst()
      : undefined;
    const endpoint = e
      ? {
          alias: e.alias,
          baseUrl: e.base_url,
          credentialRef: e.credential_ref,
          pricing: {
            promptPer1kMicros: e.price_per_1k_prompt_micros,
            completionPer1kMicros: e.price_per_1k_completion_micros,
          },
          storeCompletions: e.store_completions,
        }
      : null;
    const group = endpoint ? await loadKeyGroup(trx, companyId, route) : null;
    // Resolved per use in the run's scope, never cached (ADR-0028, ADR-0047). An endpoint with a
    // key group resolves each reference per attempt instead.
    const credential = group
      ? null
      : e?.credential_ref
        ? await resolveInTx(
            trx,
            { db: deps.db, keyring: deps.secretKeyring ?? null, log: deps.log },
            e.credential_ref,
            env.tenantId,
            companyId,
          )
        : null;
    const adapter = deps.modelFor(route, { tenantId: env.tenantId, endpoint, credential });
    return {
      adapter,
      pricing: endpoint?.pricing ?? adapter.pricing,
      endpointVersion: e?.version ?? null,
      ...(group && endpoint ? { keys: keyRotation(group, deps, env, route, endpoint) } : {}),
    };
  } catch (e) {
    throw ApplicationFailure.nonRetryable(
      `model route ${route} is unavailable: ${(e as Error).message}`,
      'ModelRouteUnavailable',
    );
  }
}

export function createActivities(deps: Deps) {
  const { db, envelopeKey } = deps;
  const pickupSeconds = deps.poolPickupSeconds ?? POOL_JOB_PICKUP_SECONDS;

  /** One row per model call for observed routing (RUN-009); never blocks the run. */
  async function recordCall(
    env: WorkEnvelope,
    companyId: string,
    route: string,
    r: { ok: boolean; latencyMs: number; costMicros: number; error?: string },
  ) {
    try {
      await withRunTx(db, env, (trx) =>
        trx
          .insertInto('model_call_stats')
          .values({
            tenant_id: env.tenantId,
            company_id: companyId,
            run_id: env.runId,
            route,
            ok: r.ok,
            latency_ms: Math.max(0, Math.round(r.latencyMs)),
            cost_micros: r.costMicros,
            error: r.ok ? null : (r.error ?? 'failed').slice(0, 200),
          })
          .execute(),
      );
    } catch (e) {
      deps.log.warn({ err: e, runId: env.runId, route }, 'model call statistics not recorded');
    }
  }

  /**
   * Private-pool calls (ADR-0069): the lease protocol may run a job more than once, so a pool
   * call has no enforceable bound. It is recorded with a zero hold and settled from the pool's
   * usage; a paid route is refused when a hard limit binds the project (MODEL_FAILED, no job).
   */
  async function reservePoolCall(
    env: WorkEnvelope,
    companyId: string,
    failedSeq: number,
    c: { key: string; seq: number; attempt: number; route: string; endpoint: PoolEndpoint },
  ) {
    const auth = await reserveCall(db, env, {
      key: c.key,
      step: String(c.seq),
      attempt: c.attempt,
      route: c.route,
      endpointVersion: null,
      pricing: c.endpoint?.pricing ?? { promptPer1kMicros: 0, completionPer1kMicros: 0 },
      adapter: null,
      request: null,
      pool: true,
    });
    if (auth.result.outcome === 'reserved' || auth.result.outcome === 'existing') return;
    const failure = refusalFailure(auth.result, c.route);
    await withRunTx(db, env, (trx) =>
      emit(trx, env, companyId, failedSeq, 'MODEL_FAILED', {
        route: c.route,
        error: failure.message,
      }),
    );
    throw failure;
  }

  return {
    /** Verifies the envelope, marks the run running, and assembles the bounded context. */
    async startRun(token: string): Promise<RunContext> {
      const env = envelope(token, envelopeKey);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const base = {
          limits: run.limits,
          effectiveTools: run.effective_tools,
          modelRoutes: routesOf(run),
        };
        if (run.state !== 'queued' && run.state !== 'running')
          return {
            ...base,
            terminal: true,
            tools: [],
            messages: [],
            nextSeq: 0,
            coding: false,
            taskTitle: '',
          };
        // ADR-0092: cancellation requested before the workflow took the run; nothing starts.
        if (run.cancel_requested_at) throw cancelRequested();
        // ADR-0102: the prompt the run was authorized with, before anything else is prepared.
        const persona = await authorizedPersona(trx, run);
        // ADR-0223: the reviewed skills pinned for this run (its active receipts), if any.
        const skills = (
          await sql<{ s: string | null }>`SELECT auth.run_skill_instructions() AS s`.execute(trx)
        ).rows[0]?.s;
        const task = await trx
          .selectFrom('tasks')
          .selectAll()
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        const coding =
          run.effective_tools.some((t) => WORKSPACE_TOOLS.includes(t)) &&
          task.repository_id !== null;
        if (coding)
          await codingTarget(
            trx,
            task.repository_id,
            run,
            {
              db: deps.db,
              keyring: deps.secretKeyring ?? null,
              log: deps.log,
            },
            deps.repoFor,
          ); // fails the run early if not verified
        const pool = await poolOf(trx, deps, run);
        // On a pool the adapter is the pool's; it is recorded when its first step completes.
        const adapterId = pool
          ? 'private-pool'
          : (await adapterFor(trx, deps, env, run.company_id, base.modelRoutes[0] ?? '')).adapter
              .id;
        let deadline = run.deadline_at;
        if (run.state === 'queued') {
          // The database fixes the deadline from started_at (0079); it never moves afterwards.
          const started = await trx
            .updateTable('agent_runs')
            .set({
              state: 'running',
              started_at: new Date(),
              adapter_id: adapterId,
              adapter_version: AGENT_RUNTIME_VERSION,
            })
            .where('id', '=', run.id)
            .returning('deadline_at')
            .executeTakeFirstOrThrow();
          deadline = started.deadline_at;
        }
        // ADR-0147: the targeted edit is offered when the write is granted and the executor
        // implements it. Decided once, when the run starts (a retried start reads the record).
        // ADR-0151: so are the literal search (the read grant) and a page's revision (with the
        // edit), each where the executor implements it.
        const has = run.worker_pool_id ? await poolOffers(trx, run.worker_pool_id) : () => true;
        // ADR-0169: a private run that publishes only if its final tests pass needs a worker of
        // its pool that can withhold the publication (the lease also never gives the publish job
        // to any other); without one it ends here, before any model call or workspace work.
        if (run.publish_only_if_green && run.worker_pool_id && !has('publish_only_if_green'))
          throw ApplicationFailure.nonRetryable(
            `publish_gate_unavailable: this run publishes only if its final tests pass, and no worker of its private pool that can withhold a failing publication (${poolJobRelease(['publish_only_if_green'])} or later) is online; nothing was started. Upgrade the private worker, or start the run without the option.`,
            'PoolWorkerOutdated',
          );
        // ADR-0179: likewise a private run that must change its repository needs a worker that
        // can report a publication that changes nothing (the lease gives the job to no other).
        if (
          run.repository_change_required &&
          run.worker_pool_id &&
          coding &&
          !has('require_change')
        )
          throw ApplicationFailure.nonRetryable(
            `repository_change_unavailable: this run must change its repository, and no worker of its private pool that can check a publication for a net change (${poolJobRelease(['require_change'])} or later) is online; nothing was started. Upgrade the private worker, or start the run without the option.`,
            'PoolWorkerOutdated',
          );
        const edit =
          coding && run.effective_tools.includes(WORKSPACE_EDIT_GRANT) && has('workspace_edit');
        const search =
          coding && run.effective_tools.includes(WORKSPACE_SEARCH_GRANT) && has('workspace_search');
        const pageRevision =
          edit && run.effective_tools.includes('workspace_read') && has('read_revision');
        // ADR-0156: and a directory's immediate entries (the read grant), likewise.
        const children =
          coding &&
          run.effective_tools.includes(WORKSPACE_CHILDREN_GRANT) &&
          has('workspace_children');
        // ADR-0164: a revision-checked deletion (the write grant), only where the executor
        // implements it and checks whole-file write preconditions (so a deleted path comes back
        // only through a deliberate create).
        const deletion =
          coding &&
          run.effective_tools.includes(WORKSPACE_DELETE_GRANT) &&
          has('write_precondition') &&
          has('workspace_delete');
        const offeredTools = [
          ...(edit ? [WORKSPACE_EDIT_TOOL] : []),
          ...(search ? [WORKSPACE_SEARCH_TOOL] : []),
          ...(children ? [WORKSPACE_CHILDREN_TOOL] : []),
          ...(deletion ? [WORKSPACE_DELETE_TOOL] : []),
        ];
        // ADR-0159: a whole-file write names its precondition (the write grant) where the
        // executor checks it, and a private copy may be rebuilt from the latest content of each
        // changed path where the pool's workers can verify such a rebuild.
        const writeGuard =
          coding && run.effective_tools.includes('workspace_write') && has('write_precondition');
        const compact = coding && run.worker_pool_id !== null && has('compact_recovery');
        const offeredFeatures = [
          ...(pageRevision ? [PAGE_REVISION] : []),
          ...(writeGuard ? [WRITE_PRECONDITION] : []),
          ...(compact ? [COMPACT_RECOVERY] : []),
        ];
        await emit(trx, env, run.company_id, 1, 'RUN_STARTED', {
          agentVersion: run.agent_version,
          modelRoute: base.modelRoutes[0],
          modelRoutes: base.modelRoutes,
          routing: run.routing,
          adapterVersion: AGENT_RUNTIME_VERSION,
          tools: run.effective_tools,
          ...(pool ? { workerPool: pool.task_queue } : {}),
          ...(offeredTools.length ? { offeredTools } : {}),
          ...(offeredFeatures.length ? { offeredFeatures } : {}),
        });
        const offers = await runOffers(trx, env);
        const offered = offers.tools.includes(WORKSPACE_EDIT_TOOL);
        const searchable = offers.tools.includes(WORKSPACE_SEARCH_TOOL);
        // Runs started before ADR-0156 recorded no such offer and keep the tools they had.
        const browsable = offers.tools.includes(WORKSPACE_CHILDREN_TOOL);
        // ADR-0164: likewise runs started before the deletion was offered.
        const deletable = offers.tools.includes(WORKSPACE_DELETE_TOOL);
        const readSpec = offers.features.includes(PAGE_REVISION)
          ? WORKSPACE_READ_REVISION_SPEC
          : null;
        // ADR-0159: runs started before it recorded no such offer and keep the plain write.
        const writeSpec = offers.features.includes(WRITE_PRECONDITION)
          ? WORKSPACE_WRITE_GUARDED_SPEC
          : null;
        const integ = await integrationCatalog(trx, run.company_id, run.effective_tools);
        // ADR-0107: the brief pinned when the run was queued (a retried start reads the same).
        const brief = await authorizedBrief(trx, run, task);
        const feedback = await reworkFeedback(trx, run.feedback_transition_id);
        return {
          ...base,
          terminal: false,
          tools: run.effective_tools.flatMap((t) => {
            const spec = TOOL_SPECS[t] ?? integ.get(t)?.spec;
            if (!spec) return [];
            if (t === WORKSPACE_SEARCH_GRANT)
              return [
                modelTool(readSpec ?? spec),
                ...(searchable ? [modelTool(WORKSPACE_SEARCH_SPEC)] : []),
                ...(browsable && t === WORKSPACE_CHILDREN_GRANT
                  ? [modelTool(WORKSPACE_CHILDREN_SPEC)]
                  : []),
              ];
            const own = t === 'workspace_write' && writeSpec ? writeSpec : spec;
            const del = deletable && t === WORKSPACE_DELETE_GRANT;
            return offered && t === WORKSPACE_EDIT_GRANT
              ? [
                  modelTool(own),
                  modelTool(WORKSPACE_EDIT_SPEC),
                  ...(del ? [modelTool(WORKSPACE_DELETE_SPEC)] : []),
                ]
              : [modelTool(own), ...(del ? [modelTool(WORKSPACE_DELETE_SPEC)] : [])];
          }),
          messages: [
            {
              role: 'system',
              content:
                systemPrompt(
                  persona,
                  run.effective_tools.flatMap((t) =>
                    offered && t === WORKSPACE_EDIT_GRANT
                      ? [
                          toolModelName(t),
                          WORKSPACE_EDIT_TOOL,
                          ...(deletable && t === WORKSPACE_DELETE_GRANT
                            ? [WORKSPACE_DELETE_TOOL]
                            : []),
                        ]
                      : deletable && t === WORKSPACE_DELETE_GRANT
                        ? [toolModelName(t), WORKSPACE_DELETE_TOOL]
                        : t === WORKSPACE_SEARCH_GRANT
                          ? [
                              toolModelName(t),
                              ...(searchable ? [WORKSPACE_SEARCH_TOOL] : []),
                              ...(browsable && t === WORKSPACE_CHILDREN_GRANT
                                ? [WORKSPACE_CHILDREN_TOOL]
                                : []),
                            ]
                          : [toolModelName(t)],
                  ),
                ) + (skills ? `\n\n${skills}` : ''),
            },
            {
              role: 'user',
              // WORK-003: text copied from a tracker issue reaches the model as untrusted data;
              // ADR-0107: so do the linked requirements, in the user message only.
              content:
                taskMessage(brief, brief.acceptanceCriteria, {
                  trackerText: brief.trackerText,
                  feedback,
                  requirements: brief.requirements,
                }) + (await fileStartNotice(trx, env.runId)),
            },
          ],
          nextSeq: 2,
          coding,
          taskTitle: brief.title,
          pool: pool ? { taskQueue: pool.task_queue, workspaceTools: [...WORKSPACE_TOOLS] } : null,
          deadlineAt: deadline ? deadline.getTime() : null,
          ...(run.test_repair ? { testRepair: true } : {}),
          ...(run.repository_change_required && coding ? { requireChange: true } : {}),
        };
      });
    },

    /**
     * One model step, recorded as MODEL_REQUESTED/COMPLETED with token usage and cost (RUN-005,
     * OPS-002). If the route is unavailable (connection error, timeout, HTTP 5xx or 429), the step
     * falls back once to the next route of the run, only if the company policy allows it, and
     * says so with MODEL_FALLBACK (RUN-008, NFR-010). Refusals (4xx), redirects and malformed
     * responses never fall back. Every failure is recorded as MODEL_FAILED before the step fails.
     * Sequence numbers come from modelStepSeqs: each retry attempt has its own slots, so no
     * attempt's record is swallowed by an earlier one.
     */
    async modelStep(input: {
      token: string;
      seq: number;
      routeIndex: number;
      messages: ChatMessage[];
      tools: ToolSpec[];
      usage: RunUsage;
      /**
       * ADR-0147: what the workflow's bounded window sent (messages and serialized input bytes)
       * of the whole conversation, and how many older turns it shortened or left out. Absent in
       * histories recorded before it.
       */
      window?: {
        messages: number;
        fullMessages: number;
        bytes: number;
        fullBytes: number;
        shortenedTurns: number;
        omittedTurns: number;
      };
    }): Promise<StepResult> {
      const env = envelope(input.token, envelopeKey);
      const activity = Context.current();
      const seqs = modelStepSeqs(input.seq, activity.info.attempt);
      const first = await withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        // ADR-0092: a retried or late step after cancellation or the deadline asks nothing.
        if (run.cancel_requested_at) throw cancelRequested();
        if (run.deadline_at && remainingMs(run.deadline_at) <= 0)
          throw deadlinePassed(run.deadline_at);
        const routes = routesOf(run);
        const route = routes[input.routeIndex] ?? routes[0] ?? '';
        const { adapter, pricing, endpointVersion, keys } = await adapterFor(
          trx,
          deps,
          env,
          run.company_id,
          route,
        );
        await emit(trx, env, run.company_id, seqs.requested, 'MODEL_REQUESTED', {
          route,
          provider: adapter.provider,
          model: adapter.model,
          adapter: adapter.id,
          messages: input.messages.length,
          ...(input.window ? { window: windowRecord(input.window) } : {}),
        });
        return {
          companyId: run.company_id,
          routes,
          route,
          adapter,
          pricing,
          endpointVersion,
          ...(keys ? { keys } : {}),
          maxTotalTokens: run.limits.maxTotalTokens,
          recordedUsage: run.usage,
          deadline: run.deadline_at,
        };
      });
      const { companyId, routes, deadline } = first;
      // ADR-0069: every physical call is authorized against the project's monthly ledger first.
      // Each call's timeout is bounded by the time left before the run's deadline (ADR-0092).
      const timeoutMs = deps.modelTimeoutMs ?? 150_000;
      const request = {
        messages: input.messages,
        tools: input.tools,
        timeoutMs,
        signal: activity.cancellationSignal,
        // ADR-0119: from the run's pinned limit and its recorded usage (the workflow's copy
        // counts too; the larger wins). The same allowance applies to the fallback call.
        maxOutputTokens: stepOutputAllowance(
          first.maxTotalTokens,
          first.recordedUsage,
          input.usage,
        ),
      };
      const failed = (seq: number, payload: Record<string, unknown>) =>
        withRunTx(db, env, (trx) => emit(trx, env, companyId, seq, 'MODEL_FAILED', payload));
      const reasonOf = (e: unknown) =>
        e instanceof ModelError || e instanceof ApplicationFailure
          ? e.message
          : 'model call failed';

      const attempt = async (
        a: {
          route: string;
          adapter: ModelAdapter;
          pricing: ModelAdapter['pricing'];
          endpointVersion: number | null;
          keys?: KeyRotation;
        },
        routeAttempt: 1 | 2,
      ) => {
        const started = Date.now();
        if (remainingMs(deadline, started) <= 0 && deadline) throw deadlinePassed(deadline);
        // Heartbeats let Temporal detect a dead worker quickly and deliver cancellation, which
        // aborts the in-flight model request.
        const beat = setInterval(() => activity.heartbeat(), 5000);
        try {
          const { res, costMicros } = await authorizedChat(
            db,
            env,
            deps.log,
            {
              key: `${input.seq}:${activity.info.attempt}:${routeAttempt}`,
              step: String(input.seq),
              attempt: activity.info.attempt,
              route: a.route,
              endpointVersion: a.endpointVersion,
              pricing: a.pricing,
              adapter: a.adapter,
              request: { ...request, timeoutMs: boundedTimeout(timeoutMs, deadline, started) },
            },
            a.keys,
          );
          await recordCall(env, companyId, a.route, {
            ok: true,
            latencyMs: Date.now() - started,
            costMicros,
          });
          return { res, costMicros };
        } catch (e) {
          // A ledger refusal made no call: it is not a statistic of the route.
          if (!activity.cancellationSignal.aborted && !isSpendRefusal(e))
            await recordCall(env, companyId, a.route, {
              ok: false,
              latencyMs: Date.now() - started,
              costMicros: 0,
              error: reasonOf(e),
            });
          throw e;
        } finally {
          clearInterval(beat);
        }
      };
      const permanent = (e: unknown) => {
        if (e instanceof ModelError && !e.transient)
          return ApplicationFailure.nonRetryable(e.message, 'PermanentModelError');
        return e;
      };

      let index = routes.indexOf(first.route);
      let served = first.route;
      let out: { res: ModelResponse; costMicros: number };
      try {
        out = await attempt(first, 1);
      } catch (e) {
        if (activity.cancellationSignal.aborted) throw e;
        if (!(e instanceof ModelError) || !e.transient) {
          await failed(seqs.first, { route: first.route, error: reasonOf(e) });
          throw permanent(e);
        }
        // The provider is unavailable: at most one fallback per step, within the policy, and
        // never at or after the run's deadline (ADR-0092).
        if (deadline && remainingMs(deadline) <= 0) {
          await failed(seqs.first, {
            route: first.route,
            error: e.message,
            fallback: "the run's time limit ended",
          });
          throw deadlinePassed(deadline);
        }
        const next = await withRunTx(db, env, async (trx) => {
          const policy = await trx
            .selectFrom('execution_policies')
            .select('allowed_model_routes')
            .where('company_id', '=', companyId)
            .executeTakeFirst();
          const decision = nextFallback(
            routes,
            index,
            policy?.allowed_model_routes ?? DEFAULT_ALLOWED_MODEL_ROUTES,
          );
          if (!decision.fallback) {
            await emit(trx, env, companyId, seqs.first, 'MODEL_FAILED', {
              route: first.route,
              error: e.message,
              fallback: decision.reason,
            });
            return { retry: true as const };
          }
          let target;
          try {
            target = await adapterFor(trx, deps, env, companyId, decision.route);
          } catch (unresolvable) {
            const failure = unresolvable as ApplicationFailure;
            await emit(trx, env, companyId, seqs.first, 'MODEL_FAILED', {
              route: first.route,
              error: e.message,
              fallback: `the next route ${decision.route} cannot be used: ${failure.message}`,
            });
            return { failure };
          }
          await emit(trx, env, companyId, seqs.first, 'MODEL_FALLBACK', {
            from: first.route,
            to: decision.route,
            reason: e.message,
          });
          return { next: { ...decision, ...target } };
        });
        if ('retry' in next) throw e; // transient: Temporal retries the step from its route
        if ('failure' in next) throw next.failure;
        try {
          out = await attempt(next.next, 2);
        } catch (e2) {
          if (!activity.cancellationSignal.aborted)
            await failed(seqs.second, { route: next.next.route, error: reasonOf(e2) });
          throw permanent(e2);
        }
        index = next.next.index;
        served = next.next.route;
      }
      const { res, costMicros } = out;
      await withRunTx(db, env, async (trx) => {
        await emit(trx, env, companyId, seqs.completed, 'MODEL_COMPLETED', {
          route: served,
          promptTokens: res.promptTokens,
          completionTokens: res.completionTokens,
          costMicros,
          ...(res.usageReported === false ? { usageReported: false } : {}),
          ...(res.finishReason ? { finishReason: res.finishReason } : {}),
          durationMs: res.durationMs,
          toolCalls: res.toolCalls.map((c) => c.name.slice(0, 64)),
          contentPreview: preview(res.content),
        });
        const usage: RunUsage = {
          ...input.usage,
          steps: input.usage.steps + 1,
          promptTokens: input.usage.promptTokens + res.promptTokens,
          completionTokens: input.usage.completionTokens + res.completionTokens,
          costMicros: input.usage.costMicros + costMicros,
        };
        await trx
          .updateTable('agent_runs')
          .set({ usage: JSON.stringify(usage) })
          .where('id', '=', env.runId)
          .where('state', '=', 'running')
          .execute();
      });
      return { ...res, routeIndex: index, costMicros };
    },

    /**
     * Server-side authorization immediately before execution (RUN-006, SEC-011). A refused call
     * returns an explanation to the model; it never executes.
     */
    async runTool(input: {
      token: string;
      seq: number;
      call: ToolCall;
      effectiveTools: string[];
    }): Promise<{
      content: string;
      allowed: boolean;
      /** Pool runs: an allowed workspace tool the workflow runs on the pool's queue. */
      delegate?: {
        repo: PoolRepo;
        name: string;
        arguments: Record<string, unknown>;
        testProfile?: TestProfileSnapshot;
        /** ADR-0127: the committed workspace state the pool's copy must hold. */
        workspaceState?: string;
        /** ADR-0136: a bounded workspace_read. */
        readWindow?: { cursor: string | null; maxBytes: number };
        /** ADR-0151: the bounded read asks for the file's revision too. */
        readRevision?: true;
        /** ADR-0147: a workspace_edit's bound for its edited content. */
        edit?: { maxSerializedBytes: number };
      };
      /** ADR-0137: a deterministic workspace refusal (absent for any other result). */
      refusal?: ToolRefusal;
      /** ADR-0169: a successful hosted workspace_read, keyed for the repeated-read cutoff. */
      read?: WorkspaceRead;
    }> {
      const env = envelope(input.token, envelopeKey);
      // ADR-0092: the tool's effect is authorized (and committed) before anything runs; after
      // cancellation or the deadline it is refused and never starts.
      await authorizeEffect(db, env, { kind: 'tool', seq: input.seq, name: input.call.name });
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        // Integration tools reach the model as model-safe names; map back against the grants.
        const name = toolIdFromModelName(input.call.name.slice(0, 64), run.effective_tools);
        const integ = parseIntegrationToolId(name)
          ? await integrationCatalog(trx, run.company_id, [name])
          : null;
        const integTool = integ?.get(name);
        const catalog = integTool ? { ...TOOL_SPECS, [name]: integTool.spec } : TOOL_SPECS;
        await emit(trx, env, run.company_id, input.seq, 'TOOL_REQUESTED', {
          tool: name,
          argumentsPreview: preview(JSON.stringify(input.call.arguments)),
        });
        // Re-check against the run's stored grants, not the workflow's copy. A call whose
        // arguments the provider garbled is refused visibly; it never runs on substitutes.
        // ADR-0147: workspace_edit is authorized by the write grant, and only where it is offered.
        let decision = input.call.invalid
          ? { allowed: false as const, reason: input.call.invalid }
          : authorizeToolCall(grantOf(name), run.effective_tools, catalog);
        if (decision.allowed && name === WORKSPACE_EDIT_TOOL && !(await editOffered(trx, env)))
          decision = {
            allowed: false as const,
            reason: run.worker_pool_id
              ? `tool "${WORKSPACE_EDIT_TOOL}" is not offered on this run: no worker of its private pool that implements it (${poolJobRelease(['workspace_edit'])} or later) was online when the run started; use workspace_write`
              : `tool "${WORKSPACE_EDIT_TOOL}" is not offered on this run; use workspace_write`,
          };
        // ADR-0151: workspace_search is authorized by the read grant, and only where offered.
        if (
          decision.allowed &&
          name === WORKSPACE_SEARCH_TOOL &&
          !(await runOffers(trx, env)).tools.includes(WORKSPACE_SEARCH_TOOL)
        )
          decision = {
            allowed: false as const,
            reason: run.worker_pool_id
              ? `tool "${WORKSPACE_SEARCH_TOOL}" is not offered on this run: no worker of its private pool that implements it (${poolJobRelease(['workspace_search'])} or later) was online when the run started; use workspace_list and workspace_read`
              : `tool "${WORKSPACE_SEARCH_TOOL}" is not offered on this run; use workspace_list and workspace_read`,
          };
        // ADR-0156: workspace_children is authorized by the read grant, and only where offered.
        if (
          decision.allowed &&
          name === WORKSPACE_CHILDREN_TOOL &&
          !(await runOffers(trx, env)).tools.includes(WORKSPACE_CHILDREN_TOOL)
        )
          decision = {
            allowed: false as const,
            reason: run.worker_pool_id
              ? `tool "${WORKSPACE_CHILDREN_TOOL}" is not offered on this run: no worker of its private pool that implements it (${poolJobRelease(['workspace_children'])} or later) was online when the run started; use workspace_list on a subdirectory`
              : `tool "${WORKSPACE_CHILDREN_TOOL}" is not offered on this run; use workspace_list on a subdirectory`,
          };
        // ADR-0164: workspace_delete is authorized by the write grant, and only where offered.
        if (
          decision.allowed &&
          name === WORKSPACE_DELETE_TOOL &&
          !(await runOffers(trx, env)).tools.includes(WORKSPACE_DELETE_TOOL)
        )
          decision = {
            allowed: false as const,
            reason: run.worker_pool_id
              ? `tool "${WORKSPACE_DELETE_TOOL}" is not offered on this run: no worker of its private pool that implements it (${poolJobRelease(['workspace_delete'])} or later) was online when the run started`
              : `tool "${WORKSPACE_DELETE_TOOL}" is not offered on this run`,
          };
        // Cowork 07d (migration 0223): a session turn's MCP call is checked against the
        // session's effective set again, under the session's shared lock until this commit.
        if (decision.allowed && name.startsWith('mcp:')) {
          const { rows } = await sql<{
            v: { applies: boolean; allowed?: boolean; reason?: string | null };
          }>`SELECT auth.cowork_session_mcp_invocation(${name}) AS v`.execute(trx);
          const v = rows[0]?.v;
          if (v?.applies && !v.allowed)
            decision = {
              allowed: false as const,
              reason: `tool "${name}" is not available in this session (${v.reason ?? 'not_in_run'})`,
            };
        }
        if (!decision.allowed) {
          await emit(trx, env, run.company_id, input.seq + 1, 'TOOL_REJECTED', {
            tool: name,
            reason: decision.reason,
          });
          return { allowed: false, content: `Refused: ${decision.reason}. Continue without it.` };
        }
        await emit(trx, env, run.company_id, input.seq + 1, 'TOOL_ALLOWED', { tool: name });
        try {
          let data: unknown;
          let extra: Record<string, unknown> = {};
          let receipts: ((t: Transaction<DB>) => Promise<void>) | null = null;
          if (WORKSPACE_OPS.includes(name) && run.worker_pool_id) {
            // The working copy lives on the private pool; the result is recorded by poolToolRecord.
            await poolOf(trx, deps, run);
            const task = await trx
              .selectFrom('tasks')
              .select('repository_id')
              .where('id', '=', run.task_id)
              .executeTakeFirstOrThrow();
            const target = await codingTarget(
              trx,
              task.repository_id,
              run,
              {
                db: deps.db,
                keyring: deps.secretKeyring ?? null,
                log: deps.log,
              },
              deps.repoFor,
            );
            if (!target) throw new ToolInputError('this task has no repository');
            const workspaceState = await committedState(trx, env);
            if (!workspaceState) throw new ToolInputError('the working copy is not prepared');
            const repo = poolRepo(env, target);
            const args = input.call.arguments;
            // ADR-0136: a bounded read is checked here and sent as `readWindow` (never to a pool
            // that would answer it with a whole file); a write whose publication or rebuild would
            // exceed the job limit is refused before it reaches the pool's disk.
            let readWindow: { cursor: string | null; maxBytes: number } | undefined;
            let readRevision = false;
            let writeGuard: WriteGuard | undefined;
            try {
              // ADR-0159: a guarded write's precondition is checked here against what the run's
              // records know (a path it wrote has its last write's revision) and sent with the
              // job; the pool checks it against its committed copy before anything is pending.
              if (
                name === 'workspace_write' &&
                (await runOffers(trx, env)).features.includes(WRITE_PRECONDITION)
              ) {
                writeGuard = writeGuardRequest(args);
                const rel = readPath(args.path);
                const known = finalFiles(await recordedWrites(trx, env)).find(
                  (f) => f.path === rel,
                );
                // ADR-0164: a path the run deleted is known to be absent.
                if (known) guardHolds(rel, writeGuard, opSha(known.content));
              }
              // ADR-0164: a deletion is checked here against what the run's records know of the
              // file (a path it wrote or deleted), refusing without a job; the pool checks it
              // against its committed copy before anything is pending.
              if (name === WORKSPACE_DELETE_TOOL) {
                const { revision } = deleteRequest(args);
                const rel = readPath(args.path);
                const known = finalFiles(await recordedWrites(trx, env)).find(
                  (f) => f.path === rel,
                );
                if (known) deleteHolds(rel, revision, opSha(known.content));
              }
              if (name === 'workspace_read' && isBoundedRead(args)) {
                const req = readRequest(args);
                readWindow = { cursor: req.cursor, maxBytes: req.maxBytes };
                if (readWindow.cursor !== null)
                  decodeReadCursor(readWindow.cursor, readPath(args.path), {
                    runId: env.runId,
                    state: workspaceState,
                  });
                // ADR-0151: a page's revision only where the run offers it (a pool release
                // that gives it was online when the run started).
                if (req.revision) {
                  if (!(await runOffers(trx, env)).features.includes(PAGE_REVISION))
                    throw new ToolInputError(
                      `revision with a page is not offered on this run (it needs ${poolJobRelease(['read_revision'])} or later); read the whole file (without maxBytes and cursor) for its revision`,
                    );
                  readRevision = true;
                }
              }
              // ADR-0151: a search is checked here (literal, directory, continuation).
              if (name === WORKSPACE_SEARCH_TOOL) {
                const req = searchRequest(args);
                if (req.cursor !== null)
                  decodeSearchCursor(req.cursor, req, { runId: env.runId, state: workspaceState });
              }
              // ADR-0156: a directory listing is checked here (directory, continuation).
              if (name === WORKSPACE_CHILDREN_TOOL) {
                const req = childrenRequest(args);
                if (req.cursor !== null)
                  decodeChildrenCursor(req.cursor, req.dir, {
                    runId: env.runId,
                    state: workspaceState,
                  });
              }
            } catch (e) {
              if (e instanceof WorkspacePathError) throw new ToolInputError(e.message);
              throw e;
            }
            // ADR-0147: an edit carries the bound of its edited content from the run's records.
            let edit: { maxSerializedBytes: number } | undefined;
            if (name === WORKSPACE_EDIT_TOOL) {
              const bound = await privateEditBound(
                trx,
                env,
                {
                  repo,
                  taskTitle: run.brief_snapshot?.title ?? (await taskTitleOf(trx, run.task_id)),
                  testRepair: run.test_repair === true,
                  // ADR-0159: measured as the compact rebuild where the run recorded it.
                  compact: (await runOffers(trx, env)).features.includes(COMPACT_RECOVERY),
                },
                args,
                Math.min(deps.poolWriteLimitBytes ?? POOL_JOB_MAX_BYTES, POOL_JOB_MAX_BYTES),
              );
              if ('refusal' in bound) throw new ToolInputError(bound.refusal);
              edit = bound;
            }
            if (name === 'workspace_write') {
              const refusal = await privateWriteRefusal(
                trx,
                env,
                {
                  repo,
                  taskTitle: run.brief_snapshot?.title ?? (await taskTitleOf(trx, run.task_id)),
                  testRepair: run.test_repair === true,
                  // ADR-0159: measured as the compact rebuild where the run recorded it.
                  compact: (await runOffers(trx, env)).features.includes(COMPACT_RECOVERY),
                  ...(writeGuard ? { writeGuard } : {}),
                },
                args,
                Math.min(deps.poolWriteLimitBytes ?? POOL_JOB_MAX_BYTES, POOL_JOB_MAX_BYTES),
              );
              if (refusal) throw new ToolInputError(refusal);
            }
            if (name === WORKSPACE_DELETE_TOOL) {
              const refusal = await privateDeleteRefusal(
                trx,
                env,
                {
                  repo,
                  compact: (await runOffers(trx, env)).features.includes(COMPACT_RECOVERY),
                },
                args,
                Math.min(deps.poolWriteLimitBytes ?? POOL_JOB_MAX_BYTES, POOL_JOB_MAX_BYTES),
              );
              if (refusal) throw new ToolInputError(refusal);
            }
            return {
              allowed: true,
              content: '',
              delegate: {
                repo,
                name,
                arguments: args,
                workspaceState,
                ...(readWindow ? { readWindow } : {}),
                ...(readRevision ? { readRevision: true as const } : {}),
                ...(edit ? { edit } : {}),
                ...(writeGuard ? { writeGuard } : {}),
                // ADR-0074: the pool runs the run's own test profile.
                ...(name === 'run_tests' ? { testProfile: await runTestProfile(trx, env) } : {}),
              },
            };
          } else if (WORKSPACE_OPS.includes(name)) {
            const task = await trx
              .selectFrom('tasks')
              .select('repository_id')
              .where('id', '=', run.task_id)
              .executeTakeFirstOrThrow();
            const target = await codingTarget(
              trx,
              task.repository_id,
              run,
              {
                db: deps.db,
                keyring: deps.secretKeyring ?? null,
                log: deps.log,
              },
              deps.repoFor,
            );
            if (!target) throw new ToolInputError('this task has no repository');
            ({ data, event: extra } = await workspaceTool(
              trx,
              env,
              run.company_id,
              target,
              name,
              input.call.arguments,
              await runOffers(trx, env).then((o) => ({
                revision: o.tools.includes(WORKSPACE_EDIT_TOOL),
                pageRevision: o.features.includes(PAGE_REVISION),
                writeGuard: o.features.includes(WRITE_PRECONDITION),
                delete: o.tools.includes(WORKSPACE_DELETE_TOOL),
              })),
            ));
          } else if (PULL_REQUEST_TOOLS.includes(name)) {
            // High risk: records an approval request only; nothing outside the run changes.
            ({ data, event: extra } = await requestPullRequestMerge(
              trx,
              env,
              run,
              input.call.arguments,
            ));
          } else if (integTool) {
            // GET / read-only MCP: performed here, result untrusted. Anything else: approval only.
            ({ data, event: extra } = await runIntegrationTool(
              trx,
              env,
              run,
              integTool,
              input.call.arguments,
              deps.loopbackIntegrations ?? false,
              { db: deps.db, keyring: deps.secretKeyring ?? null, log: deps.log },
            ));
          } else if (DESIGN_TOOLS.includes(name)) {
            ({ data, event: extra } = await submitDesignConcept(
              trx,
              env,
              run,
              input.call.arguments,
            ));
          } else if (name === KNOWLEDGE_SEARCH_TOOL) {
            // ADR-0160: the returned versions are recorded with the success event below.
            const k = await knowledgeSearchTool(
              trx,
              env,
              run.company_id,
              input.seq + 2,
              input.call.arguments,
            );
            ({ data, event: extra } = k);
            receipts = k.record;
          } else {
            data = await executeTool(
              trx,
              run.company_id,
              run.task_id,
              name,
              input.call.arguments,
              run.brief_snapshot,
            );
          }
          await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_SUCCEEDED', {
            tool: name,
            ...extra,
            resultPreview: preview(JSON.stringify(data)),
          });
          if (receipts) await receipts(trx);
          const read =
            name === 'workspace_read' && WORKSPACE_OPS.includes(name)
              ? readIdentity(input.call.arguments, data)
              : undefined;
          return { allowed: true, content: untrusted(name, data), ...(read ? { read } : {}) };
        } catch (e) {
          if (e instanceof ApplicationFailure) throw e;
          const message = e instanceof ToolInputError ? e.message : 'tool failed';
          // ADR-0137: a deterministic workspace refusal, keyed for the repeated-refusal cutoff.
          const refusal =
            e instanceof ToolInputError
              ? await refusalOf(trx, env, name, input.call.arguments, message)
              : undefined;
          await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_FAILED', {
            tool: name,
            error: message,
            ...(refusal
              ? { refusal: refusal.code, argumentsSha256: argumentsDigest(input.call.arguments) }
              : {}),
          });
          return { allowed: true, content: toolError(message), ...(refusal ? { refusal } : {}) };
        }
      });
    },

    // ---------------------------------------------------------------- private pools (RUN-012)
    /**
     * Pool runs (ADR-0046): hands one unit of work to the run's pool as a pool job (inside the
     * run's own scope) and waits for the pool's answer over the HTTPS lease protocol,
     * heartbeating. The answer is returned as untrusted data: the record activities re-validate
     * it with the pool contract before anything is persisted. A lease that runs out is leased
     * again at most three times, then the step fails (PoolJobExpired); a job no worker of the
     * pool leases within the pickup timeout fails it with pool_offline; workflow cancellation, a
     * revoked pool or any other exit cancels the open job, so no pool works on it any longer.
     */
    async poolJob(input: {
      token: string;
      seq: number;
      kind: PoolJobKind;
      input: unknown;
    }): Promise<unknown> {
      const env = envelope(input.token, envelopeKey);
      const activity = Context.current();
      const body = JSON.stringify(input.input);
      if (Buffer.byteLength(body) > POOL_JOB_MAX_BYTES)
        throw ApplicationFailure.nonRetryable(
          `the pool job input exceeds ${POOL_JOB_MAX_BYTES} bytes`,
          'PoolJobTooLarge',
        );
      const cancelOpen = (trx: Transaction<DB>) =>
        trx
          .updateTable('pool_jobs')
          .set({ status: 'cancelled', lease_expires_at: null, finished_at: new Date() })
          .where('run_id', '=', env.runId)
          .where('status', 'in', ['queued', 'leased'])
          .execute();
      // The job is created through the run's effect fence (0079); the lock is taken first so
      // replacing an open job cannot deadlock with a cancellation.
      const jobId = await fenced(() =>
        withRunTx(db, env, async (trx) => {
          await sql`SELECT run_effect_lock(${env.runId}::uuid)`.execute(trx);
          const run = await runRow(trx, env);
          const pool = await poolOf(trx, deps, run);
          if (!pool || !run.worker_pool_id)
            throw ApplicationFailure.nonRetryable(
              'the run has no private worker pool',
              'PoolUnavailable',
            );
          // A dispatch retried after a platform worker restart replaces the run's open job.
          await cancelOpen(trx);
          const row = await trx
            .insertInto('pool_jobs')
            .values({
              tenant_id: env.tenantId,
              company_id: run.company_id,
              pool_id: run.worker_pool_id,
              run_id: env.runId,
              seq: input.seq,
              kind: input.kind,
              input: body,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          return row.id;
        }),
      );
      let open = true;
      let queuedSince = Date.now();
      let cancelledAt: number | null = null;
      let polls = 0;
      try {
        for (;;) {
          activity.heartbeat();
          polls += 1;
          const job = await withRunTx(db, env, async (trx) => {
            // A lease that ran out: leased again by the pool, or expired after the third lease.
            await sql`UPDATE pool_jobs SET status = 'expired', lease_expires_at = NULL,
                        finished_at = now(), error_type = 'PoolJobExpired',
                        error_message = 'the private worker pool leased the job 3 times without returning a result'
                      WHERE id = ${jobId} AND status = 'leased' AND lease_expires_at <= now()
                        AND attempts >= 3`.execute(trx);
            // ADR-0092: past the run's deadline an open job whose lease ran out is not offered
            // again (a lease never runs past the deadline).
            await sql`UPDATE pool_jobs SET status = 'expired', lease_expires_at = NULL,
                        finished_at = now(), error_type = 'RunDeadlinePassed',
                        error_message = 'the run''s time limit ended before the private worker pool finished this work'
                      WHERE id = ${jobId} AND deadline_at <= clock_timestamp()
                        AND (status = 'queued' OR (status = 'leased' AND lease_expires_at <= now()))`.execute(
              trx,
            );
            await sql`UPDATE pool_jobs SET status = 'queued', lease_expires_at = NULL
                      WHERE id = ${jobId} AND status = 'leased' AND lease_expires_at <= now()
                        AND attempts < 3`.execute(trx);
            const row = await trx
              .selectFrom('pool_jobs')
              .select(['status', 'result', 'error_type', 'error_message', 'retryable'])
              .select(['passed_over_version', 'operation', 'needs'])
              .where('id', '=', jobId)
              .executeTakeFirstOrThrow();
            // ADR-0196: when this wait noticed the finished job (once per job; the database's
            // clock), and how many poll transactions it took.
            if (row.status !== 'queued' && row.status !== 'leased')
              await sql`SELECT auth.pool_job_observed(${jobId}::uuid, 'observed', ${polls}::int, NULL)`.execute(
                trx,
              );
            if (row.status === 'cancelled') {
              const r = await runRow(trx, env);
              return { ...row, cancelRequested: r.cancel_requested_at !== null };
            }
            // Revocation takes effect while waiting, too. An answer that already arrived is
            // returned: the record activity re-checks the pool and refuses it visibly.
            if (row.status === 'queued' || row.status === 'leased')
              await poolOf(trx, deps, await runRow(trx, env));
            return row;
          });
          if (job.status === 'completed') {
            open = false;
            return job.result;
          }
          if (job.status === 'failed' || job.status === 'expired') {
            open = false;
            const reported = job.error_type ?? '';
            if (job.status === 'expired' && reported === RUN_DEADLINE_PASSED)
              throw ApplicationFailure.nonRetryable(
                `run_deadline_passed: ${job.error_message ?? "the run's time limit ended"}`,
                RUN_DEADLINE_PASSED,
              );
            // ADR-0119: a pool worker released before the output allowance refuses the field
            // (its input is strict) before any model call. Named for what it is.
            if (
              job.status === 'failed' &&
              input.kind === 'model_step' &&
              reported === 'PoolInputInvalid' &&
              (job.error_message ?? '').includes(POOL_OUTPUT_ALLOWANCE_FIELD)
            )
              throw ApplicationFailure.nonRetryable(
                `pool_worker_outdated: the private worker is older than this platform and cannot enforce the run's output allowance, so it made no model call; upgrade the private worker (${PRIVATE_WORKER_REQUIRED} or later)`,
                'PoolWorkerOutdated',
              );
            // ADR-0147: a pool worker released before the targeted edit refuses the call before
            // reading or writing anything; the agent is told (a tool error), the run goes on.
            if (
              job.status === 'failed' &&
              input.kind === 'workspace_tool' &&
              reported === 'PoolInputInvalid' &&
              (input.input as { name?: unknown }).name === WORKSPACE_EDIT_TOOL &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_STATE_FIELD}"`) &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_RECOVERY_FIELD}"`)
            )
              return {
                status: 'error',
                message: `the private worker is older than ${poolJobRelease(['workspace_edit'])} and cannot make a targeted edit; nothing was changed. Write the whole file with workspace_write, or ask the company to upgrade the private worker`,
              };
            // ADR-0164: a pool worker released before the deletion refuses the call before
            // touching anything (the lease claim never gives it to a known-older one); the agent
            // is told (a tool error), the run goes on.
            if (
              job.status === 'failed' &&
              input.kind === 'workspace_tool' &&
              reported === 'PoolInputInvalid' &&
              (input.input as { name?: unknown }).name === POOL_WORKSPACE_DELETE_TOOL &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_STATE_FIELD}"`) &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_RECOVERY_FIELD}"`)
            )
              return {
                status: 'error',
                message: `the private worker is older than ${poolJobRelease(['workspace_delete'])} and cannot delete a file; nothing was deleted. Ask the company to upgrade the private worker`,
              };
            // ADR-0159: a pool worker released before the guarded write refuses the call before
            // writing anything; the agent is told (a tool error), the run goes on.
            if (
              job.status === 'failed' &&
              input.kind === 'workspace_tool' &&
              reported === 'PoolInputInvalid' &&
              (input.input as { writeGuard?: unknown }).writeGuard !== undefined &&
              (job.error_message ?? '').includes(`"${POOL_WRITE_GUARD_FIELD}"`) &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_STATE_FIELD}"`) &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_RECOVERY_FIELD}"`)
            )
              return {
                status: 'error',
                message: `the private worker is older than ${poolJobRelease(['write_precondition'])} and cannot check a whole-file write against the file's revision; nothing was written. Change the file with workspace_edit, or ask the company to upgrade the private worker`,
              };
            // ADR-0151: a pool worker released before the literal search (or the page revision)
            // refuses the call before reading anything; the agent is told, the run goes on.
            if (
              job.status === 'failed' &&
              input.kind === 'workspace_tool' &&
              reported === 'PoolInputInvalid' &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_STATE_FIELD}"`) &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_RECOVERY_FIELD}"`)
            ) {
              const asked = input.input as { name?: unknown; readRevision?: unknown };
              if (asked.name === WORKSPACE_CHILDREN_TOOL)
                return {
                  status: 'error',
                  message: `the private worker is older than ${poolJobRelease(['workspace_children'])} and cannot list a directory's immediate entries; nothing was read. Use workspace_list on a subdirectory, or ask the company to upgrade the private worker`,
                };
              if (asked.name === WORKSPACE_SEARCH_TOOL)
                return {
                  status: 'error',
                  message: `the private worker is older than ${poolJobRelease(['workspace_search'])} and cannot search the working copy; nothing was read. Use workspace_list and workspace_read, or ask the company to upgrade the private worker`,
                };
              if (
                asked.readRevision === true &&
                (job.error_message ?? '').includes(`"${POOL_READ_REVISION_FIELD}"`)
              )
                return {
                  status: 'error',
                  message: `the private worker is older than ${poolJobRelease(['read_revision'])} and cannot give a file's revision with a page; read the whole file (at most 200000 bytes) without maxBytes and cursor for its revision, or ask the company to upgrade the private worker`,
                };
            }
            // ADR-0136: a pool worker released before bounded reads refuses the page request
            // before reading anything; the agent is told (a tool error), the run goes on.
            if (
              job.status === 'failed' &&
              input.kind === 'workspace_tool' &&
              reported === 'PoolInputInvalid' &&
              (job.error_message ?? '').includes(`"${POOL_READ_WINDOW_FIELD}"`) &&
              !(job.error_message ?? '').includes(`"${POOL_WORKSPACE_STATE_FIELD}"`)
            )
              return {
                status: 'error',
                message: `the private worker is older than aicos-private-worker/0.5.0 and cannot read part of a file; read the whole file (at most 200000 bytes) without maxBytes and cursor, or ask the company to upgrade the private worker`,
              };
            // ADR-0159: a worker that cannot verify a compact rebuild refuses it before building
            // anything.
            if (
              job.status === 'failed' &&
              ['workspace_tool', 'run_tests'].includes(input.kind) &&
              reported === 'PoolInputInvalid' &&
              (input.input as { recovery?: { manifest?: unknown } }).recovery?.manifest !==
                undefined &&
              /"manifest"|"files"|recovery\.writes/.test(job.error_message ?? '')
            )
              throw ApplicationFailure.nonRetryable(
                `pool_worker_outdated: the private worker is older than this platform and cannot rebuild a lost working copy from the latest content of each file, so it did nothing; upgrade the private worker (${poolJobRelease(['compact_recovery'])} or later)`,
                'PoolWorkerOutdated',
              );
            // ADR-0127: a pool worker released before the committed-state check and paged
            // listing, or before clean-copy publication, refuses the field before doing anything.
            // ADR-0132: a worker that cannot take a same-worker recovery refuses it the same way.
            if (
              job.status === 'failed' &&
              ['workspace_tool', 'run_tests'].includes(input.kind) &&
              reported === 'PoolInputInvalid' &&
              (job.error_message ?? '').includes(`"${POOL_WORKSPACE_RECOVERY_FIELD}"`)
            )
              throw ApplicationFailure.nonRetryable(
                `pool_worker_outdated: the private worker is older than this platform and cannot rebuild a lost working copy and run the operation in the same job, so it did nothing; upgrade the private worker (${poolJobRelease(['workspace_recovery'])} or later)`,
                'PoolWorkerOutdated',
              );
            const outdatedField =
              input.kind === 'publish' ? POOL_PUBLISH_FILES_FIELD : POOL_WORKSPACE_STATE_FIELD;
            if (
              job.status === 'failed' &&
              ['workspace_tool', 'run_tests', 'publish'].includes(input.kind) &&
              reported === 'PoolInputInvalid' &&
              (job.error_message ?? '').includes(`"${outdatedField}"`)
            )
              throw ApplicationFailure.nonRetryable(
                `pool_worker_outdated: the private worker is older than this platform and cannot ${input.kind === 'publish' ? 'publish from a clean copy of the recorded changes' : "verify its working copy against the run's records or list a large repository completely"}, so it did nothing; upgrade the private worker (${PRIVATE_WORKER_REQUIRED} or later)`,
                'PoolWorkerOutdated',
              );
            const named =
              job.status === 'expired'
                ? 'PoolJobExpired'
                : (POOL_JOB_ERROR_TYPES as readonly string[]).includes(reported)
                  ? reported
                  : 'PoolJobFailed';
            // ADR-0122: a provider failure the pool called transient (e.g. a lost acknowledgement)
            // is dispatched again; `ProviderError` is a non-retryable type of the workflow.
            const type =
              named === 'ProviderError' && job.status === 'failed' && job.retryable === true
                ? 'ProviderUnavailable'
                : named;
            throw ApplicationFailure.create({
              type,
              message: `${job.status === 'expired' ? '' : 'the private worker reported: '}${job.error_message ?? 'failed'}`,
              // Only a failure the pool itself called transient is dispatched again.
              nonRetryable: job.status === 'expired' || job.retryable !== true,
            });
          }
          if (job.status === 'cancelled') {
            open = false;
            // ADR-0092: the run's cancellation is committed; the outcome does not depend on
            // Temporal delivering it.
            if ('cancelRequested' in job && job.cancelRequested) throw cancelRequested();
            // Cancelled with its run: Temporal's cancellation follows; wait for it (bounded).
            cancelledAt ??= Date.now();
            if (Date.now() - cancelledAt > 30_000)
              throw ApplicationFailure.nonRetryable(
                'the pool job was cancelled',
                'PoolJobCancelled',
              );
          }
          if (job.status !== 'queued') queuedSince = Date.now();
          else if (Date.now() - queuedSince > pickupSeconds * 1000) {
            // ADR-0196: the pickup timeout as a phase of the job, before it is cancelled.
            const detail = job.passed_over_version ? 'passed_over' : 'no_worker';
            await withRunTx(db, env, (trx) =>
              sql`SELECT auth.pool_job_observed(${jobId}::uuid, 'pickup_timeout', ${polls}::int, ${detail})`.execute(
                trx,
              ),
            ).catch((e: unknown) =>
              deps.log.warn({ err: e, runId: env.runId }, 'pool pickup timeout not recorded'),
            );
            throw poolPickupFailure(job, pickupSeconds);
          }
          // Rejects with CancelledFailure when the workflow is cancelled (delivered by heartbeat).
          await activity.sleep(500);
        }
      } finally {
        if (open)
          await withRunTx(db, env, cancelOpen).catch((e: unknown) =>
            deps.log.warn({ err: e, runId: env.runId }, 'open pool job not cancelled'),
          );
      }
    },

    /**
     * Pool runs, before a model call on the pool: re-checks the pool, resolves the route the
     * step uses and its endpoint coordinates (credential by reference only) and records
     * MODEL_REQUESTED. The call itself is a pool job (poolJob, kind model_step).
     */
    async poolStepPlan(input: {
      token: string;
      seq: number;
      attempt: number;
      routeIndex: number;
      messages: number;
      /** The usage the workflow carries (absent in histories recorded before ADR-0119). */
      usage?: RunUsage;
      /**
       * ADR-0137: what the step's conversation can never leave out (pinned messages, a kept
       * repair request, the latest turn, a note), as serialized bytes beyond the job's empty
       * `messages` and `tools` arrays, and as a message count. Absent before ADR-0137.
       */
      window?: { payloadBytes: number; messages: number };
    }): Promise<{
      tenantId: string;
      runId: string;
      route: string;
      routeIndex: number;
      endpoint: PoolEndpoint;
      /**
       * ADR-0119: the output allowance the pool must enforce on this step's call and its
       * fallback, from the run's pinned limit and recorded usage. Always set now; optional
       * because a result recorded in a history from before it has none.
       */
      maxOutputTokens?: number;
      /**
       * ADR-0137: the indispensable job is over the pool job limit for this route or its
       * fallback: MODEL_FAILED is recorded with the measured size; no spend is held and nothing
       * is dispatched.
       */
      tooLarge?: { bytes: number; limitBytes: number; messages: number; reason: string };
    }> {
      const env = envelope(input.token, envelopeKey);
      const seqs = modelStepSeqs(input.seq, input.attempt);
      const plan = await withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const pool = await poolOf(trx, deps, run);
        const routes = routesOf(run);
        const index = routes[input.routeIndex] ? input.routeIndex : 0;
        const route = routes[index] ?? '';
        const endpoint = await poolEndpoint(trx, run.company_id, route);
        await emit(trx, env, run.company_id, seqs.requested, 'MODEL_REQUESTED', {
          route,
          workerPool: pool?.task_queue,
          messages: input.messages,
        });
        const out = {
          tenantId: env.tenantId,
          runId: env.runId,
          route,
          routeIndex: index,
          endpoint,
          maxOutputTokens: stepOutputAllowance(run.limits.maxTotalTokens, run.usage, input.usage),
        };
        const tooLarge = input.window
          ? await indispensableOverLimit(trx, run.company_id, routes, index, out, input.window)
          : null;
        if (tooLarge)
          await emit(trx, env, run.company_id, seqs.first, 'MODEL_FAILED', {
            route,
            error: tooLarge.reason,
            jobBytes: tooLarge.bytes,
            limitBytes: tooLarge.limitBytes,
            messagesSent: tooLarge.messages,
          });
        return { companyId: run.company_id, out, tooLarge };
      });
      if (plan.tooLarge) return { ...plan.out, tooLarge: plan.tooLarge };
      await reservePoolCall(env, plan.companyId, seqs.first, {
        key: `${input.seq}:${input.attempt}:1`,
        seq: input.seq,
        attempt: input.attempt,
        route: plan.out.route,
        endpoint: plan.out.endpoint,
      });
      return plan.out;
    },

    /**
     * Pool runs, after a model call on the pool: re-validates the returned data (shape, tool
     * calls, token counts), meters it at the platform's price (the endpoint's for an
     * `openai-compatible` route; local inference otherwise), records statistics and
     * MODEL_COMPLETED, or decides a fallback/retry exactly as modelStep does. An invalid result
     * fails the run with MODEL_FAILED; nothing from it is persisted.
     */
    async poolStepRecord(input: {
      token: string;
      seq: number;
      attempt: number;
      /** 1 = the step's route, 2 = its fallback. */
      call: 1 | 2;
      route: string;
      routeIndex: number;
      outcome: unknown;
      usage: RunUsage;
    }): Promise<PoolStepNext> {
      const env = envelope(input.token, envelopeKey);
      const seqs = modelStepSeqs(input.seq, input.attempt);
      const slot = input.call === 1 ? seqs.first : seqs.second;
      const parsed = PoolModelOutcome.safeParse(input.outcome);
      const decided = await withRunTx(db, env, async (trx): Promise<Decided> => {
        const run = await runRow(trx, env);
        const routes = routesOf(run);
        if (routes[input.routeIndex] !== input.route)
          throw ApplicationFailure.nonRetryable('route is not one of the run', 'RunNotFound');
        const failed = async (error: string, extra: Record<string, unknown> = {}) => {
          await emit(trx, env, run.company_id, slot, 'MODEL_FAILED', {
            route: input.route,
            error,
            ...extra,
          });
        };
        // Re-checked at record time too: a result from a pool revoked meanwhile is not persisted.
        try {
          await poolOf(trx, deps, run);
        } catch (e) {
          await failed((e as Error).message);
          return { companyId: run.company_id, fail: e as ApplicationFailure };
        }
        if (!parsed.success) {
          const error = `the private worker returned an invalid model result (${firstIssue(parsed.error)})`;
          await failed(error);
          return { companyId: run.company_id, fail: poolFailure(error) };
        }
        const out = parsed.data;
        const endpoint = await poolEndpoint(trx, run.company_id, input.route);
        const pricing = endpoint?.pricing ?? { promptPer1kMicros: 0, completionPer1kMicros: 0 };
        if (!out.ok) {
          if (!out.transient) {
            await failed(out.error);
            return {
              companyId: run.company_id,
              fail: ApplicationFailure.nonRetryable(out.error, 'PermanentModelError'),
              stat: { ok: false, error: out.error },
            };
          }
          if (input.call === 2) {
            await failed(out.error);
            return {
              companyId: run.company_id,
              next: { retry: out.error },
              stat: { ok: false, error: out.error },
            };
          }
          const policy = await trx
            .selectFrom('execution_policies')
            .select('allowed_model_routes')
            .where('company_id', '=', run.company_id)
            .executeTakeFirst();
          const decision = nextFallback(
            routes,
            input.routeIndex,
            policy?.allowed_model_routes ?? DEFAULT_ALLOWED_MODEL_ROUTES,
          );
          if (!decision.fallback) {
            await failed(out.error, { fallback: decision.reason });
            return {
              companyId: run.company_id,
              next: { retry: out.error },
              stat: { ok: false, error: out.error },
            };
          }
          let target: PoolEndpoint;
          try {
            target = await poolEndpoint(trx, run.company_id, decision.route);
          } catch (e) {
            const message = (e as Error).message;
            await failed(out.error, {
              fallback: `the next route ${decision.route} cannot be used: ${message}`,
            });
            return {
              companyId: run.company_id,
              fail: e as ApplicationFailure,
              stat: { ok: false, error: out.error },
            };
          }
          await emit(trx, env, run.company_id, seqs.first, 'MODEL_FALLBACK', {
            from: input.route,
            to: decision.route,
            reason: out.error,
          });
          return {
            companyId: run.company_id,
            next: {
              fallback: { route: decision.route, routeIndex: decision.index, endpoint: target },
            },
            stat: { ok: false, error: out.error },
          };
        }
        const res = out.response;
        const priced = pricing.promptPer1kMicros > 0 || pricing.completionPer1kMicros > 0;
        if (priced && res.usageReported === false) {
          const error =
            'model endpoint reported no token usage, so a priced route cannot be metered';
          await failed(error);
          return {
            companyId: run.company_id,
            fail: ApplicationFailure.nonRetryable(error, 'PermanentModelError'),
            stat: { ok: false, error },
          };
        }
        const costMicros = callCostMicros(res, pricing);
        await emit(trx, env, run.company_id, seqs.completed, 'MODEL_COMPLETED', {
          route: input.route,
          adapter: out.adapter.id,
          workerPool: true,
          promptTokens: res.promptTokens,
          completionTokens: res.completionTokens,
          costMicros,
          ...(res.usageReported === false ? { usageReported: false } : {}),
          ...(res.finishReason ? { finishReason: res.finishReason } : {}),
          durationMs: res.durationMs,
          toolCalls: res.toolCalls.map((c) => c.name.slice(0, 64)),
          contentPreview: preview(res.content),
        });
        const usage: RunUsage = {
          ...input.usage,
          steps: input.usage.steps + 1,
          promptTokens: input.usage.promptTokens + res.promptTokens,
          completionTokens: input.usage.completionTokens + res.completionTokens,
          costMicros: input.usage.costMicros + costMicros,
        };
        await trx
          .updateTable('agent_runs')
          .set({ usage: JSON.stringify(usage), adapter_id: out.adapter.id })
          .where('id', '=', env.runId)
          .where('state', '=', 'running')
          .execute();
        const step: StepResult = {
          content: res.content,
          toolCalls: res.toolCalls,
          promptTokens: res.promptTokens,
          completionTokens: res.completionTokens,
          durationMs: res.durationMs,
          ...(res.usageReported === undefined ? {} : { usageReported: res.usageReported }),
          ...(res.finishReason ? { finishReason: res.finishReason } : {}),
          routeIndex: input.routeIndex,
          costMicros,
        };
        return { companyId: run.company_id, next: { done: step }, stat: { ok: true, costMicros } };
      });
      // ADR-0069: the call's hold settles from the re-validated usage, or stays in full (a pool
      // cannot prove a failed call was never sent).
      const key = `${input.seq}:${input.attempt}:${input.call}`;
      if (decided.next && 'done' in decided.next) {
        const settled = await settleCall(db, env, key, decided.next.done);
        if (settled.outcome === 'settled' || settled.outcome === 'already_settled')
          decided.next.done.costMicros = settled.settledMicros;
      } else await keepAmbiguous(db, env, key, 'the private worker pool call did not complete');
      if (parsed.success && decided.stat)
        await recordCall(env, decided.companyId, input.route, {
          latencyMs: parsed.data.latencyMs,
          costMicros: 0,
          ...decided.stat,
        });
      if (decided.fail) throw decided.fail;
      if (!decided.next) throw poolFailure('no decision');
      if ('fallback' in decided.next)
        await reservePoolCall(env, decided.companyId, seqs.second, {
          key: `${input.seq}:${input.attempt}:2`,
          seq: input.seq,
          attempt: input.attempt,
          route: decided.next.fallback.route,
          endpoint: decided.next.fallback.endpoint,
        });
      return decided.next;
    },

    /** Pool runs: the repository coordinate (no token) and, for a rebuild, the recorded writes. */
    async poolWorkspacePlan(input: { token: string }): Promise<PoolPrepareInput> {
      const env = envelope(input.token, envelopeKey);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        await poolOf(trx, deps, run);
        const task = await trx
          .selectFrom('tasks')
          .select('repository_id')
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        const target = await codingTarget(
          trx,
          task.repository_id,
          run,
          {
            db: deps.db,
            keyring: deps.secretKeyring ?? null,
            log: deps.log,
          },
          deps.repoFor,
        );
        if (!target)
          throw ApplicationFailure.nonRetryable(
            'this task has no repository',
            'RepositoryNotReady',
          );
        const prior = await trx
          .selectFrom('run_events')
          .select('payload')
          .where('run_id', '=', env.runId)
          .where('type', '=', 'WORKSPACE_PREPARED')
          .executeTakeFirst();
        // ADR-0074: a continuing rework starts at the pinned head (the pool re-checks it on the
        // provider); a rebuild uses the recorded start commit like any other run.
        const cont = prior ? null : await runContinuation(trx, env);
        if (cont) assertContinuationRepository(cont, target);
        // ADR-0128: a first preparation from a tested baseline downloads exactly that commit
        // (as a base with no writes); the record step re-checks what the pool prepared.
        const pin = prior || cont ? null : await runBaselinePin(trx, env);
        return {
          repo: poolRepo(env, target),
          baseSha: prior ? (prior.payload as { baseSha: string }).baseSha : (pin?.sha ?? null),
          // ADR-0161: a run started from another attempt's files prepares them with its base.
          writes: prior ? await recordedWrites(trx, env) : await inheritedWrites(trx, env.runId),
          continuation: cont ? { number: cont.number, headSha: cont.headSha } : null,
        };
      });
    },

    /** Pool runs: records WORKSPACE_PREPARED once, from the re-validated pool result. */
    async poolWorkspacePrepared(input: {
      token: string;
      seq: number;
      result: unknown;
    }): Promise<{ baseSha: string }> {
      const env = envelope(input.token, envelopeKey);
      const r = PoolPrepared.safeParse(input.result);
      if (!r.success)
        throw poolFailure(
          `the private worker returned an invalid workspace result (${firstIssue(r.error)})`,
        );
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const prior = await trx
          .selectFrom('run_events')
          .select('payload')
          .where('run_id', '=', env.runId)
          .where('type', '=', 'WORKSPACE_PREPARED')
          .executeTakeFirst();
        if (prior) return { baseSha: (prior.payload as { baseSha: string }).baseSha };
        const cont = await runContinuation(trx, env);
        if (cont && r.data.baseSha !== cont.headSha)
          throw poolFailure(
            `the private worker prepared ${r.data.baseSha.slice(0, 12)}, not the reviewed head ${cont.headSha.slice(0, 12)} of pull request #${cont.number}`,
          );
        const pin = cont ? null : await runBaselinePin(trx, env);
        if (pin && r.data.baseSha !== pin.sha)
          throw poolFailure(
            `the private worker prepared ${r.data.baseSha.slice(0, 12)}, not the tested baseline ${pin.sha.slice(0, 12)}`,
          );
        await emit(trx, env, run.company_id, input.seq, 'WORKSPACE_PREPARED', {
          ...r.data,
          // ADR-0122: the branch this run publishes on (runs prepared before it record none).
          branch: runBranch(env.runId),
          ...(cont
            ? { defaultBranch: cont.baseBranch, continuation: continuationPayload(cont) }
            : {}),
          ...(pin ? baselinePayload(pin) : {}),
          workerPool: true,
        });
        return { baseSha: r.data.baseSha };
      });
    },

    /**
     * ADR-0132: the pool reported the working copy lost for a pending workspace operation. When a
     * worker able to rebuild and run it in one job is online, returns that job's input: the same
     * operation (re-authorized against the run's stored grants, its tool effect already committed)
     * with the pinned base, its archive digest and every verified recorded write; the expected
     * state is the run's committed state. Otherwise (only older workers online, or records too
     * large for one job) `legacy`: rebuild with a separate preparation, as before. A corrupt
     * record fails here (WorkspaceRecordInvalid), before anything is dispatched.
     */
    async poolRecoveryPlan(input: {
      token: string;
      seq: number;
      /** The delegate runTool returned for the call (recorded in the workflow history). */
      delegate: { name: string; workspaceState?: string } & Record<string, unknown>;
    }): Promise<{ recovery: Record<string, unknown> } | { legacy: true }> {
      const env = envelope(input.token, envelopeKey);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        if (run.cancel_requested_at) throw cancelRequested();
        await poolOf(trx, deps, run);
        const d = input.delegate;
        const decision = authorizeToolCall(grantOf(d.name), run.effective_tools, TOOL_SPECS);
        const effect = await trx
          .selectFrom('run_effect_authorizations')
          .select('id')
          .where('run_id', '=', env.runId)
          .where('kind', '=', 'tool')
          .where('seq', '=', input.seq)
          .executeTakeFirst();
        if (!decision.allowed || !effect || !WORKSPACE_OPS.includes(d.name))
          throw ApplicationFailure.nonRetryable(
            `the ${d.name} call at #${input.seq} is not an authorized workspace operation of this run`,
            'EnvelopeRejected',
          );
        const prepared = await trx
          .selectFrom('run_events')
          .select('payload')
          .where('run_id', '=', env.runId)
          .where('type', '=', 'WORKSPACE_PREPARED')
          .executeTakeFirst();
        const state = await committedState(trx, env);
        if (!prepared || !state || state !== d.workspaceState)
          throw poolFailure("the operation's workspace state is not the run's committed state");
        if (!run.worker_pool_id) return { legacy: true as const };
        const online = await trx
          .selectFrom('worker_pool_versions')
          .select('version')
          .where('pool_id', '=', run.worker_pool_id)
          .where(
            'last_seen_at',
            '>',
            sql<Date>`now() - make_interval(secs => ${POOL_OFFLINE_AFTER_SECONDS})`,
          )
          .execute();
        if (!online.some((v) => !poolWorkerLacks(v.version).includes('workspace_recovery')))
          return { legacy: true as const };
        const p = prepared.payload as { baseSha: string; tarballSha256: string };
        const writes = await recordedWrites(trx, env);
        // ADR-0159: where the run recorded the compact rebuild at start and a worker that
        // verifies it is online, the job carries the latest content of each changed path and
        // its manifest instead of every write (the lease claim gives it only to such a worker).
        const compact =
          (await runOffers(trx, env)).features.includes(COMPACT_RECOVERY) &&
          online.some((v) => poolWorkerHas(v.version, 'compact_recovery'));
        const recovery = compact
          ? poolCompactRecovery(d, p, writes, input.seq)
          : {
              ...d,
              recovery: {
                baseSha: p.baseSha,
                tarballSha256: p.tarballSha256,
                writes,
                operation: { seq: input.seq },
              },
            };
        if (Buffer.byteLength(JSON.stringify(recovery)) > POOL_JOB_MAX_BYTES)
          return { legacy: true as const };
        return { recovery };
      });
    },

    /**
     * Pool runs: records a workspace tool result from the pool (TOOL_SUCCEEDED/TOOL_FAILED), after
     * re-validating it. Written content is stored from the model's own call arguments; test logs
     * are stored as artifacts like on the platform.
     */
    async poolToolRecord(input: {
      token: string;
      seq: number;
      name: string;
      arguments: Record<string, unknown>;
      result: unknown;
    }): Promise<{ content: string; refusal?: ToolRefusal; read?: WorkspaceRead }> {
      const env = envelope(input.token, envelopeKey);
      const name = input.name.slice(0, 64);
      const parsed = PoolWorkspaceToolResult.safeParse(input.result);
      const outcome = await withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const invalid = async (why: string) => {
          const error = `the private worker returned an invalid ${name} result (${why})`;
          await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_FAILED', { tool: name, error });
          return { fail: poolFailure(error) };
        };
        try {
          await poolOf(trx, deps, run);
        } catch (e) {
          await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_FAILED', {
            tool: name,
            error: (e as Error).message,
          });
          return { fail: e as ApplicationFailure };
        }
        if (!parsed.success) return invalid(firstIssue(parsed.error));
        const r = parsed.data;
        if (r.status === 'lost') return invalid('the working copy was lost');
        if (r.status === 'unsupported' && name === 'run_tests') {
          const error = `this private worker does not offer the ${r.runner} test runner of the repository's test profile`;
          await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_FAILED', { tool: name, error });
          return { content: toolError(error) };
        }
        if (r.status === 'error') {
          // ADR-0137: the pool's refusal of a workspace call is deterministic (path, size,
          // missing file); its message is untrusted and only digested and classified here.
          const refusal = await refusalOf(trx, env, name, input.arguments, r.message);
          await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_FAILED', {
            tool: name,
            error: r.message,
            ...(refusal
              ? { refusal: refusal.code, argumentsSha256: argumentsDigest(input.arguments) }
              : {}),
          });
          return { content: toolError(r.message), ...(refusal ? { refusal } : {}) };
        }
        let data: unknown;
        let extra: Record<string, unknown>;
        if (name === 'workspace_list' && r.status === 'listed') {
          // ADR-0127: a page must say whether the listing is complete; one that does not is
          // from an older pool and is never shown as a complete listing.
          if (r.total === undefined || r.next === undefined)
            return invalid(
              'no completeness or continuation; the private worker is older than this platform',
            );
          const state = await committedState(trx, env);
          let dir: string;
          try {
            dir = listingDir(input.arguments.path);
          } catch {
            return invalid('a listing of an invalid directory');
          }
          const problem = state
            ? pageProblem(
                { files: r.files, total: r.total, next: r.next },
                dir,
                { runId: env.runId, state },
                input.arguments.cursor,
              )
            : 'the working copy is not prepared';
          if (problem) return invalid(problem);
          data = {
            path: dir,
            files: r.files,
            total: r.total,
            complete: r.next === null,
            nextCursor: r.next,
          };
          extra = { count: r.files.length, total: r.total, complete: r.next === null };
        } else if (name === 'workspace_read' && r.status === 'read_window') {
          // ADR-0136: a page is accepted only as asked: path, position, size bounds, continuation.
          const state = await committedState(trx, env);
          let req;
          let rel: string;
          try {
            req = readRequest(input.arguments);
            rel = readPath(input.arguments.path);
          } catch {
            return invalid('a page for an invalid request');
          }
          if (!isBoundedRead(input.arguments)) return invalid('a page for a whole-file read');
          const problem = state
            ? windowProblem(r, rel, { runId: env.runId, state }, req)
            : 'the working copy is not prepared';
          if (problem) return invalid(problem);
          // ADR-0151: where the run's records hold the file's content, the page and its
          // revision must be exactly that content's.
          const known = finalFiles(await recordedWrites(trx, env)).find((f) => f.path === rel);
          // ADR-0164: a file the run deleted has no page.
          if (known?.content === null) return invalid('a page of a file the run deleted');
          if (known) {
            const bytes = Buffer.from(known.content, 'utf8');
            if (
              bytes.length !== r.size ||
              !bytes.subarray(r.start, r.end).equals(Buffer.from(r.content, 'utf8'))
            )
              return invalid("a page that the run's recorded content of the file does not give");
            if (typeof r.revision === 'string' && r.revision !== fileRevision(bytes))
              return invalid("a revision that is not the run's recorded content of the file");
          }
          const page = {
            path: r.path,
            content: r.content,
            start: r.start,
            end: r.end,
            size: r.size,
            complete: r.complete,
            nextCursor: r.next,
          };
          // ADR-0147: a page that holds the whole file names its revision.
          data =
            r.revision !== undefined
              ? { ...page, revision: r.revision }
              : page.start === 0 && page.complete && (await editOffered(trx, env))
                ? { ...page, revision: fileRevision(page.content) }
                : page;
          extra = {
            ...windowEvent(page),
            ...(r.revision !== undefined ? { revision: r.revision } : {}),
          };
        } else if (name === WORKSPACE_SEARCH_TOOL && r.status === 'searched') {
          // ADR-0151: a search page is accepted only as asked: directory, order, bounds and a
          // continuation bound to this run, literal and state; a match in a file whose content
          // the run's records hold must be at that content's literal.
          const state = await committedState(trx, env);
          let req;
          try {
            req = searchRequest(input.arguments);
          } catch {
            return invalid('a search for an invalid request');
          }
          const problem = state
            ? searchProblem(r, req, { runId: env.runId, state })
            : 'the working copy is not prepared';
          if (problem) return invalid(problem);
          const files = new Map(
            finalFiles(await recordedWrites(trx, env)).map((f) => [f.path, f.content]),
          );
          const literal = Buffer.from(req.literal, 'utf8');
          for (const m of r.matches) {
            const content = files.get(m.path);
            // ADR-0164: a file the run deleted holds no match.
            if (content === null) return invalid('a match in a file the run deleted');
            if (
              content !== undefined &&
              !Buffer.from(content, 'utf8')
                .subarray(m.start, m.start + literal.length)
                .equals(literal)
            )
              return invalid("a match that the run's recorded content of the file does not hold");
          }
          const page = {
            path: r.path,
            matches: r.matches,
            filesScanned: r.filesScanned,
            bytesScanned: r.bytesScanned,
            binaryFiles: r.binaryFiles,
            exhaustive: r.exhaustive,
            nextCursor: r.next,
          };
          data = page;
          extra = { ...searchEvent(page, req.literal), workerPool: true };
        } else if (name === WORKSPACE_CHILDREN_TOOL && r.status === 'children') {
          // ADR-0156: a page of entries is accepted only as asked: directory, order, bounds, a
          // continuation bound to this run, directory and state; and every entry the run's
          // recorded files imply in the range of names it covers.
          const state = await committedState(trx, env);
          let req;
          try {
            req = childrenRequest(input.arguments);
          } catch {
            return invalid('a listing for an invalid request');
          }
          const problem = state
            ? childrenProblem(
                r,
                req,
                { runId: env.runId, state },
                // ADR-0164: a path the run deleted implies no entry.
                writtenFiles(finalFiles(await recordedWrites(trx, env))).map((f) => f.path),
              )
            : 'the working copy is not prepared';
          if (problem) return invalid(problem);
          const page = {
            path: r.path,
            entries: r.entries,
            complete: r.next === null,
            nextCursor: r.next,
          };
          data = page;
          extra = { ...childrenEvent(page), workerPool: true };
        } else if (name === 'workspace_read' && r.status === 'read') {
          if (isBoundedRead(input.arguments))
            return invalid(
              'a whole file for a page request; the private worker is older than this platform',
            );
          if (r.path !== input.arguments.path) return invalid('a different file was read');
          // ADR-0164: a file the run deleted cannot be read.
          if (
            finalFiles(await recordedWrites(trx, env)).some(
              (f) => f.path === path.posix.normalize(r.path) && f.content === null,
            )
          )
            return invalid('a read of a file the run deleted');
          data = {
            path: r.path,
            content: r.content,
            ...((await editOffered(trx, env)) ? { revision: fileRevision(r.content) } : {}),
          };
          extra = { path: r.path, bytes: Buffer.byteLength(r.content) };
        } else if (name === 'workspace_write' && r.status === 'written') {
          const content = input.arguments.content;
          const asked = typeof input.arguments.path === 'string' ? input.arguments.path : '';
          if (typeof content !== 'string' || r.path !== path.posix.normalize(asked))
            return invalid('a different file was written');
          // ADR-0159: a guarded write is recorded only when its precondition holds against what
          // the run's records know of the file.
          const guarded = (await runOffers(trx, env)).features.includes(WRITE_PRECONDITION);
          if (guarded) {
            let ok: boolean;
            try {
              const guard = writeGuardRequest(input.arguments);
              const known = finalFiles(await recordedWrites(trx, env)).find(
                (f) => f.path === r.path,
              );
              if (known) guardHolds(r.path, guard, opSha(known.content));
              ok = true;
            } catch {
              ok = false;
            }
            if (!ok) return invalid("a write whose precondition the run's records refuse");
          }
          const art = await storeArtifact(
            trx,
            env,
            run.company_id,
            'file_content',
            'text/plain; charset=utf-8',
            content,
          );
          data = guarded
            ? {
                written: r.path,
                sha256: art.sha256,
                revision: art.sha256,
                ...(r.created !== undefined ? { created: r.created } : {}),
              }
            : { written: r.path, sha256: art.sha256 };
          extra = {
            path: r.path,
            artifactId: art.id,
            sha256: art.sha256,
            ...(guarded
              ? {
                  precondition:
                    typeof input.arguments.revision === 'string' ? 'revision' : 'absent',
                  ...(typeof input.arguments.revision === 'string'
                    ? { replaced: input.arguments.revision }
                    : {}),
                }
              : {}),
          };
        } else if (name === WORKSPACE_EDIT_TOOL && r.status === 'edited') {
          // ADR-0147: the pool's edited content is recorded only when it is self-consistent and,
          // where the run's records hold the file's content, exactly the edit recomputed here.
          let req;
          let rel: string;
          try {
            req = editRequest(input.arguments);
            rel = readPath(input.arguments.path);
          } catch {
            return invalid('an edit for an invalid request');
          }
          if (r.path !== rel) return invalid('a different file was edited');
          const bytes = Buffer.from(r.content, 'utf8');
          if (fileRevision(bytes) !== r.sha256)
            return invalid('content that does not match its digest');
          if (bytes.length > MAX_FILE_BYTES) return invalid('content over the write limit');
          if (!r.content.includes(req.newText)) return invalid('content without the replacement');
          const known = finalFiles(await recordedWrites(trx, env)).find((f) => f.path === rel);
          if (known) {
            let expected: string | null;
            try {
              // ADR-0164: a file the run deleted cannot be edited.
              expected =
                known.content === null
                  ? null
                  : applyEdit(Buffer.from(known.content, 'utf8'), req).content;
            } catch {
              expected = null;
            }
            if (expected !== r.content)
              return invalid("an edit that the run's recorded content of the file does not give");
          }
          const art = await storeArtifact(
            trx,
            env,
            run.company_id,
            'file_content',
            'text/plain; charset=utf-8',
            r.content,
          );
          data = { edited: rel, sha256: art.sha256, bytes: bytes.length };
          extra = {
            path: rel,
            artifactId: art.id,
            sha256: art.sha256,
            bytes: bytes.length,
            revision: req.revision,
            workerPool: true,
          };
        } else if (name === WORKSPACE_DELETE_TOOL && r.status === 'deleted') {
          // ADR-0164: recorded only for the path and revision the call named, and only when the
          // run offers the deletion and its records do not refuse it (a path it wrote or deleted
          // has its last operation's state).
          let revision: string;
          let rel: string;
          try {
            revision = deleteRequest(input.arguments).revision;
            rel = readPath(input.arguments.path);
          } catch {
            return invalid('a deletion for an invalid request');
          }
          if (r.path !== rel) return invalid('a different file was deleted');
          if (r.previous !== revision) return invalid('a deletion from another revision');
          if (!(await runOffers(trx, env)).tools.includes(WORKSPACE_DELETE_TOOL))
            return invalid('a deletion on a run that does not offer it');
          const known = finalFiles(await recordedWrites(trx, env)).find((f) => f.path === rel);
          try {
            if (known) deleteHolds(rel, revision, opSha(known.content));
          } catch {
            return invalid("a deletion that the run's records refuse");
          }
          data = { deleted: rel, revision };
          extra = { path: rel, deleted: true, previous: revision, workerPool: true };
        } else if (name === 'run_tests' && r.status === 'tested') {
          const profile = await runTestProfile(trx, env);
          const log = testLog(r.sandbox, profile.runner);
          const art = await storeArtifact(
            trx,
            env,
            run.company_id,
            'test_log',
            'text/plain; charset=utf-8',
            log,
          );
          const report = testReport(profile, r.sandbox, art.sha256);
          data = {
            command: report.command,
            outcome: report.outcome,
            tests: report.tests,
            exitCode: r.sandbox.exitCode,
            timedOut: r.sandbox.timedOut,
            outputTail: log.slice(-4000),
          };
          extra = {
            exitCode: r.sandbox.exitCode,
            outcome: report.outcome,
            artifactId: art.id,
            workerPool: true,
          };
        } else {
          return invalid(`unexpected ${r.status} result for this tool`);
        }
        await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_SUCCEEDED', {
          tool: name,
          ...extra,
          resultPreview: preview(JSON.stringify(data)),
        });
        // ADR-0169: a re-checked successful read, keyed for the repeated-read cutoff.
        const read = name === 'workspace_read' ? readIdentity(input.arguments, data) : undefined;
        return { content: untrusted(name, data), ...(read ? { read } : {}) };
      });
      if ('fail' in outcome) throw outcome.fail;
      return outcome;
    },

    /** Pool runs: what to publish (the recorded files), or the PR already opened, or nothing. */
    async poolPublishPlan(input: {
      token: string;
      taskTitle: string;
      /** The publication's sequence number (absent from workflows started before 0079). */
      seq?: number;
      /** ADR-0122: the run's one repair is still available (absent: never offered). */
      repair?: boolean;
      /** ADR-0179: the run's one correction is still available (absent: never offered). */
      correct?: boolean;
    }): Promise<
      | { existing: { url: string; number: number } }
      | { nothing: true }
      | { publish: PoolPublishInput }
      | { repair: { message: string } }
      | { withheld: { reason: string } }
      | { unchanged: Unchanged }
    > {
      const env = envelope(input.token, envelopeKey);
      // ADR-0092: publication is authorized (committed) before the pool is asked to publish.
      await authorizeEffect(db, env, {
        kind: 'publication',
        seq: input.seq ?? 0,
        name: 'pull_request',
      });
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const existing = await trx
          .selectFrom('pull_requests')
          .select(['url', 'number'])
          .where('run_id', '=', env.runId)
          .executeTakeFirst();
        if (existing) return { existing };
        // ADR-0169: a retried plan of the attempt that withheld the publication returns that.
        const held = input.seq !== undefined ? await withheldAt(trx, env, input.seq + 1) : null;
        if (held) return { withheld: { reason: withheldReason(held.report, held.revision) } };
        // ADR-0122: a retried plan of the attempt that offered the repair returns that repair.
        const first = await repairRequested(trx, env);
        if (first && input.seq !== undefined && first.seq === input.seq + 1)
          return {
            repair: {
              message: repairMessage(
                first.payload.report,
                await artifactText(trx, first.payload.artifactId),
              ),
            },
          };
        await poolOf(trx, deps, run);
        const task = await trx
          .selectFrom('tasks')
          .select('repository_id')
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        const target = await codingTarget(
          trx,
          task.repository_id,
          run,
          {
            db: deps.db,
            keyring: deps.secretKeyring ?? null,
            log: deps.log,
          },
          deps.repoFor,
        );
        const prepared = await trx
          .selectFrom('run_events')
          .select('payload')
          .where('run_id', '=', env.runId)
          .where('type', '=', 'WORKSPACE_PREPARED')
          .executeTakeFirst();
        if (!target || !prepared) return { nothing: true as const };
        // ADR-0179: a retried plan of the attempt that found no change returns that decision.
        const missing =
          input.seq !== undefined ? await changeMissingAt(trx, env, input.seq + 1) : null;
        if (missing) return { unchanged: unchangedOutcome(missing) };
        // ADR-0127: verified records; a missing or corrupt artifact stops the publication here.
        const writes = await recordedWrites(trx, env);
        const files = finalFiles(writes);
        const p = prepared.payload as {
          baseSha: string;
          defaultBranch: string;
          continuation?: PreparedContinuation;
          branch?: unknown;
        };
        const requireChange = run.repository_change_required === true;
        // ADR-0179: nothing recorded changes nothing; decided here, no pool job needed. A run
        // that judges a recorded tree needs a sequence-fenced plan (every run since 0079).
        if (writes.length === 0 && requireChange && input.seq !== undefined)
          return {
            unchanged: await recordChangeMissing(
              trx,
              env,
              input.seq,
              {
                revision: workspaceRevision(p.baseSha, []),
                baseSha: p.baseSha,
                operations: 0,
                paths: 0,
              },
              input.correct === true,
              (seq, type, payload) => emit(trx, env, run.company_id, seq, type, payload),
            ),
          };
        if (writes.length === 0) return { nothing: true as const };
        // ADR-0136: built by the same function the write-time size check measures.
        return {
          publish: poolPublication({
            runId: env.runId,
            repo: poolRepo(env, target),
            prepared: p,
            files,
            taskTitle: input.taskTitle,
            testProfile: await runTestProfile(trx, env),
            // ADR-0122: one repair per run, never after one was offered.
            repair: input.repair === true && !first,
            // ADR-0169: the run's pinned choice; only a release that has it takes the job.
            onlyIfGreen: run.publish_only_if_green === true,
            // ADR-0179: likewise (1.4.0); absent from every publication of an older run.
            requireChange: requireChange && input.seq !== undefined,
          }),
        };
      });
    },

    /**
     * Pool runs: records the pool's publication after re-validating it (the pull request must be
     * in the run's repository): test log artifact, SANDBOX_EXECUTED, the PR row, evidence, PR_OPENED.
     * ADR-0122: the pool's tested workspace revision must be the one the run recorded; a repair
     * the pool returned is accepted only when it was asked for and the platform's own report is
     * repairable; a conflict is recorded (PUBLICATION_CONFLICT) and fails the run.
     */
    async poolPublishRecord(input: {
      token: string;
      seq: number;
      plan: PoolPublishInput;
      result: unknown;
      /** ADR-0179: the run's one correction is still available (absent: never offered). */
      correct?: boolean;
    }): Promise<
      | { url: string; number: number; testsPassed: boolean | null }
      | { repair: { message: string } }
      | { withheld: { reason: string } }
      | { unchanged: Unchanged }
    > {
      const env = envelope(input.token, envelopeKey);
      const r = PoolPublished.safeParse(input.result);
      if (!r.success || r.data.status === 'lost')
        throw poolFailure(
          `the private worker returned an invalid publication result (${r.success ? 'the working copy was lost' : firstIssue(r.error)})`,
        );
      const pub = r.data;
      const outcome = await withRunTx(
        db,
        env,
        async (
          trx,
        ): Promise<
          | { url: string; number: number; testsPassed: boolean | null }
          | { repair: { message: string } }
          | { withheld: { reason: string } }
          | { unchanged: Unchanged }
          | { conflict: string }
        > => {
          const run = await runRow(trx, env);
          const existing = await trx
            .selectFrom('pull_requests')
            .select(['url', 'number'])
            .where('run_id', '=', env.runId)
            .executeTakeFirst();
          if (existing) return { url: existing.url, number: existing.number, testsPassed: null };
          // ADR-0169: a retried record of the attempt that withheld the publication returns that.
          const held = await withheldAt(trx, env, input.seq + 1);
          if (held) return { withheld: { reason: withheldReason(held.report, held.revision) } };
          const first = await repairRequested(trx, env);
          // A retried record of the attempt that offered the repair returns that repair.
          if (first && first.seq === input.seq + 1)
            return {
              repair: {
                message: repairMessage(
                  first.payload.report,
                  await artifactText(trx, first.payload.artifactId),
                ),
              },
            };
          // ADR-0179: a retried record of the attempt that found no change returns that.
          const missing = await changeMissingAt(trx, env, input.seq + 1);
          if (missing) return { unchanged: unchangedOutcome(missing) };
          if (pub.status === 'unchanged') {
            // Only a judgement the run asked for, of exactly the recorded files it was given.
            if (input.plan.requireChange !== true || !run.repository_change_required)
              throw poolFailure(
                'the private worker reported an unchanged publication the run did not ask it to judge',
              );
            const writes = await recordedWrites(trx, env);
            const files = finalFiles(writes);
            const revision = workspaceRevision(input.plan.baseSha, files);
            if (
              pub.revision !== revision ||
              !input.plan.files ||
              workspaceRevision(input.plan.baseSha, input.plan.files) !== revision
            )
              throw poolFailure(
                'the private worker judged another workspace revision than the run recorded',
              );
            await poolOf(trx, deps, run);
            return {
              unchanged: await recordChangeMissing(
                trx,
                env,
                input.seq,
                {
                  revision,
                  baseSha: input.plan.baseSha,
                  operations: writes.length,
                  paths: files.length,
                },
                input.correct === true,
                (seq, type, payload) => emit(trx, env, run.company_id, seq, type, payload),
              ),
            };
          }
          const task = await trx
            .selectFrom('tasks')
            .select('repository_id')
            .where('id', '=', run.task_id)
            .executeTakeFirstOrThrow();
          const target = await codingTarget(
            trx,
            task.repository_id,
            run,
            {
              db: deps.db,
              keyring: deps.secretKeyring ?? null,
              log: deps.log,
            },
            deps.repoFor,
          );
          if (!target) throw poolFailure('the task has no repository');
          if (pub.status === 'published') {
            const problem = publicationProblem(pub.pr, target, pub.recovered === true);
            if (problem)
              throw poolFailure(`the private worker returned an invalid publication: ${problem}`);
          }
          // Re-checked at record time (as for steps and tools): a revoked pool's publication is refused.
          await poolOf(trx, deps, run);
          // ADR-0074: the report is computed here from the pool's raw output for the run's own
          // snapshotted profile; the pool's own pass/fail claim is not taken.
          const profile = await runTestProfile(trx, env);
          if (pub.testRunner !== profile.runner)
            throw poolFailure(
              `the private worker ran ${pub.testRunner}, not the run's test profile ${profile.runner}`,
            );
          // ADR-0122: the report is bound to the revision the run recorded (last write per path).
          const recorded = new Map<string, string | null>();
          for (const w of await recordedWrites(trx, env)) recorded.set(w.path, w.content);
          const revision = workspaceRevision(
            input.plan.baseSha,
            [...recorded].map(([path, content]) => ({ path, content })),
          );
          if (pub.revision !== undefined && pub.revision !== revision)
            throw poolFailure(
              'the private worker tested another workspace revision than the run recorded',
            );
          // ADR-0127: a clean-copy publication is bound to the files it was given.
          if (
            input.plan.files &&
            (pub.revision === undefined ||
              workspaceRevision(input.plan.baseSha, input.plan.files) !== revision)
          )
            throw poolFailure(
              'the private worker did not report the revision of the recorded files it was given',
            );
          // ADR-0164: a publication that carried a deletion names the deletions it made: each a
          // deletion the run recorded, at most once. Anything else is refused before any record.
          const asked = new Set(
            (input.plan.files ?? []).filter((f) => f.content === null).map((f) => f.path),
          );
          const deleted = pub.deleted ?? [];
          if (asked.size > 0 && pub.deleted === undefined)
            throw poolFailure(
              'the private worker did not report the deletions of the recorded files it was given',
            );
          if (
            new Set(deleted.map((d) => d.path)).size !== deleted.length ||
            deleted.some((d) => !asked.has(d.path))
          )
            throw poolFailure('the private worker reported a deletion the run did not record');
          const del = deleted.length ? { deleted } : {};
          const log = pub.sandbox
            ? testLog(pub.sandbox, profile.runner)
            : unsupportedLog(profile.runner);
          const prepared = await trx
            .selectFrom('run_events')
            .select('payload')
            .where('run_id', '=', env.runId)
            .where('type', '=', 'WORKSPACE_PREPARED')
            .executeTakeFirst();
          const continuation = (
            prepared?.payload as { continuation?: PreparedContinuation } | undefined
          )?.continuation;
          const art = await storeArtifact(
            trx,
            env,
            run.company_id,
            'test_log',
            'text/plain; charset=utf-8',
            log,
          );
          const report = testReport(profile, pub.sandbox, art.sha256);
          const passed = report.passed;
          if (pub.status === 'repair') {
            if (input.plan.repair !== true || first || !repairableFailure(report, pub.sandbox))
              throw poolFailure(
                'the private worker withheld the publication although no repair was available for this report',
              );
            await emit(trx, env, run.company_id, input.seq, 'SANDBOX_EXECUTED', {
              purpose: 'pre-publish verification',
              exitCode: report.exitCode,
              timedOut: report.timedOut,
              artifactId: art.id,
              report,
              revision,
              ...del,
              repair: 'offered',
              workerPool: true,
            });
            await emit(trx, env, run.company_id, input.seq + 1, 'TEST_REPAIR_REQUESTED', {
              revision,
              artifactId: art.id,
              logSha256: art.sha256,
              report,
              workerPool: true,
            });
            return { repair: { message: repairMessage(report, log) } };
          }
          // ADR-0169: a withheld publication only when it was asked for and the platform's own
          // report of the final revision did not pass; a pool that published although it was
          // asked to withhold a failing tree is refused (its provider writes stay unresolved).
          const onlyIfGreen = input.plan.onlyIfGreen === true;
          if (pub.status === 'withheld' && (!onlyIfGreen || passed))
            throw poolFailure(
              'the private worker withheld the publication although the run did not ask it to for this report',
            );
          if ((pub.status === 'published' || pub.status === 'conflict') && onlyIfGreen && !passed)
            throw poolFailure(
              'the private worker published although the run publishes only if the final tests pass and they did not',
            );
          await emit(trx, env, run.company_id, input.seq, 'SANDBOX_EXECUTED', {
            purpose: 'pre-publish verification',
            exitCode: report.exitCode,
            timedOut: report.timedOut,
            artifactId: art.id,
            report,
            revision,
            ...del,
            ...(first ? { repair: 'after_repair' } : {}),
            ...(pub.status === 'withheld' ? { publication: 'withheld' } : {}),
            workerPool: true,
          });
          if (pub.status === 'withheld') {
            await emit(trx, env, run.company_id, input.seq + 1, 'PUBLICATION_WITHHELD', {
              revision,
              artifactId: art.id,
              logSha256: art.sha256,
              report,
              ...del,
              ...(first ? { afterRepair: true } : {}),
              workerPool: true,
            });
            return { withheld: { reason: withheldReason(report, revision) } };
          }
          if (pub.status === 'conflict') {
            const message = conflictMessage(pub.conflict.kind);
            await emit(trx, env, run.company_id, input.seq + 1, 'PUBLICATION_CONFLICT', {
              ...pub.conflict,
              message,
              revision,
              workerPool: true,
              correlationId: correlationOf(run),
            });
            return { conflict: message };
          }
          // The platform's own report is authoritative: a pool (e.g. an older build) that opened
          // the pull request ready for review although the tests did not pass is recorded as such,
          // never echoed as a correctly kept draft.
          const readyDespiteTests = poolReadyDespiteTests(report, pub.draft);
          const repaired = first ? repairSummary(first.payload, revision) : null;
          // ADR-0122: an older pool build does not verify what it recovers; the evidence says so.
          const verified = pub.treeSha !== undefined;
          const plan = input.plan;
          const prRow = await trx
            .insertInto('pull_requests')
            .values({
              tenant_id: env.tenantId,
              company_id: run.company_id,
              repository_id: target.repositoryId,
              task_id: run.task_id,
              run_id: env.runId,
              number: pub.pr.number,
              url: pub.pr.url,
              head_branch: plan.branch,
              head_sha: pub.commitSha,
              base_branch: plan.defaultBranch,
              base_sha: continuation?.baseSha ?? plan.baseSha,
              state: pub.pr.state,
              observed_at: new Date(),
              continues_pull_request_id: continuation?.pullRequestId ?? null,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          await trx
            .insertInto('evidence_records')
            .values([
              {
                tenant_id: env.tenantId,
                company_id: run.company_id,
                subject_type: 'pull_request',
                subject_id: prRow.id,
                evidence_type: 'pull_request',
                origin: 'github',
                artifact_uri: pub.pr.url,
                summary: JSON.stringify({
                  number: pub.pr.number,
                  headSha: pub.commitSha,
                  ...(verified ? { treeSha: pub.treeSha } : { publicationVerified: false }),
                  baseSha: continuation?.baseSha ?? plan.baseSha,
                  branch: plan.branch,
                  files: plan.paths,
                  ...del,
                  draft: pub.draft,
                  revision,
                  ...(pub.recovered ? { recovered: true } : {}),
                  ...(readyDespiteTests ? { readyDespiteTests } : {}),
                  ...(continuation
                    ? { continues: { number: continuation.number, headSha: continuation.headSha } }
                    : {}),
                  workerPool: true,
                }),
                verifier_id: run.agent_id,
              },
              {
                tenant_id: env.tenantId,
                company_id: run.company_id,
                subject_type: 'pull_request',
                subject_id: prRow.id,
                evidence_type: 'provider_test',
                origin: `sandbox:${report.command} (private worker pool)`,
                artifact_uri: `artifact:${art.id}`,
                content_sha256: art.sha256,
                summary: JSON.stringify({
                  ...report,
                  revision,
                  ...(verified ? { treeSha: pub.treeSha } : {}),
                  ...del,
                  ...(repaired ? { testRepair: repaired } : {}),
                }),
                verifier_id: run.agent_id,
              },
            ])
            .execute();
          await emit(trx, env, run.company_id, input.seq + 1, 'PR_OPENED', {
            url: pub.pr.url,
            number: pub.pr.number,
            headSha: pub.commitSha,
            ...(verified ? { treeSha: pub.treeSha } : {}),
            branch: plan.branch,
            testsPassed: passed,
            testOutcome: report.outcome,
            draft: pub.draft,
            revision,
            ...del,
            ...(pub.recovered ? { recovered: true } : {}),
            ...(repaired ? { testRepair: repaired } : {}),
            ...(readyDespiteTests ? { readyDespiteTests } : {}),
            ...(continuation ? { continuesNumber: continuation.number } : {}),
            workerPool: true,
            correlationId: correlationOf(run),
          });
          return { url: pub.pr.url, number: pub.pr.number, testsPassed: passed };
        },
      );
      // ADR-0122: the conflict is recorded (committed above); the run ends failed with it.
      if ('conflict' in outcome) throw publicationConflict(outcome.conflict);
      return outcome;
    },

    /** Records the outcome exactly once and moves the task (never to accepted, WORK-005). */
    async finishRun(input: {
      token: string;
      seq: number;
      outcome: Outcome;
      usage: RunUsage;
      output?: string;
      reason?: string;
      /** ADR-0097: the answer that ended the run could not be acted on. */
      incomplete?: { kind: 'truncated' | 'empty' | 'filtered'; finishReason: string | null };
      /** ADR-0102: the answer that ended the run took it over its token limit. */
      tokenLimit?: { limit: number; used: number };
      /** ADR-0137: the run repeated one deterministic workspace refusal after a correction. */
      repeatedRefusal?: { tool: string; code: string; seqs: number[] };
      /** ADR-0169: the run repeated the same successful workspace reads after a correction. */
      repeatedRead?: { tool: string; path: string; seqs: number[] };
      /** ADR-0137: the indispensable model-step job was over the pool job limit. */
      jobTooLarge?: { bytes: number; limitBytes: number; messages: number };
      /** ADR-0184: the calls of the answer that ended the run sharing one ID (positions). */
      ambiguousToolCalls?: { calls: number; positions: number[][] };
      /** ADR-0189: the answer that ended the run asked for more tool calls than were left. */
      oversizedToolBatch?: { requested: number; remaining: number; limit: number };
      /** ADR-0184: the event that decided an empty-change or withheld ending. */
      decidedBy?: { kind: 'repositoryChangeMissing' | 'publicationWithheld'; seq: number };
    }): Promise<void> {
      const env = envelope(input.token, envelopeKey);
      // ADR-0069: a hold still open at the end may have been sent (a crash after authorization).
      await closeRunHolds(db, env, 'the run ended with this call unsettled; it may have been sent');
      let recorded: Outcome = input.outcome;
      await withRunTx(db, env, async (trx) => {
        // Locked: a cancellation committing meanwhile is seen here, never after (ADR-0092).
        const run = await trx
          .selectFrom('agent_runs')
          .selectAll()
          .where('id', '=', env.runId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!run)
          throw ApplicationFailure.nonRetryable('run not found for this envelope', 'RunNotFound');
        if (run.state !== 'queued' && run.state !== 'running') return; // already finished (retry)
        // ADR-0092: once cancellation was requested the run ends cancelled, whatever a late
        // worker reports; work already authorized keeps its evidence (events, output, charge).
        const outcome: Outcome = run.cancel_requested_at ? 'cancelled' : input.outcome;
        recorded = outcome;
        const reason =
          outcome !== input.outcome
            ? `cancelled by a person; the run had reached ${input.outcome.replace('_', ' ')}${input.reason ? ` (${input.reason})` : ''}`
            : input.reason;
        const state =
          outcome === 'completed_unverified'
            ? 'succeeded'
            : outcome === 'cancelled'
              ? 'cancelled'
              : 'failed';
        const nextTask =
          outcome === 'completed_unverified'
            ? 'in_review'
            : outcome === 'cancelled'
              ? 'ready'
              : 'failed';
        // ADR-0093: the conditional terminal write shared with outcome recovery; losing it means
        // the outcome was already recorded, so nothing else is written.
        const ended = await endRunOnce(trx, run.id, {
          state,
          outcome,
          usage: JSON.stringify(input.usage),
          output: input.output ? input.output.slice(0, 20_000) : null,
          failureReason: reason ?? null,
        });
        if (!ended) return;
        // ADR-0184: the deciding event is cited only when this run recorded it, of that kind
        // (for an empty change: the decision that ended the run, with no correction offered).
        const decided = input.decidedBy
          ? await trx
              .selectFrom('run_events')
              .select('seq')
              .where('run_id', '=', env.runId)
              .where('seq', '=', input.decidedBy.seq)
              .where(
                'type',
                '=',
                input.decidedBy.kind === 'repositoryChangeMissing'
                  ? 'REPOSITORY_CHANGE_MISSING'
                  : 'PUBLICATION_WITHHELD',
              )
              .where(
                sql<boolean>`${input.decidedBy.kind === 'publicationWithheld'} OR payload->>'correction' = 'none'`,
              )
              .executeTakeFirst()
          : undefined;
        const eventType: RunEventType =
          outcome === 'completed_unverified'
            ? 'RUN_COMPLETED'
            : outcome === 'cancelled'
              ? 'RUN_CANCELLED'
              : outcome === 'budget_exhausted'
                ? 'BUDGET_EXHAUSTED'
                : 'RUN_FAILED';
        await emit(trx, env, run.company_id, input.seq, eventType, {
          outcome,
          ...(reason ? { reason: reason.slice(0, 500) } : {}),
          ...(input.output ? { outputPreview: preview(input.output) } : {}),
          ...(input.incomplete
            ? {
                incompleteAnswer: input.incomplete.kind,
                ...(input.incomplete.finishReason
                  ? { finishReason: input.incomplete.finishReason }
                  : {}),
              }
            : {}),
          ...(input.tokenLimit
            ? { tokenLimit: input.tokenLimit.limit, tokensUsed: input.tokenLimit.used }
            : {}),
          ...(input.repeatedRefusal
            ? {
                repeatedRefusal: {
                  tool: input.repeatedRefusal.tool.slice(0, 64),
                  code: input.repeatedRefusal.code.slice(0, 40),
                  seqs: input.repeatedRefusal.seqs.slice(0, 100),
                },
              }
            : {}),
          ...(input.repeatedRead
            ? {
                repeatedRead: {
                  tool: input.repeatedRead.tool.slice(0, 64),
                  path: input.repeatedRead.path.slice(0, 1024),
                  seqs: input.repeatedRead.seqs.slice(0, 100),
                },
              }
            : {}),
          ...(input.jobTooLarge ? { jobTooLarge: input.jobTooLarge } : {}),
          ...(input.ambiguousToolCalls
            ? {
                ambiguousToolCalls: {
                  calls: input.ambiguousToolCalls.calls,
                  positions: input.ambiguousToolCalls.positions
                    .slice(0, 32)
                    .map((g) => g.slice(0, 32)),
                },
              }
            : {}),
          ...(input.oversizedToolBatch
            ? {
                oversizedToolBatch: {
                  requested: input.oversizedToolBatch.requested,
                  remaining: input.oversizedToolBatch.remaining,
                  limit: input.oversizedToolBatch.limit,
                },
              }
            : {}),
          ...(decided && input.decidedBy && outcome === 'failed'
            ? { [input.decidedBy.kind]: { seq: decided.seq } }
            : {}),
          usage: input.usage,
        });
        const task = await trx
          .selectFrom('tasks')
          .select(['state'])
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        // ADR-0092: the task moves only while this run still owns it: its latest move into
        // running was made for this run.
        const owns = await sql<{
          owns: boolean;
        }>`SELECT auth.current_run_owns_task() AS owns`.execute(trx);
        if (task.state === 'running' && owns.rows[0]?.owns === true) {
          await trx
            .updateTable('tasks')
            .set({ state: nextTask })
            .where('id', '=', run.task_id)
            .execute();
          await trx
            .insertInto('task_transitions')
            .values({
              tenant_id: env.tenantId,
              company_id: run.company_id,
              task_id: run.task_id,
              from_state: 'running',
              to_state: nextTask,
              actor_type: 'agent',
              actor_id: run.agent_id,
              reason: `run ${outcome.replace('_', ' ')}`,
              run_id: run.id,
              correlation_id: correlationOf(run),
            })
            .execute();
        }
        const correlation = correlationOf(run);
        await trx
          .insertInto('audit_events')
          .values({
            tenant_id: env.tenantId,
            actor_type: 'agent',
            actor_id: run.agent_id,
            action: 'agent_run.finished',
            resource_type: 'agent_run',
            resource_id: run.id,
            correlation_id: correlation,
            event_metadata: JSON.stringify({
              outcome,
              usage: input.usage,
              taskId: run.task_id,
            }),
          })
          .execute();
        await trx
          .insertInto('outbox_events')
          .values({
            tenant_id: env.tenantId,
            event_type: 'AgentRunFinished',
            aggregate_type: 'agent_run',
            aggregate_id: run.id,
            aggregate_version: 1,
            payload: JSON.stringify({
              runId: run.id,
              taskId: run.task_id,
              outcome,
              correlationId: correlation,
            }),
          })
          .execute();
      });
      deps.log.info({ runId: env.runId, outcome: recorded }, 'run finished');
    },

    /** Coding runs: downloads the repository at its default-branch head into the run workspace. */
    async prepareWorkspace(input: { token: string; seq: number }): Promise<{ baseSha: string }> {
      const env = envelope(input.token, envelopeKey);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const task = await trx
          .selectFrom('tasks')
          .select('repository_id')
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        const target = await codingTarget(
          trx,
          task.repository_id,
          run,
          {
            db: deps.db,
            keyring: deps.secretKeyring ?? null,
            log: deps.log,
          },
          deps.repoFor,
        );
        if (!target)
          throw ApplicationFailure.nonRetryable(
            'this task has no repository',
            'RepositoryNotReady',
          );
        const r = await prepareWorkspace(trx, env, target, input.seq, (seq, type, payload) =>
          emit(trx, env, run.company_id, seq, type, payload),
        );
        return { baseSha: r.baseSha };
      });
    },

    /** Coding runs: verifies in the sandbox, commits on a run branch and opens the pull request. */
    async publishChanges(input: {
      token: string;
      seq: number;
      taskTitle: string;
      /** ADR-0122: the run's one repair is still available (absent: never offered). */
      repair?: boolean;
      /** ADR-0179: the run's one correction is still available (absent: never offered). */
      correct?: boolean;
    }): Promise<PublishOutcome> {
      const env = envelope(input.token, envelopeKey);
      // ADR-0092: publication is authorized (committed) before any repository write.
      await authorizeEffect(db, env, { kind: 'publication', seq: input.seq, name: 'pull_request' });
      const outcome = await withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const task = await trx
          .selectFrom('tasks')
          .select('repository_id')
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        const target = await codingTarget(
          trx,
          task.repository_id,
          run,
          {
            db: deps.db,
            keyring: deps.secretKeyring ?? null,
            log: deps.log,
          },
          deps.repoFor,
        );
        if (!target) return null;
        return publishChanges(
          trx,
          env,
          run,
          target,
          input.taskTitle,
          input.seq,
          (seq, type, payload) => emit(trx, env, run.company_id, seq, type, payload),
          // ADR-0169: the run's pinned choice (never the workflow's).
          {
            repair: input.repair === true,
            onlyIfGreen: run.publish_only_if_green === true,
            // ADR-0179: the run's pinned choice (never the workflow's); the correction is the
            // workflow's allowance.
            requireChange: run.repository_change_required === true,
            correct: input.correct === true,
          },
        );
      });
      if (!outcome) return null;
      // ADR-0122: the conflict is recorded (committed above); the run ends failed with it.
      if (outcome.kind === 'conflict') throw publicationConflict(outcome.message);
      if (outcome.kind === 'repair') return { repair: { message: outcome.message } };
      if (outcome.kind === 'withheld') return { withheld: { reason: outcome.reason } };
      if (outcome.kind === 'unchanged')
        return { unchanged: { correction: outcome.correction, reason: outcome.reason } };
      return { url: outcome.url, number: outcome.number, testsPassed: outcome.testsPassed };
    },
  };
}

export type Activities = ReturnType<typeof createActivities>;

async function executeTool(
  trx: Transaction<DB>,
  companyId: string,
  taskId: string,
  name: string,
  args: Record<string, unknown>,
  /** ADR-0107: the run's pinned brief; null on runs queued before briefs were pinned. */
  brief: RunBriefSnapshot | null,
): Promise<unknown> {
  switch (name) {
    case 'catalog_search': {
      const q = typeof args.query === 'string' ? args.query.trim() : '';
      if (q.length < 2 || q.length > 100)
        throw new ToolInputError('query must be 2-100 characters');
      const r = await searchCatalog(trx, companyId, q, 20);
      return { coverage: 'registered_only', truncated: r.truncated, matches: r.items };
    }
    case 'task_details': {
      const t = await trx
        .selectFrom('tasks')
        .select(['title', 'description', 'acceptance_criteria', 'state'])
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow();
      // Pull requests earlier runs opened for this task, as last observed (not live).
      const prs = await trx
        .selectFrom('pull_requests')
        .select(['number', 'url', 'state', 'head_sha', 'checks_status', 'observed_at'])
        .where('task_id', '=', taskId)
        .orderBy('created_at')
        .execute();
      // ADR-0107: the brief the run was queued with, not later edits; state and pull requests
      // are as they are now.
      return {
        title: brief?.title ?? t.title,
        description: brief?.description ?? t.description,
        acceptanceCriteria: brief?.acceptanceCriteria ?? t.acceptance_criteria,
        ...(brief
          ? {
              requirements: brief.requirements.map((r) => ({
                key: r.key,
                version: r.version,
                statement: r.statement,
              })),
            }
          : {}),
        state: t.state,
        pullRequests: prs.map((p) => ({
          number: p.number,
          url: p.url,
          state: p.state,
          headSha: p.head_sha,
          checks: p.checks_status,
          observedAt: p.observed_at.toISOString(),
        })),
      };
    }
    default:
      throw new ToolInputError(`tool ${name} is not implemented`);
  }
}
