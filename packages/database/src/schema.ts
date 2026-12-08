import type { ColumnType, Generated } from 'kysely';
import type {
  CompanyStatus,
  ConnectionProvider,
  MembershipState,
  PrincipalRole,
  ProjectStatus,
  RunOutcome,
  RunState,
  TaskState,
} from '@aicos/domain';

type CreatedAt = ColumnType<Date, never, never>;
type Json = ColumnType<unknown, string, string>;

export interface TenantsTable {
  id: string;
  slug: string;
  name: string;
  created_at: CreatedAt;
}

export interface MembershipsTable {
  tenant_id: string;
  user_id: string;
  role: PrincipalRole;
  state: Generated<MembershipState>;
  joined_at: CreatedAt;
  /** Optimistic-concurrency version of a suspension request (ADR-0096, migration 0083). */
  version: ColumnType<number, never, never>;
}

/** One owner's suspension of a membership: immutable (ADR-0096, migration 0083). */
export interface MembershipSuspensionsTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  suspended_by: string;
  reason: string;
  created_at: CreatedAt;
}

/** One owner's reinstatement, ending one suspension: immutable (ADR-0101, migration 0088). */
export interface MembershipReinstatementsTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  suspension_id: string;
  reinstated_by: string;
  reason: string;
  created_at: CreatedAt;
}

export interface CompaniesTable {
  id: Generated<string>;
  tenant_id: string;
  slug: string;
  name: string;
  status: Generated<CompanyStatus>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface ProjectsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  slug: string;
  name: string;
  description: Generated<string>;
  status: Generated<ProjectStatus>;
  objective_id: ColumnType<string | null, string | null | undefined, string | null>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
  blueprint_version_id: ColumnType<string | null, string | null | undefined, never>;
  blueprint_key: ColumnType<string | null, string | null | undefined, never>;
}

export interface AuditEventsTable {
  id: Generated<string>;
  tenant_id: string;
  actor_type: 'human' | 'agent' | 'service';
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  correlation_id: string;
  event_metadata: Json;
  created_at: CreatedAt;
}

export interface OutboxEventsTable {
  id: Generated<string>;
  tenant_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: number;
  payload: Json;
  created_at: CreatedAt;
  published_at: Date | null;
  /** Derived from the aggregate by a trigger (0017); null for tenant-level events. */
  company_id: ColumnType<string | null, never, never>;
  next_attempt_at: ColumnType<Date, never, Date>;
  claim_token: ColumnType<string | null, never, string | null>;
  claimed_until: ColumnType<Date | null, never, Date | null>;
}

export interface IdempotencyKeysTable {
  user_id: string;
  key: string;
  method: string;
  path: string;
  request_hash: string;
  status_code: number;
  response_body: Json;
  created_at: CreatedAt;
}

type Ro<T> = ColumnType<T, T, never>;
type Env = 'development' | 'staging' | 'production';
type Classification = 'public' | 'internal' | 'confidential' | 'restricted';

export interface DepartmentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  slug: string;
  name: string;
  parent_department_id: ColumnType<string | null, string | null | undefined, string | null>;
  manager_user_id: ColumnType<string | null, string | null | undefined, string | null>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
  blueprint_version_id: ColumnType<string | null, string | null | undefined, never>;
  blueprint_key: ColumnType<string | null, string | null | undefined, never>;
}

export type ObjectiveStatus = 'proposed' | 'active' | 'achieved' | 'abandoned';
export interface ObjectivesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  title: string;
  description: Generated<string>;
  owner_user_id: string;
  status: Generated<ObjectiveStatus>;
  /** `date` column. Select it as `target_date::text` (YYYY-MM-DD); pg would build a local Date. */
  target_date: string | null;
  version: ColumnType<number, never, never>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface ProductsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  slug: string;
  name: string;
  description: Generated<string>;
  owner_department_id: string | null;
  lifecycle: Generated<'idea' | 'building' | 'live' | 'maintained' | 'retired'>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface ApplicationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  product_id: string;
  owning_project_id: string;
  owning_department_id: string | null;
  on_call_user_id: ColumnType<string | null, string | null | undefined, string | null>;
  slug: string;
  name: string;
  description: Generated<string>;
  lifecycle_state: Generated<'planned' | 'development' | 'live' | 'deprecated' | 'retired'>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface RepositoriesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  provider: 'github' | 'local_git';
  owner_name: string;
  repo_name: string;
  provider_repo_id: string | null;
  default_branch: string | null;
  visibility: Generated<'public' | 'private' | 'unknown'>;
  source_system: 'manual' | 'github' | 'local_git';
  source_uri: string;
  verification_status: Generated<'unverified' | 'verified' | 'stale' | 'unreachable'>;
  observed_at: Date | null;
  connection_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_by: string;
  created_at: CreatedAt;
}

export type InterfaceProtocol = 'openapi' | 'asyncapi' | 'json_schema_event';

export interface InterfacesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  /** Set at creation, never changed (ADR-0044). */
  protocol: ColumnType<InterfaceProtocol, InterfaceProtocol | undefined, never>;
  slug: string;
  name: string;
  description: Generated<string>;
  classification: Generated<Classification>;
  /** Where the contract lives in source (LIF-010): both or neither. */
  source_repository_id: ColumnType<string | null, string | null | undefined, string | null>;
  source_path: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: CreatedAt;
}

export interface InterfaceVersionsTable {
  id: Generated<string>;
  tenant_id: Ro<string>;
  company_id: Ro<string>;
  application_id: Ro<string>;
  interface_id: Ro<string>;
  semantic_version: Ro<string>;
  contract_digest: Ro<string>;
  contract: ColumnType<unknown, string, never>;
  operations: ColumnType<unknown, string, never>;
  environments: Ro<Env[]>;
  required_scopes: ColumnType<string[], string[] | undefined, never>;
  published_by: Ro<string>;
  published_at: CreatedAt;
  /** Lifecycle (CAP-015): active → deprecated → retired, forward only; contract columns never change. */
  lifecycle: ColumnType<VersionLifecycle, never, VersionLifecycle>;
  deprecated_at: ColumnType<Date | null, never, Date>;
  /** `date`; select as text. */
  sunset_date: ColumnType<string | null, never, string>;
  replacement_version_id: ColumnType<string | null, never, string | null>;
  retired_at: ColumnType<Date | null, never, Date>;
  lifecycle_version: ColumnType<number, never, never>;
}
export type VersionLifecycle = 'active' | 'deprecated' | 'retired';

export interface DataAssetsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  owning_application_id: string;
  slug: string;
  name: string;
  description: Generated<string>;
  schema_ref: string | null;
  classification: Generated<Classification>;
  supported_access_methods: ColumnType<string[], string[] | undefined, never>;
  created_at: CreatedAt;
}

export interface EvidenceRecordsTable {
  id: Generated<string>;
  tenant_id: Ro<string>;
  company_id: Ro<string>;
  subject_type: Ro<string>;
  subject_id: Ro<string>;
  evidence_type: Ro<string>;
  origin: Ro<string>;
  artifact_uri: ColumnType<string | null, string | null | undefined, never>;
  content_sha256: ColumnType<string | null, string | null | undefined, never>;
  summary: ColumnType<unknown, string | undefined, never>;
  verifier_id: Ro<string>;
  observed_at: ColumnType<Date, Date | undefined, never>;
  created_at: CreatedAt;
}

/** What one ci_check evidence record of a pull request covered (ADR-0071). Immutable. */
export interface CiCheckObservationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  evidence_id: string;
  pull_request_id: string;
  head_sha: string;
  status: 'success' | 'failure';
  completeness: 'complete' | 'truncated' | 'unavailable';
  observed_runs: number;
  reported_total: number | null;
  check_run_ids: string[];
  content_sha256: string;
  created_at: CreatedAt;
}

/** ADR-0116: one observed pull request state change (immutable). */
export interface PullRequestStateChangesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  pull_request_id: string;
  from_state: 'open' | 'closed' | 'merged';
  to_state: 'open' | 'closed' | 'merged';
  observed_at: Date;
  provider_head_sha: string;
  provider_merge_commit_sha: string | null;
  provider_merged_at: Date | null;
  provider_merged_by: string | null;
  via: 'refresh' | 'approved_merge';
  actor_type: 'human' | 'service';
  actor_id: string;
  created_at: CreatedAt;
}

export interface DependencyEdgesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  consumer_application_id: string;
  provider_application_id: string;
  interface_version_id: string;
  environment: Env;
  provenance:
    'declared' | 'verified_contract' | 'verified_code' | 'observed_runtime' | 'inferred_candidate';
  evidence_id: string | null;
  verified_at: Date | null;
  created_by: string;
  created_at: CreatedAt;
  retired_at: Date | null;
}

export interface AgentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  department_id: string | null;
  reports_to_agent_id: ColumnType<string | null, string | null | undefined, string | null>;
  slug: string;
  name: string;
  role_title: string;
  instructions: string;
  instructions_digest: string;
  allowed_tools: string[];
  /** Ordered, preferred first (RUN-008). */
  model_routes: string[];
  /** Private worker pool for model, workspace and sandbox activities (RUN-012); null = platform. */
  worker_pool_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** Design role (DES-002). */
  design_role: Generated<'creative_director' | 'product_designer' | 'none'>;
  status: Generated<'active' | 'paused' | 'retired'>;
  version: ColumnType<number, never, never>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
  blueprint_version_id: ColumnType<string | null, string | null | undefined, never>;
  blueprint_key: ColumnType<string | null, string | null | undefined, never>;
}

export interface ExecutionPoliciesTable {
  tenant_id: string;
  company_id: string;
  allowed_tools: string[];
  allowed_model_routes: string[];
  max_steps: number;
  max_tool_calls: number;
  max_total_tokens: number;
  max_duration_seconds: number;
  /** Integer micro-dollars; pg returns int8 as a string. */
  max_cost_micros: ColumnType<string, number | undefined, number>;
  routing: ColumnType<
    'ordered' | 'observed',
    'ordered' | 'observed' | undefined,
    'ordered' | 'observed'
  >;
  sandbox_network: ColumnType<'none', never, never>;
  version: ColumnType<number, never, never>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

export interface TasksTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  title: string;
  description: Generated<string>;
  acceptance_criteria: ColumnType<string[], string, string>;
  state: Generated<TaskState>;
  assignee_agent_id: string | null;
  repository_id: ColumnType<string | null, string | null | undefined, string | null>;
  design_brief_id: ColumnType<string | null, string | null | undefined, string | null>;
  reviewer_user_id: ColumnType<string | null, string | null | undefined, string | null>;
  source: Generated<TaskSource>;
  source_ref: ColumnType<string | null, string | null | undefined, string | null>;
  version: ColumnType<number, never, never>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
  blueprint_version_id: ColumnType<string | null, string | null | undefined, never>;
  blueprint_key: ColumnType<string | null, string | null | undefined, never>;
  /** 0095: the version at which the current reviewer was named; the database's (trigger). */
  reviewer_assigned_version: ColumnType<number | null, never, never>;
  reviewer_assigned_at: ColumnType<Date | null, never, never>;
}

export interface TaskTransitionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  task_id: string;
  from_state: TaskState;
  to_state: TaskState;
  actor_type: 'human' | 'agent' | 'service';
  actor_id: string;
  reason: string;
  run_id: string | null;
  correlation_id: string;
  /** Review only (0044, 0064): the run this rework rejected or acceptance accepted. */
  reviewed_run_id: ColumnType<string | null, string | null | undefined, never>;
  created_at: CreatedAt;
}

/**
 * ADR-0163 (migration 0146): a task's named reviewer asks one teammate about one cited record (a
 * run of the task, or evidence of the task, its runs or pull requests), bound to the review the
 * task is in. Final once it leaves `open`; `ended` only by the database when the review ends or
 * changes hands. Never deleted.
 */
export interface TaskReviewQuestionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  task_id: string;
  review_transition_id: string;
  reviewer_user_id: string;
  assignee_user_id: string;
  run_id: string | null;
  evidence_id: string | null;
  question: string;
  status: ColumnType<'open' | 'answered' | 'withdrawn' | 'ended', never, 'answered' | 'withdrawn'>;
  answer: ColumnType<string | null, never, string | null>;
  answered_at: ColumnType<Date | null, never, never>;
  end_reason: ColumnType<'withdrawn' | 'review_ended' | 'reviewer_changed' | null, never, never>;
  ended_at: ColumnType<Date | null, never, never>;
  ended_by: ColumnType<string | null, never, never>;
  created_at: CreatedAt;
  /** ADR-0172 (0155): the stranded question this one was asked again in place of. */
  replaces_question_id: ColumnType<string | null, string | null | undefined, never>;
  /** ADR-0178 (0161): why its teammate returned it to the reviewer (once; never cleared). */
  return_reason: ColumnType<string | null, never, string>;
  /** ADR-0178 (0161): when it was returned (set by the database with the reason). */
  returned_at: ColumnType<Date | null, never, never>;
}

/** ADR-0172 (0155): a reviewer marked an answer to their question seen (immutable, own rows). */
export interface TaskReviewAnswerReadsTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  question_id: string;
  user_id: string;
  seen_at: ColumnType<Date, never, never>;
}

/** ADR-0176 (0159): a team's decision on accepted work after a knowledge correction (immutable). */
export interface KnowledgeAcceptanceReviewsTable {
  tenant_id: string;
  id: Generated<string>;
  company_id: string;
  knowledge_item_id: string;
  transition_id: string;
  task_id: string;
  reviewed_run_id: string;
  correction_kind: 'superseded' | 'invalidated';
  successor_id: string | null;
  head_id: string | null;
  head_invalidated: Generated<boolean>;
  outcome: 'no_change' | 'follow_up';
  reason: string | null;
  follow_up_task_id: string | null;
  created_by: string;
  created_at: CreatedAt;
}

/** Evidence a rework transition cites (0044): a snapshot of the immutable evidence row. */
export interface TaskTransitionEvidenceTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  transition_id: string;
  evidence_id: string;
  evidence_type: string;
  origin: string;
  artifact_uri: string | null;
  summary: ColumnType<Record<string, unknown>, string, never>;
  /** The cited record's digest and observation time (0064; null on earlier citations). */
  content_sha256: ColumnType<string | null, string | null | undefined, never>;
  observed_at: ColumnType<Date | null, Date | null | undefined, never>;
  created_by: string;
  created_at: CreatedAt;
}

/** What exactly a person accepted (0064, ADR-0073). One immutable row per acceptance. */
export interface TaskAcceptanceReceiptsTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  transition_id: string;
  source: 'review' | 'capability_delivery';
  task_version: number;
  task_title: string;
  acceptance_criteria: ColumnType<string[], string, never>;
  reviewer_id: string;
  review_basis: 'named_reviewer' | 'reviewer' | 'sole_reviewer' | null;
  reason: string;
  reviewed_run_id: string | null;
  evidence_basis: 'cited' | 'none_cited' | 'not_stated';
  pull_request_id: string | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_head_sha: string | null;
  pr_checks_status: string | null;
  pr_checks_head_sha: string | null;
  /** How the pull request was chosen (0067); null on receipts written before it. */
  pr_selection: 'reviewed' | 'none_reviewed' | 'not_stated' | null;
  /** Digest of the frozen pull request head and CI read (0067). */
  pr_observation_sha256: string | null;
  /**
   * The task description as accepted (0118, ADR-0131); `''` when it had none. Null only on
   * receipts written before 0118, which never captured it.
   */
  task_description: string | null;
  created_at: CreatedAt;
}

/** A reviewer's assessment of one frozen acceptance criterion (0092, ADR-0105). Immutable. */
export interface TaskAcceptanceCriterionAssessmentsTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  transition_id: string;
  /** Zero-based position in the receipt's acceptance_criteria. */
  position: number;
  criterion: string;
  assessment: 'supported' | 'unassessed';
  created_by: string;
  created_at: CreatedAt;
}

/** A citation of the same acceptance that supports one assessed criterion (0092, ADR-0105). */
export interface TaskAcceptanceCriterionEvidenceTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  transition_id: string;
  position: number;
  evidence_id: string;
  created_by: string;
  created_at: CreatedAt;
}

/** One person's advance authorization for one run once a task's dependencies clear (0044). */
export interface TaskRunIntentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  task_id: string;
  agent_id: string;
  task_version: number;
  expires_at: Date;
  state: Generated<'active' | 'consumed' | 'cancelled' | 'failed'>;
  created_by: string;
  created_at: CreatedAt;
  consumed_at: Date | null;
  run_id: string | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  failed_at: Date | null;
  failure_code:
    | 'expired'
    | 'task_changed'
    | 'author_not_allowed'
    | 'not_ready'
    | 'source_unavailable'
    /** 0157 (ADR-0174): the run could no longer withhold a failing publication. */
    | 'publish_gate_unavailable'
    | null;
  failure_reason: string | null;
  /** 0115: one repair of a failing final test for the run it starts (ADR-0128). */
  test_repair: ColumnType<boolean, boolean | undefined, never>;
  /** 0153 (ADR-0170): the earlier attempt whose files the run starts from (all four or none). */
  start_from_run_id: ColumnType<string | null, string | null | undefined, never>;
  start_from_terminal_seq: ColumnType<number | null, number | null | undefined, never>;
  start_from_manifest_digest: ColumnType<string | null, string | null | undefined, never>;
  start_from_base_sha: ColumnType<string | null, string | null | undefined, never>;
  /** 0157 (ADR-0174): publish only if the final tests pass, for the run it starts (ADR-0169). */
  publish_only_if_green: ColumnType<boolean, boolean | undefined, never>;
  /** 0162 (ADR-0179): the run it starts must leave a net repository change before review. */
  repository_change_required: ColumnType<boolean, boolean | undefined, never>;
}

export interface RunUsage {
  steps: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  /** Integer micro-dollars (OPS-002); absent on runs from before migration 0015 (backfilled). */
  costMicros?: number;
}

/** What a run may use, fixed when it is queued (RUN-010). */
export interface RunAuthzCtx {
  /** Execution policy version (0 = defaults). */
  policyVersion: number;
  /** Effective tools: agent grants ∩ policy ∩ implemented and available for the task. */
  tools: string[];
  connectionIds: string[];
  grantIds: string[];
}

/** Which workers may execute a run or planning run (0068, ADR-0081). */
export type ExecutionRoute = 'legacy' | 'ledger';

export interface AgentRunsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  task_id: string;
  agent_id: string;
  agent_version: number;
  instructions_digest: string;
  model_provider: string;
  model_id: string;
  adapter_id: string;
  workflow_id: string;
  state: Generated<RunState>;
  outcome: RunOutcome | null;
  limits: ColumnType<RunLimits, string, string>;
  effective_tools: string[];
  /** Ordered route candidates (RUN-008/009). */
  model_routes: string[];
  routing: 'ordered' | 'observed';
  /** @aicos/agent-runtime package version that served the run (RUN-011). */
  adapter_version: ColumnType<string, string | undefined, string>;
  /** `{}` on runs queued before migration 0015. */
  authz_ctx: ColumnType<Partial<RunAuthzCtx>, string, never>;
  /** Private worker pool the run was queued for (RUN-012); null = platform worker. */
  worker_pool_id: ColumnType<string | null, string | null | undefined, never>;
  usage: ColumnType<RunUsage, string | undefined, string>;
  output: string | null;
  failure_reason: string | null;
  initiated_by: string;
  /** X-Request-Id of the request that queued the run (0027); null on earlier runs. */
  correlation_id: ColumnType<string | null, string | null | undefined, never>;
  /** The rework transition whose feedback the run was given (0044); null = none. */
  feedback_transition_id: ColumnType<string | null, string | null | undefined, never>;
  /** The repository test profile the database snapshotted at insert (0060); null = no repository. */
  test_profile: ColumnType<RunTestProfile | null, never, never>;
  /** 0068: `ledger` = only spend-ledger workers may execute it (ADR-0081); never updated. */
  execution_route: ColumnType<ExecutionRoute, ExecutionRoute | undefined, never>;
  cancel_requested_at: Date | null;
  /** 0079: who asked first; written once with cancel_requested_at (ADR-0092). */
  cancel_requested_by: ColumnType<string | null, never, string>;
  /** 0079: started_at + limits.maxDurationSeconds, set by the database when the run starts. */
  deadline_at: ColumnType<Date | null, never, never>;
  /** 0089: prompt inputs pinned at queue time (ADR-0102); null on runs queued before it. */
  agent_name_snapshot: ColumnType<string | null, string | null | undefined, never>;
  role_title_snapshot: ColumnType<string | null, string | null | undefined, never>;
  instructions_snapshot: ColumnType<string | null, string | null | undefined, never>;
  /** 0093: the task brief pinned at queue time (ADR-0107); null on runs queued before it. */
  brief_snapshot: ColumnType<RunBriefSnapshot | null, string | null | undefined, never>;
  /** 0109: one repair attempt for a failing final test (ADR-0122); pinned at queue time. */
  test_repair: ColumnType<boolean, boolean | undefined, never>;
  /** 0152: publish only if the final tests pass (ADR-0169); pinned at queue time. */
  publish_only_if_green: ColumnType<boolean, boolean | undefined, never>;
  /** 0162: a net repository change is required before review (ADR-0179); pinned at queue time. */
  repository_change_required: ColumnType<boolean, boolean | undefined, never>;
  /** 0115: the passing baseline check the run started from (ADR-0128); pinned at queue time. */
  baseline_check_id: ColumnType<string | null, string | null | undefined, never>;
  /** 0115: the commit that check tested; filled by the database from the check. */
  baseline_sha: ColumnType<string | null, never, never>;
  created_at: CreatedAt;
  started_at: Date | null;
  ended_at: Date | null;
}

/** 0093 (ADR-0107): what `agent_run_brief(task)` returns and a run pins. */
export interface RunBriefSnapshot {
  title: string;
  description: string;
  acceptanceCriteria: string[];
  /** The title and description came from an external tracker issue (untrusted text). */
  trackerText: boolean;
  /** Agreed requirements directly linked to the task, in key order. */
  requirements: { id: string; key: string; version: number; statement: string }[];
}

export interface RunLimits {
  maxSteps: number;
  maxToolCalls: number;
  maxTotalTokens: number;
  maxDurationSeconds: number;
  /** Integer micro-dollars; absent on runs from before migration 0015 (backfilled). */
  maxCostMicros?: number;
}

export interface RunEventsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  run_id: string;
  seq: number;
  type: RunEventType;
  schema_version: Generated<number>;
  payload: ColumnType<Record<string, unknown>, string, never>;
  created_at: CreatedAt;
}

export const RUN_EVENT_TYPES = [
  'RUN_QUEUED',
  'RUN_STARTED',
  'MODEL_REQUESTED',
  'MODEL_COMPLETED',
  'MODEL_FAILED',
  'MODEL_FALLBACK',
  'TOOL_REQUESTED',
  'TOOL_ALLOWED',
  'TOOL_REJECTED',
  'TOOL_SUCCEEDED',
  'TOOL_FAILED',
  'BUDGET_EXHAUSTED',
  'RUN_CANCELLED',
  'RUN_FAILED',
  'RUN_COMPLETED',
  'WORKSPACE_PREPARED',
  'SANDBOX_EXECUTED',
  'ARTIFACT_RECORDED',
  'PR_OPENED',
  /** 0109 (ADR-0122): the failing pre-publication report went back to the run for a repair. */
  'TEST_REPAIR_REQUESTED',
  /** 0109 (ADR-0122): a retried publication found code other than the tested tree. */
  'PUBLICATION_CONFLICT',
  /** 0152 (ADR-0169): the final tests did not pass; nothing was written to the repository. */
  'PUBLICATION_WITHHELD',
  /** 0162 (ADR-0179): the final answer left no net repository change; nothing was published. */
  'REPOSITORY_CHANGE_MISSING',
] as const;
export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

export interface ConnectionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  provider: ConnectionProvider;
  display_name: string;
  credential_ref: string | null;
  webhook_secret_ref: string | null;
  alias: string | null;
  config: ColumnType<Record<string, unknown>, string | undefined, never>;
  allow_private_network: ColumnType<boolean, boolean | undefined, never>;
  /** MCP tools discovered on verify: [{ name, description, inputSchema }]. */
  discovered_tools: ColumnType<DiscoveredTool[], string | undefined, string>;
  read_only_tools: ColumnType<string[], string[] | undefined, string[]>;
  revoked_at: Date | null;
  revoked_by: string | null;
  status: Generated<'pending' | 'active' | 'failed' | 'revoked'>;
  account_login: string | null;
  capabilities: ColumnType<string[], string[] | undefined, string[]>;
  last_verified_at: Date | null;
  last_error: string | null;
  version: ColumnType<number, never, never>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface DiscoveredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface EventSubscriptionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  name: string;
  event_types: string[];
  target_url: string;
  secret_ref: string;
  status: Generated<'active' | 'revoked'>;
  version: ColumnType<number, never, never>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
  revoked_at: Date | null;
  revoked_by: string | null;
}

/** Tenant secret store (ADR-0047): ciphertext only; never a value. */
export interface TenantSecretsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  name: string;
  status: Generated<'active' | 'revoked'>;
  /** Set explicitly to the next version with a new value or revocation (bound into the AAD). */
  version: Generated<number>;
  value_ct: Buffer | null;
  data_key_ct: Buffer | null;
  key_version: number | null;
  created_by: string;
  created_at: CreatedAt;
  updated_by: string;
  updated_at: ColumnType<Date, never, never>;
  revoked_at: Date | null;
  revoked_by: string | null;
  last_used_at: Date | null;
}

export interface EventDeliveriesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  subscription_id: string;
  event_id: string;
  event_type: string;
  attempt: number;
  /** 1 for the original delivery; each requested redelivery starts the next round. */
  round: Generated<number>;
  outcome: 'delivered' | 'failed' | 'dead_lettered';
  response_status: number | null;
  error: string | null;
  duration_ms: number;
  attempted_at: ColumnType<Date, Date | undefined, never>;
}

/** A person's request to deliver a dead-lettered event again (one row per round). */
export interface EventRedeliveriesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  subscription_id: string;
  event_id: string;
  round: number;
  requested_by: string;
  requested_at: ColumnType<Date, never, never>;
}

export interface ModelEndpointsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  alias: string;
  base_url: string;
  credential_ref: string | null;
  price_per_1k_prompt_micros: number;
  price_per_1k_completion_micros: number;
  /** Send `store: true` so the provider retains the completion (ADR-0088); owner/admin only. */
  store_completions: Generated<boolean>;
  /** The destination whose retention was acknowledged (ADR-0225 / ADR-0088 addendum, 0206). */
  retention_ack_base_url: Generated<string | null>;
  version: ColumnType<number, never, never>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** Private outbound-only worker pool (RUN-012, ADR-0035). The API role never reads the digest. */
export interface WorkerPoolsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  name: string;
  /** `pool-<uuid>`: the pool's generated queue name (its jobs are leased over HTTPS, ADR-0046). */
  task_queue: string;
  token_sha256: ColumnType<never, string, never>;
  status: ColumnType<'active' | 'revoked', never, 'revoked'>;
  last_seen_at: ColumnType<Date | null, never, never>;
  last_version: ColumnType<string | null, never, never>;
  created_by: string;
  created_at: CreatedAt;
  revoked_at: ColumnType<Date | null, never, Date>;
  revoked_by: ColumnType<string | null, never, string>;
}

export type PoolJobKind =
  | 'model_step'
  | 'workspace_tool'
  | 'run_tests'
  | 'prepare_workspace'
  | 'publish'
  | 'baseline_tests'
  /** 0129 (ADR-0143): one tool-free planning call of a plan draft. */
  | 'plan_step';
export type PoolJobStatus = 'queued' | 'leased' | 'completed' | 'failed' | 'expired' | 'cancelled';

/** 0145 (ADR-0162): one lease of a pool job, recorded by a trigger on pool_jobs (read-only). */
export interface PoolJobAttemptsTable {
  tenant_id: ColumnType<string, never, never>;
  company_id: ColumnType<string, never, never>;
  pool_id: ColumnType<string, never, never>;
  job_id: ColumnType<string, never, never>;
  run_id: ColumnType<string | null, never, never>;
  attempt: ColumnType<number, never, never>;
  lease_id: ColumnType<string, never, never>;
  leased_at: ColumnType<Date, never, never>;
  /** The platform's last granted deadline of this lease. */
  granted_until: ColumnType<Date, never, never>;
  renewals: ColumnType<number, never, never>;
  last_renewed_at: ColumnType<Date | null, never, never>;
  ended_at: ColumnType<Date | null, never, never>;
  ended_as: ColumnType<'completed' | 'failed' | 'cancelled' | 'lease_ran_out' | null, never, never>;
}

/** 0145 (ADR-0162): a worker's report that it stopped one attempt (append-only, worker-attributed). */
export interface PoolJobStopReportsTable {
  tenant_id: ColumnType<string, never, never>;
  company_id: ColumnType<string, never, never>;
  pool_id: ColumnType<string, never, never>;
  job_id: ColumnType<string, never, never>;
  attempt: ColumnType<number, never, never>;
  lease_id: ColumnType<string, never, never>;
  reason: ColumnType<'lease_expired' | 'renewal_refused', never, never>;
  confirmed_until: ColumnType<Date | null, never, never>;
  mutations: ColumnType<unknown, never, never>;
  worker_version: ColumnType<string | null, never, never>;
  lease_held_at_receipt: ColumnType<boolean, never, never>;
  received_at: ColumnType<Date, never, never>;
}

/** 0153 (ADR-0170): a verified publication check attached to the run's task (append-only). */
export interface TaskPublicationEvidenceTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  task_id: string;
  run_id: string;
  authorization_kind: ColumnType<'publication', never, never>;
  authorization_seq: number;
  selected_check_id: string;
  observation_check_id: string;
  evidence_id: string;
  repository_id: string;
  pull_request_number: number;
  pull_request_url: string;
  head_sha: string;
  attached_by: string;
  attached_at: ColumnType<Date, never, never>;
}

/** 0150 (ADR-0167): a dated, read-only observation of a run's branch and pull request (append-only). */
export interface RunPublicationChecksTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  run_id: string;
  authorization_kind: ColumnType<'publication', never, never>;
  authorization_seq: number;
  repository_id: string;
  branch: string;
  outcome:
    | 'verified'
    | 'branch_without_pull_request'
    | 'branch_missing'
    | 'branch_other_parent'
    | 'branch_other_tree'
    | 'pull_request_head_moved'
    | 'pull_request_retargeted'
    | 'pull_request_closed'
    | 'pull_request_other_repository'
    | 'provider_unavailable'
    | 'incomplete_response';
  expected: unknown;
  observed: unknown;
  comparison: unknown;
  detail: string | null;
  pull_request_number: number | null;
  pull_request_url: string | null;
  checked_by: string;
  started_at: Date;
  checked_at: ColumnType<Date, never, never>;
}

/**
 * One unit of private-pool work (RUN-012, ADR-0046): inserted by the run-bound worker, leased and
 * answered by the pool over HTTPS through definer functions only.
 */
export interface PoolJobsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  pool_id: string;
  /** The run the job belongs to; null for a baseline check's job (0105). */
  run_id: ColumnType<string | null, string | undefined, never>;
  /** 0105: the baseline check the job belongs to (kind `baseline_tests`); null for a run's job. */
  baseline_check_id: ColumnType<string | null, string | undefined, never>;
  /** 0129 (ADR-0143): the plan draft the job belongs to (kind `plan_step`); null otherwise. */
  plan_draft_id: ColumnType<string | null, string | undefined, never>;
  seq: number;
  kind: PoolJobKind;
  input: ColumnType<unknown, string, never>;
  status: ColumnType<PoolJobStatus, never, PoolJobStatus>;
  attempts: ColumnType<number, never, never>;
  lease_id: ColumnType<string | null, never, string | null>;
  lease_expires_at: ColumnType<Date | null, never, Date | null>;
  leased_at: ColumnType<Date | null, never, never>;
  result: ColumnType<unknown, never, never>;
  error_type: ColumnType<string | null, never, string>;
  error_message: ColumnType<string | null, never, string>;
  retryable: ColumnType<boolean | null, never, boolean>;
  created_at: CreatedAt;
  finished_at: ColumnType<Date | null, never, Date>;
  /** 0079: the run's deadline, copied when the job is created; no lease runs past it. */
  deadline_at: ColumnType<Date | null, never, never>;
  /** 0116 (ADR-0129): a worker of a known-old release passed the job over (lease definer only). */
  passed_over_at: ColumnType<Date | null, never, never>;
  passed_over_version: ColumnType<string | null, never, never>;
  /** 0119 (ADR-0132, generated): input features only newer private worker releases know. */
  needs: ColumnType<string[], never, never>;
  /** 0119 (ADR-0132, generated): what the job does (the workspace tool's name, or the kind). */
  operation: ColumnType<string, never, never>;
}

/** 0116 (ADR-0129): a version the pool's workers reported, and when it was last seen. */
export interface WorkerPoolVersionsTable {
  tenant_id: string;
  company_id: string;
  pool_id: string;
  version: string;
  first_seen_at: ColumnType<Date, never, never>;
  last_seen_at: ColumnType<Date, never, never>;
}

export interface ModelCallStatsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  run_id: string;
  route: string;
  ok: boolean;
  latency_ms: number;
  /** pg returns int8 as a string. */
  cost_micros: ColumnType<string, number, never>;
  error: string | null;
  created_at: CreatedAt;
}

export interface ModelQualityStatsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  run_id: string;
  route: string;
  outcome: 'accepted' | 'rework';
  reviewed_by: string;
  created_at: CreatedAt;
}

export interface ArtifactsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  kind: 'screenshot' | 'test_log' | 'diff' | 'file_content' | 'prototype' | 'data_export';
  content_type:
    | 'image/png'
    | 'text/plain; charset=utf-8'
    | 'text/html; charset=utf-8'
    | 'text/csv; charset=utf-8';
  sha256: string;
  size_bytes: number;
  bytes: Buffer;
  run_id: string | null;
  created_at: CreatedAt;
}

export interface DesignBriefsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  title: string;
  problem: string;
  audience: string;
  journeys: ColumnType<string[], string, string>;
  acceptance_criteria: ColumnType<string[], string, string>;
  status: Generated<'exploring' | 'approved'>;
  approved_concept_id: string | null;
  /** Adopted design system version of the project at creation (DES-005). */
  design_system_version_id: ColumnType<string | null, string | null | undefined, never>;
  /** Implementation deviation above which a design re-review is needed (DES-006). */
  deviation_threshold: ColumnType<number, number | undefined, never>;
  version: ColumnType<number, never, never>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface DesignConceptsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  brief_id: string;
  title: string;
  rationale: string;
  prototype_artifact_id: string;
  author_type: 'human' | 'agent';
  author_id: string;
  run_id: string | null;
  render_status: Generated<'pending' | 'rendered' | 'failed'>;
  created_at: CreatedAt;
}

export interface DesignRendersTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  concept_id: string;
  viewport: 'desktop' | 'narrow';
  width: number;
  height: number;
  screenshot_artifact_id: string;
  a11y_critical: number;
  a11y_serious: number;
  a11y_violations: ColumnType<
    { id: string; impact: string | null; help: string; nodes: number }[],
    string,
    never
  >;
  renderer: string;
  design_system_version_id: ColumnType<string | null, string | null | undefined, never>;
  created_at: CreatedAt;
}

export type DesignRole = 'creative_director' | 'product_designer';

export interface MemberRolesTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  role: DesignRole;
  assigned_by: string;
  created_at: CreatedAt;
}

export interface DesignSystemsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  name: string;
  created_by: string;
  created_at: CreatedAt;
}

export interface DesignSystemVersionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  design_system_id: string;
  semver: string;
  tokens: ColumnType<Record<string, unknown>, string, never>;
  components: ColumnType<{ name: string; html: string; css: string }[], string, never>;
  digest: string;
  published_by: string;
  created_at: CreatedAt;
}

export interface ProjectDesignSystemsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  design_system_version_id: string;
  adopted_by: string;
  adopted_at: ColumnType<Date, Date | undefined, Date>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export type DesignImplReviewStatus =
  'passed' | 're_review_required' | 'deviation_approved' | 'deviation_rejected' | 'render_failed';

export interface DesignImplReviewsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  brief_id: string;
  concept_id: string;
  pull_request_id: string;
  html_artifact_id: string;
  design_system_version_id: string | null;
  /** Pull request head the review was taken at (DES-006). */
  head_sha: ColumnType<string | null, string, never>;
  status: DesignImplReviewStatus;
  deviation_score: number | null;
  threshold: number;
  new_blocking_a11y: number | null;
  failure_reason: string | null;
  renderer: string;
  requested_by: string;
  decided_by: ColumnType<string | null, null | undefined, string>;
  decision_notes: ColumnType<string | null, null | undefined, string>;
  decided_at: ColumnType<Date | null, null | undefined, Date>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface DesignImplRendersTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  review_id: string;
  viewport: 'desktop' | 'narrow';
  width: number;
  height: number;
  screenshot_artifact_id: string;
  concept_screenshot_artifact_id: string;
  deviation: number;
  differing_pixels: number;
  total_pixels: number;
  a11y_critical: number;
  a11y_serious: number;
  a11y_violations: ColumnType<
    { id: string; impact: string | null; help: string; nodes: number }[],
    string,
    never
  >;
  new_blocking: ColumnType<string[], string, never>;
  created_at: CreatedAt;
}

export interface DesignReviewsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  brief_id: string;
  concept_id: string;
  reviewer_id: string;
  decision: 'approved' | 'changes_requested';
  notes: string;
  created_at: CreatedAt;
}

export interface PullRequestsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  repository_id: string;
  task_id: string;
  run_id: string;
  number: number;
  url: string;
  head_branch: string;
  head_sha: string;
  base_branch: string;
  base_sha: string;
  state: 'open' | 'closed' | 'merged';
  checks_status: Generated<
    'unknown' | 'pending' | 'success' | 'failure' | 'neutral' | 'incomplete'
  >;
  checks: ColumnType<
    {
      /** GitHub check-run id (absent on reads before ADR-0071). */
      id?: string | null;
      name: string;
      status: string;
      conclusion: string | null;
      url: string | null;
      /** The GitHub App that produced the run (ADR-0079; absent on earlier reads). */
      app?: { id: string; slug: string | null } | null;
      startedAt?: string | null;
      completedAt?: string | null;
    }[],
    string | undefined,
    string
  >;
  /** The commit the last check read was for (ADR-0071; null while never read). */
  checks_head_sha: ColumnType<string | null, string | null | undefined, string | null>;
  checks_completeness: ColumnType<
    'complete' | 'truncated' | 'unavailable' | null,
    'complete' | 'truncated' | 'unavailable' | null | undefined,
    'complete' | 'truncated' | 'unavailable' | null
  >;
  /** The number of check runs GitHub reported for that commit, if it reported one. */
  checks_total: ColumnType<number | null, number | null | undefined, number | null>;
  observed_at: Date;
  needs_refresh: Generated<boolean>;
  /** The commit a merge produced (null unless merged and observed). */
  merge_commit_sha: ColumnType<string | null, string | null | undefined, string | null>;
  /** The pull request this replacement continues (0060, same task); null = none. */
  continues_pull_request_id: ColumnType<string | null, string | null | undefined, never>;
  created_at: CreatedAt;
}

export interface WebhookDeliveriesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  connection_id: string;
  delivery_id: string;
  event: string;
  payload_sha256: string;
  summary: ColumnType<Record<string, unknown>, string, never>;
  received_at: CreatedAt;
}

export interface InvitationsTable {
  id: Generated<string>;
  tenant_id: string;
  role: 'admin' | 'member' | 'auditor';
  code_sha256: string;
  note: Generated<string>;
  expires_at: Date;
  created_by: string;
  created_at: CreatedAt;
  redeemed_by: string | null;
  redeemed_at: Date | null;
  revoked_at: Date | null;
}

type EnvName = 'development' | 'staging' | 'production';

export interface AccessGrantsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  consumer_application_id: string;
  provider_application_id: string;
  interface_id: string;
  environment: EnvName;
  operations: string[];
  justification: string;
  status: Generated<'requested' | 'approved' | 'rejected' | 'revoked'>;
  requested_by: string;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  expires_at: Date | null;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface ServiceCredentialsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  client_id: string;
  secret_sha256: string;
  environment: EnvName;
  created_by: string;
  created_at: CreatedAt;
  revoked_at: Date | null;
}

/** A consumer reached through other assets (KNW-007), with the relations that lead to it. */
export interface IndirectConsumerRow {
  assetType: AssetType;
  assetId: string;
  name: string;
  depth: number;
  path: {
    fromType: AssetType;
    fromId: string;
    relation: AssetRelationType;
    toType: AssetType;
    toId: string;
  }[];
}

export interface ChangeProposalsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  interface_id: string;
  application_id: string;
  baseline_version_id: string;
  candidate_semantic_version: string;
  candidate_digest: string;
  candidate_contract_artifact_id: string;
  compatibility: 'compatible' | 'potentially_breaking' | 'breaking' | 'unknown';
  findings: ColumnType<
    { severity: string; rule: string; location: string; message: string }[],
    string,
    never
  >;
  rules_version: string;
  known_consumers: ColumnType<
    {
      edgeId: string;
      consumerApplicationId: string;
      consumerName: string;
      owningProjectId: string;
      semanticVersion: string;
      environment: string;
      provenance: string;
      migrationTaskId: string | null;
    }[],
    string,
    never
  >;
  coverage_note: string;
  indirect_consumers: ColumnType<IndirectConsumerRow[], string | undefined, never>;
  required_checks: ColumnType<string[], string, never>;
  status: Generated<'pending_review' | 'approved' | 'rejected' | 'superseded' | 'published'>;
  proposed_by: string;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  published_version_id: string | null;
  /** Migration plan approval (LIF-008): someone other than the proposer. */
  plan_approved_by: ColumnType<string | null, never, string>;
  plan_approved_at: ColumnType<Date | null, never, Date>;
  plan_approval_reason: ColumnType<string | null, never, string>;
  /** Per-version comparison (ADR-0070, migration 0056); NULL before it. Insert-only. */
  version_results: ColumnType<unknown[] | null, string | null, never>;
  /** sha256 of the evidence an approval approves (ADR-0070); NULL before 0056. Insert-only. */
  evidence_digest: ColumnType<string | null, string | null, never>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export type TaskSource =
  | 'human'
  | 'capability_request'
  | 'change_proposal'
  | 'incident'
  | 'tracker'
  | 'blueprint'
  | 'plan_draft';

export interface TaskDependenciesTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  depends_on_task_id: string;
  reason: string;
  created_at: CreatedAt;
}

export type CapabilityState =
  | 'draft'
  | 'submitted'
  | 'triage'
  | 'needs_clarification'
  | 'accepted'
  | 'rejected'
  | 'provider_in_progress'
  | 'provider_review'
  | 'published'
  | 'consumer_integration'
  | 'verified_closed'
  | 'cancelled'
  | 'expired';

export interface CapabilityRequestsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  requester_project_id: string;
  consumer_application_id: string;
  provider_application_id: string;
  provider_project_id: string;
  title: string;
  requested_outcome: string;
  acceptance_criteria: ColumnType<string[], string, never>;
  inspected_version_ids: ColumnType<string[], string[] | undefined, never>;
  gap_evidence: string;
  target_environment: EnvName;
  data_classification: 'public' | 'internal' | 'confidential' | 'restricted';
  priority: number;
  state: Generated<CapabilityState>;
  provider_task_id: string | null;
  delivered_version_id: string | null;
  alternative_version_id: string | null;
  escalated_at: Date | null;
  requested_by: string;
  /** Provider-side scheduling (CAP-013). `scheduled_for` is a `date`; select as text. */
  provider_priority: ColumnType<number | null, never, number | null>;
  scheduled_for: ColumnType<string | null, never, string | null>;
  capacity_note: ColumnType<string | null, never, string | null>;
  /** Provider-side consolidation (CAP-012): shares the primary's provider task and delivery. */
  consolidated_into_id: ColumnType<string | null, never, string>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface CapabilityRequestLinksTable {
  tenant_id: string;
  company_id: string;
  request_id: string;
  blocked_task_id: string;
  created_at: CreatedAt;
}

export interface CapabilityDecisionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  request_id: string;
  kind: string;
  actor_id: string;
  reason: string;
  from_state: string;
  to_state: string;
  evidence_id: string | null;
  provider_priority: ColumnType<number | null, number | null | undefined, never>;
  /** `date`; select as text. */
  scheduled_for: ColumnType<string | null, string | null | undefined, never>;
  capacity_note: ColumnType<string | null, string | null | undefined, never>;
  related_request_id: ColumnType<string | null, string | null | undefined, never>;
  created_at: CreatedAt;
}

/**
 * Who answers one provider question (ADR-0125, migration 0112): append-only; the latest row for a
 * clarification decision names its assignee, and with none the requester answers.
 */
export interface CapabilityQuestionAssignmentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  request_id: string;
  decision_id: string;
  /** The request version the assignment was made at (one per version). */
  request_version: number;
  assignee_id: string;
  previous_assignee_id: string;
  assigned_by: string;
  kind: 'handoff' | 'recovery';
  reason: string;
  created_at: CreatedAt;
}

export type ConsumerMigrationStatus =
  'pending' | 'in_progress' | 'migrated' | 'removed' | 'exception';
export interface ConsumerMigrationsTable {
  id: Generated<string>;
  tenant_id: Ro<string>;
  company_id: Ro<string>;
  interface_version_id: Ro<string>;
  edge_id: Ro<string>;
  consumer_application_id: Ro<string>;
  owning_project_id: Ro<string>;
  migration_task_id: Ro<string>;
  status: Generated<ConsumerMigrationStatus>;
  status_reason: string | null;
  exception_approval_id: string | null;
  migrated_at: Date | null;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** How a consumer migration closed (ADR-0077). Immutable; checked against the edges on insert. */
export interface ConsumerMigrationCompletionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  consumer_migration_id: string;
  interface_version_id: string;
  retired_edge_id: string;
  consumer_application_id: string;
  environment: Env;
  outcome: 'migrated' | 'removed';
  replacement_version_id: string | null;
  replacement_edge_id: string | null;
  evidence_id: string;
  reason: string;
  completed_by: string;
  created_at: CreatedAt;
}

export interface ReuseProposalsTable {
  id: Generated<string>;
  tenant_id: Ro<string>;
  company_id: Ro<string>;
  rationale: Ro<string>;
  proposed_owner_project_id: Ro<string>;
  status: Generated<'proposed' | 'accepted'>;
  approval_request_id: string | null;
  proposed_by: Ro<string>;
  accepted_at: Date | null;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface ReuseProposalRequestsTable {
  tenant_id: Ro<string>;
  company_id: Ro<string>;
  proposal_id: Ro<string>;
  request_id: Ro<string>;
  created_at: CreatedAt;
}

export type RequirementStatus = 'draft' | 'agreed' | 'superseded';
export type RequirementSubjectType =
  'task' | 'design_brief' | 'pull_request' | 'evidence' | 'interface_version';

/** WORK-004. `seq` and `key` (REQ-n) are assigned by a trigger on insert. */
export interface RequirementsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  seq: ColumnType<number, never, never>;
  key: ColumnType<string, never, never>;
  statement: string;
  rationale: Generated<string>;
  status: Generated<RequirementStatus>;
  version: ColumnType<number, never, never>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
  blueprint_version_id: ColumnType<string | null, string | null | undefined, never>;
  blueprint_key: ColumnType<string | null, string | null | undefined, never>;
  /** ADR-0111: how it was superseded; null while open, and on supersessions before ADR-0111. */
  supersession: ColumnType<
    'replaced' | 'dropped' | null,
    'replaced' | 'dropped' | null | undefined,
    'replaced' | 'dropped' | null
  >;
  supersession_reason: ColumnType<string | null, string | null | undefined, string | null>;
  /** ADR-0111: on a successor, the requirement it replaces; never updated. */
  replaces_id: ColumnType<string | null, string | null | undefined, never>;
}

export interface RequirementLinksTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  requirement_id: string;
  subject_type: RequirementSubjectType;
  subject_id: string;
  created_by: string;
  created_at: CreatedAt;
}

export type KnowledgeScopeType = 'company' | 'project' | 'agent' | 'application';
export type KnowledgeKind = 'fact' | 'decision' | 'summary' | 'inference';
export type KnowledgeSourceType =
  'human' | 'document' | 'repository' | 'api_spec' | 'run_output' | 'task_completion';
export type KnowledgeStatus = 'current' | 'stale' | 'invalidated' | 'superseded';
export type KnowledgeAuthorType = 'human' | 'agent' | 'service';

/**
 * KNW-001..009. One row per version: content is immutable, an edit inserts a new row and marks the
 * old one superseded. `search` (generated tsvector) is deliberately not modelled; select columns
 * explicitly.
 */
export interface KnowledgeItemsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  scope_type: KnowledgeScopeType;
  scope_id: string;
  kind: KnowledgeKind;
  title: string;
  body: string;
  source_type: KnowledgeSourceType;
  source_uri: string | null;
  source_revision: string | null;
  captured_at: ColumnType<Date, Date | undefined, never>;
  valid_until: ColumnType<Date | null, Date | null | undefined, never>;
  classification: Generated<Classification>;
  status: Generated<KnowledgeStatus>;
  superseded_by: ColumnType<string | null, never, string>;
  invalidation_reason: ColumnType<string | null, never, string>;
  invalidated_by: ColumnType<string | null, never, string>;
  invalidated_at: ColumnType<Date | null, never, Date>;
  author_type: KnowledgeAuthorType;
  author_id: string;
  /** Automatic ingestion (KNW-005): the accepted task or published version the item came from. */
  origin_task_id: ColumnType<string | null, string | null | undefined, never>;
  origin_interface_version_id: ColumnType<string | null, string | null | undefined, never>;
  /** ADR-0124: the acceptance transition a task_completion summary records (one item each). */
  origin_transition_id: ColumnType<string | null, string | null | undefined, never>;
  /** ADR-0124: the recorded ingestion failure a rebuilt summary recovers. */
  rebuilt_from_failure_id: ColumnType<string | null, string | null | undefined, never>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** The evidence records an ingested knowledge item summarizes. */
export interface KnowledgeEvidenceTable {
  tenant_id: string;
  company_id: string;
  knowledge_item_id: string;
  evidence_id: string;
  created_at: CreatedAt;
}

/** ADR-0160: one item version a knowledge_search call returned to a run (references only). */
export interface KnowledgeReceiptsTable {
  tenant_id: string;
  company_id: string;
  run_id: string;
  /** The call's TOOL_SUCCEEDED event. */
  event_seq: number;
  /** 1-based position in the call's result. */
  position: number;
  knowledge_item_id: string;
  /** Freshness at retrieval. */
  item_status: 'current' | 'stale';
  age_days: number;
  expired: boolean;
  received_at: CreatedAt;
}

export type KnowledgeIngestSubjectType = 'task' | 'interface_version' | 'pull_request';

/** Automatic ingestion that failed; the triggering operation still succeeded (KNW-005). */
export interface KnowledgeIngestFailuresTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  subject_type: KnowledgeIngestSubjectType;
  subject_id: string;
  error_code: string | null;
  error: string;
  actor_id: string;
  correlation_id: string;
  at: CreatedAt;
}

export type AssetType =
  'product' | 'application' | 'repository' | 'artifact' | 'deployment' | 'interface' | 'data_asset';
export type AssetRelationType =
  'contains' | 'built_from' | 'produces' | 'deployed_as' | 'consumes' | 'derives_from';

/** KNW-004: "from <relation> to" edges between catalog assets. Immutable. */
export interface AssetRelationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  from_type: AssetType;
  from_id: string;
  relation: AssetRelationType;
  to_type: AssetType;
  to_id: string;
  origin: 'catalog' | 'declared';
  evidence_id: string | null;
  observed_at: ColumnType<Date, Date | undefined, never>;
  created_by: string | null;
  created_at: CreatedAt;
}

/** Tables reachable by the runtime role. `users` is intentionally absent (ADR-0020). */
/** ORG-005: per company and action; no row means the domain default (version 0). */
export interface ApprovalPoliciesTable {
  tenant_id: string;
  company_id: string;
  action: string;
  required_approvals: number;
  approver_role: 'owner' | 'admin' | 'member';
  expires_after_hours: number;
  /** deployment.promote only: environments whose promotion needs approval (null: production). */
  gated_environments: ColumnType<Env[] | null, Env[] | null | undefined, Env[] | null>;
  allow_sole_approver: Generated<boolean>;
  version: Generated<number>;
  updated_by: string;
  updated_at: Generated<Date>;
}

export type ApprovalRequestStatus =
  'pending' | 'approved' | 'rejected' | 'expired' | 'revoked' | 'executed' | 'failed';

/** SAD §9.2: one gated action's exact target, requester, policy version and lifecycle. */
export interface ApprovalRequestsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  action: string;
  target: Json;
  target_digest: string;
  requested_by_type: 'human' | 'agent';
  requested_by_id: string;
  run_id: string | null;
  reason: string;
  policy_version: number;
  required_approvals: number;
  approver_role: 'owner' | 'admin' | 'member';
  evidence_ids: ColumnType<string[], string[] | undefined, never>;
  status: Generated<ApprovalRequestStatus>;
  expires_at: Date;
  executed_by: string | null;
  executed_at: Date | null;
  execution_result: ColumnType<Record<string, unknown> | null, never, string | null>;
  error: string | null;
  /** Who withdrew the open request, when (database time) and why (0061, ADR-0075). */
  revoked_by: string | null;
  revoked_at: Date | null;
  revoke_reason: string | null;
  /** The asking request's correlation id; a run's request carries the run's (0027 trigger). */
  correlation_id: ColumnType<string | null, string | null | undefined, never>;
  version: Generated<number>;
  created_at: CreatedAt;
  updated_at: Generated<Date>;
}

/** Append-only decisions; one per person per policy version. */
export interface ApprovalDecisionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  request_id: string;
  actor_id: string;
  decision: 'approved' | 'rejected';
  reason: string;
  policy_version: number;
  sole_approver: Generated<boolean>;
  created_at: CreatedAt;
}

export interface DB {
  tenants: TenantsTable;
  push_subscriptions: PushSubscriptionsTable;
  push_deliveries: PushDeliveriesTable;
  memberships: MembershipsTable;
  membership_suspensions: MembershipSuspensionsTable;
  membership_reinstatements: MembershipReinstatementsTable;
  companies: CompaniesTable;
  projects: ProjectsTable;
  audit_events: AuditEventsTable;
  outbox_events: OutboxEventsTable;
  idempotency_keys: IdempotencyKeysTable;
  departments: DepartmentsTable;
  objectives: ObjectivesTable;
  products: ProductsTable;
  applications: ApplicationsTable;
  repositories: RepositoriesTable;
  interfaces: InterfacesTable;
  interface_versions: InterfaceVersionsTable;
  data_assets: DataAssetsTable;
  evidence_records: EvidenceRecordsTable;
  dependency_edges: DependencyEdgesTable;
  agents: AgentsTable;
  execution_policies: ExecutionPoliciesTable;
  tasks: TasksTable;
  task_transitions: TaskTransitionsTable;
  /** ADR-0163, migration 0146: a reviewer's question to a teammate about one cited record. */
  task_review_questions: TaskReviewQuestionsTable;
  task_review_answer_reads: TaskReviewAnswerReadsTable;
  knowledge_acceptance_reviews: KnowledgeAcceptanceReviewsTable;
  task_acceptance_receipts: TaskAcceptanceReceiptsTable;
  task_acceptance_criterion_assessments: TaskAcceptanceCriterionAssessmentsTable;
  task_acceptance_criterion_evidence: TaskAcceptanceCriterionEvidenceTable;
  agent_runs: AgentRunsTable;
  run_events: RunEventsTable;
  connections: ConnectionsTable;
  artifacts: ArtifactsTable;
  design_briefs: DesignBriefsTable;
  design_concepts: DesignConceptsTable;
  design_renders: DesignRendersTable;
  design_reviews: DesignReviewsTable;
  member_roles: MemberRolesTable;
  design_systems: DesignSystemsTable;
  design_system_versions: DesignSystemVersionsTable;
  project_design_systems: ProjectDesignSystemsTable;
  design_impl_reviews: DesignImplReviewsTable;
  design_impl_renders: DesignImplRendersTable;
  pull_requests: PullRequestsTable;
  ci_check_observations: CiCheckObservationsTable;
  pull_request_state_changes: PullRequestStateChangesTable;
  webhook_deliveries: WebhookDeliveriesTable;
  invitations: InvitationsTable;
  access_grants: AccessGrantsTable;
  service_credentials: ServiceCredentialsTable;
  change_proposals: ChangeProposalsTable;
  task_dependencies: TaskDependenciesTable;
  capability_requests: CapabilityRequestsTable;
  capability_request_links: CapabilityRequestLinksTable;
  capability_decisions: CapabilityDecisionsTable;
  capability_question_assignments: CapabilityQuestionAssignmentsTable;
  consumer_migrations: ConsumerMigrationsTable;
  consumer_migration_completions: ConsumerMigrationCompletionsTable;
  reuse_proposals: ReuseProposalsTable;
  reuse_proposal_requests: ReuseProposalRequestsTable;
  requirements: RequirementsTable;
  requirement_links: RequirementLinksTable;
  knowledge_items: KnowledgeItemsTable;
  knowledge_evidence: KnowledgeEvidenceTable;
  knowledge_receipts: KnowledgeReceiptsTable;
  knowledge_ingest_failures: KnowledgeIngestFailuresTable;
  asset_relations: AssetRelationsTable;
  approval_policies: ApprovalPoliciesTable;
  approval_requests: ApprovalRequestsTable;
  approval_decisions: ApprovalDecisionsTable;
  model_endpoints: ModelEndpointsTable;
  model_call_stats: ModelCallStatsTable;
  model_quality_stats: ModelQualityStatsTable;
  worker_pools: WorkerPoolsTable;
  pool_jobs: PoolJobsTable;
  pool_job_attempts: PoolJobAttemptsTable;
  pool_job_stop_reports: PoolJobStopReportsTable;
  run_publication_checks: RunPublicationChecksTable;
  task_publication_evidence: TaskPublicationEvidenceTable;
  worker_pool_versions: WorkerPoolVersionsTable;
  event_subscriptions: EventSubscriptionsTable;
  tenant_secrets: TenantSecretsTable;
  event_deliveries: EventDeliveriesTable;
  event_redeliveries: EventRedeliveriesTable;
  reconciliation_schedules: ReconciliationSchedulesTable;
  project_spend_targets: ProjectSpendTargetsTable;
  project_spend_limits: ProjectSpendLimitsTable;
  project_next_tasks: ProjectNextTasksTable;
  /** 0175 (ADR-0192). */
  task_coordinator_assignments: TaskCoordinatorAssignmentsTable;
  project_spend_months: ProjectSpendMonthsTable;
  model_spend_reservations: ModelSpendReservationsTable;
  model_spend_reconciliations: ModelSpendReconciliationsTable;
  task_transition_evidence: TaskTransitionEvidenceTable;
  task_run_intents: TaskRunIntentsTable;
  plan_drafts: PlanDraftsTable;
  plan_draft_tasks: PlanDraftTasksTable;
  plan_draft_requirements: PlanDraftRequirementsTable;
  plan_draft_requirement_amendments: PlanDraftRequirementAmendmentsTable;
  /** 0108 (ADR-0121). */
  requirement_carry_forwards: RequirementCarryForwardsTable;
  pull_request_webhook_events: PullRequestWebhookEventsTable;
  /** 0113 (ADR-0126). */
  requirement_decisions: RequirementDecisionsTable;
  task_follow_ups: TaskFollowUpsTable;
  plan_draft_launches: PlanDraftLaunchesTable;
  run_dispatches: RunDispatchesTable;
  run_cancellations: RunCancellationsTable;
  run_effect_authorizations: RunEffectAuthorizationsTable;
  run_abandonments: RunAbandonmentsTable;
  run_outcome_checks: RunOutcomeChecksTable;
  plan_dispatches: PlanDispatchesTable;
  pull_request_impact_checks: PullRequestImpactChecksTable;
  repository_merge_policies: RepositoryMergePoliciesTable;
  repository_check_policies: RepositoryCheckPoliciesTable;
  repository_merge_modes: RepositoryMergeModesTable;
  repository_test_profiles: RepositoryTestProfilesTable;
  repository_baseline_checks: RepositoryBaselineChecksTable;
  rework_continuations: ReworkContinuationsTable;
  run_file_starts: RunFileStartsTable;
  run_file_start_files: RunFileStartFilesTable;
  contract_evidence_exceptions: ContractEvidenceExceptionsTable;
  deployment_verification_links: DeploymentVerificationLinksTable;
  deployment_verifications: DeploymentVerificationsTable;
  deployment_verification_evidence: DeploymentVerificationEvidenceTable;
  deployment_verification_link_withdrawals: DeploymentVerificationLinkWithdrawalsTable;
  deployment_check_responses: DeploymentCheckResponsesTable;
  reconciliation_runs: ReconciliationRunsTable;
  drift_findings: DriftFindingsTable;
  builds: BuildsTable;
  build_syncs: BuildSyncsTable;
  ci_history_loads: CiHistoryLoadsTable;
  application_release_policies: ApplicationReleasePoliciesTable;
  artifacts_built: ArtifactsBuiltTable;
  deployments: DeploymentsTable;
  deployment_status_reads: DeploymentStatusReadsTable;
  operations_settings: OperationsSettingsTable;
  signal_sources: SignalSourcesTable;
  signals: SignalsTable;
  change_records: ChangeRecordsTable;
  policy_attestations: PolicyAttestationsTable;
  security_alert_syncs: SecurityAlertSyncsTable;
  blueprints: BlueprintsTable;
  blueprint_versions: BlueprintVersionsTable;
  blueprint_applications: BlueprintApplicationsTable;
  tracker_links: TrackerLinksTable;
  tracker_conflicts: TrackerConflictsTable;
  plan_draft_queue_dismissals: PlanDraftQueueDismissalsTable;
  /** 0122 (ADR-0135). */
  change_reviews: ChangeReviewsTable;
  /** 0125 (ADR-0139). */
  plan_review_assignments: PlanReviewAssignmentsTable;
  /** 0131 (ADR-0148). */
  plan_draft_objective_confirmations: PlanDraftObjectiveConfirmationsTable;
  /** 0136 (ADR-0153). */
  plan_review_answers: PlanReviewAnswersTable;
}

/** A CI or reported build of an application's repository at an exact revision (ADR-0038). */
export interface BuildsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  repository_id: string;
  revision: string;
  source: 'github_actions' | 'manual' | 'api';
  external_id: string | null;
  name: string | null;
  status: 'queued' | 'in_progress' | 'succeeded' | 'failed' | 'cancelled';
  conclusion: string | null;
  url: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  recorded_by: string;
  /** GitHub Actions run attempt (migration 0072); null: unknown (recorded before attempts). */
  run_attempt: ColumnType<number | null, number | null | undefined, number | null>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** Immutable output of a succeeded build. */
export interface ArtifactsBuiltTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  build_id: string;
  name: string;
  digest: string;
  kind: 'container' | 'package' | 'bundle';
  uri: string | null;
  created_by: string;
  created_at: CreatedAt;
}

export type DeploymentStatusValue =
  'requested' | 'approved' | 'in_progress' | 'succeeded' | 'failed' | 'rolled_back';

/** A deployment of one built artifact to one environment; state machine in the database. */
export interface DeploymentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  environment: Env;
  repository_id: string;
  build_id: string;
  artifact_id: string;
  revision: string;
  artifact_digest: string;
  status: Generated<DeploymentStatusValue>;
  approval_request_id: string | null;
  provider: 'github' | 'none' | null;
  external_id: string | null;
  external_url: string | null;
  environment_url: string | null;
  log_url: string | null;
  status_detail: string | null;
  rolls_back_deployment_id: ColumnType<string | null, string | null | undefined, never>;
  /** The earlier deployment a rollback restores (migration 0065); fixed once promoted. */
  restores_deployment_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The verified staging deployment a production deployment promotes (migration 0072). */
  staging_deployment_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** That staging deployment's deciding post-release check when it was bound. */
  staging_check_id: ColumnType<string | null, string | null | undefined, string | null>;
  requested_by: string;
  promoted_by: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** One reconciliation schedule per company (ADR-0037); lease columns belong to the scheduler. */
export interface ReconciliationSchedulesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  interval_minutes: number;
  enabled: boolean;
  next_run_at: ColumnType<Date, Date | undefined, Date>;
  last_run_at: Date | null;
  claim_token: string | null;
  claimed_until: Date | null;
  version: ColumnType<number, never, never>;
  created_by: string;
  updated_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export type DriftKind =
  'api_spec_drift' | 'stale_repository' | 'stale_dependency' | 'consumer_missing_version';
export type DriftSubjectType = 'interface' | 'repository' | 'dependency_edge' | 'access_grant';

/** One immutable row per reconciliation run (ADR-0037). */
export interface ReconciliationRunsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  schedule_id: string | null;
  trigger: 'schedule' | 'manual';
  actor_type: 'human' | 'service';
  actor_id: string;
  status: 'succeeded' | 'completed_with_failures';
  counts: ColumnType<Record<string, unknown>, string, never>;
  failures: ColumnType<unknown[], string, never>;
  started_at: Date;
  finished_at: ColumnType<Date, Date | undefined, never>;
}

/** An explicit discrepancy found by reconciliation (LIF-010); never a catalog rewrite. */
export interface DriftFindingsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  kind: DriftKind;
  subject_type: DriftSubjectType;
  subject_id: string;
  fingerprint: string;
  details: ColumnType<Record<string, unknown>, string, string>;
  detected_at: ColumnType<Date, Date | undefined, never>;
  last_seen_at: ColumnType<Date, Date | undefined, Date>;
  detected_by: string;
  resolved_at: Date | null;
  resolved_by: string | null;
  resolution: 'resolved' | 'no_longer_detected' | null;
  resolution_reason: string | null;
  /** A person's acknowledgement lapses when the subject is next seen clean (one episode). */
  acknowledgement_lapsed_at: ColumnType<Date | null, never, Date>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
type Upd<T> = ColumnType<T, T | undefined, T>;

/** Per-company operations settings (ADR-0041); absent row = default threshold `high`. */
export interface OperationsSettingsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  severity_threshold: Severity;
  updated_by: string;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** A signed signal webhook source; the secret is a tenant-namespaced reference (ADR-0028). */
export interface SignalSourcesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  name: string;
  secret_ref: string;
  status: Generated<'active' | 'disabled'>;
  created_by: string;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** An incident, alert, vulnerability or test failure (OPS-004). Title/details are untrusted. */
export interface SignalsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  kind: 'incident' | 'alert' | 'vulnerability' | 'test_failure';
  origin: 'api' | 'webhook' | 'github_dependabot';
  source_id: string | null;
  repository_id: string | null;
  external_id: string | null;
  severity: Severity;
  application_id: Upd<string | null>;
  title: string;
  details: Generated<string>;
  url: string | null;
  received_at: ColumnType<Date, Date | undefined, never>;
  status: Generated<'open' | 'closed'>;
  task_id: Upd<string | null>;
  reported_by: string;
  closed_at: Upd<Date | null>;
  closed_by: Upd<string | null>;
  resolution: Upd<string | null>;
  closing_change_record_id: Upd<string | null>;
  /** The closed signal this one is a recurrence of (0036); set at insert, immutable. */
  previous_signal_id: ColumnType<string | null, string | null | undefined, never>;
  /** A Dependabot signal closed by a complete upstream read (0039); only such a signal recurs. */
  closed_upstream: Generated<boolean>;
  /** Where the signal was reported from (0050); set at insert, immutable; NULL = not reported. */
  environment: ColumnType<Env | null, Env | null | undefined, never>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** A remediation change record of a task (OPS-005). */
export interface ChangeRecordsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  task_id: string;
  signal_id: string | null;
  summary: string;
  rollback_plan: string;
  risk: 'low' | 'medium' | 'high';
  verification_plan: string;
  status: Generated<'draft' | 'approved' | 'implemented' | 'verified' | 'rolled_back'>;
  approval_request_id: Upd<string | null>;
  approved_by: Upd<string | null>;
  approved_at: Upd<Date | null>;
  implemented_by: Upd<string | null>;
  implemented_at: Upd<Date | null>;
  verified_by: Upd<string | null>;
  verified_at: Upd<Date | null>;
  rolled_back_by: Upd<string | null>;
  rolled_back_at: Upd<Date | null>;
  rollback_reason: Upd<string | null>;
  rollback_deployment_id: Upd<string | null>;
  created_by: string;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** Immutable owner/admin attestation that a policy was reviewed (OPS-006). */
export interface PolicyAttestationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  subject: 'approval_policy' | 'execution_policy' | 'access_grants' | 'worker_pools';
  note: Generated<string>;
  attested_by: string;
  attested_at: ColumnType<Date, never, never>;
  expires_at: ColumnType<Date, Date, never>;
}

/** One immutable Dependabot read of a repository (synced, not enabled or failed). */
export interface SecurityAlertSyncsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  repository_id: string;
  outcome: 'synced' | 'partial' | 'not_enabled' | 'failed';
  open_alerts: number | null;
  recorded: number | null;
  closed: number | null;
  detail: string | null;
  synced_by: string;
  synced_at: ColumnType<Date, never, never>;
}

// ------------------------------------------------------------------ 0026 blueprints, trackers
export interface BlueprintsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  name: string;
  description: Generated<string>;
  created_by: string;
  created_at: CreatedAt;
}

export interface BlueprintVersionsTable {
  id: Generated<string>;
  tenant_id: string;
  blueprint_id: string;
  number: number;
  captured_from_company_id: string;
  content: ColumnType<Record<string, unknown>, string, never>;
  digest: string;
  created_by: string;
  created_at: CreatedAt;
}

export interface BlueprintApplicationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  blueprint_version_id: string;
  created_count: number;
  present_count: number;
  kept_count: number;
  applied_by: string;
  applied_at: CreatedAt;
}

export interface TrackerLinksTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  task_id: string;
  provider: 'github_issues';
  repository_id: string;
  issue_number: number;
  issue_url: string;
  conflict_policy: Generated<'platform_wins' | 'tracker_wins' | 'manual'>;
  needs_sync: Generated<boolean>;
  last_synced_at: Date | null;
  external_updated_at: Date | null;
  local_version_synced: number | null;
  last_sync_status: 'in_sync' | 'pushed' | 'pulled' | 'conflict' | 'failed' | null;
  last_sync_error: string | null;
  tracker_text_at: Date | null;
  /** The tracker-sync scheduler's lease (0035); bookkeeping, not a new version. */
  sync_claim_token: string | null;
  sync_claimed_until: Date | null;
  /** Consecutive failed scheduled syncs (0039), for the growing back-off; bookkeeping. */
  sync_failures: Generated<number>;
  created_by: string;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface TrackerConflictsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  link_id: string;
  task_id: string;
  reason: 'both_changed' | 'closed_in_review' | 'closed_not_cancellable' | 'task_closed';
  local_snapshot: ColumnType<Record<string, unknown>, string, never>;
  external_snapshot: ColumnType<Record<string, unknown>, string, never>;
  status: Generated<'open' | 'resolved'>;
  resolution: 'platform' | 'tracker' | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  detected_by: string;
  detected_at: CreatedAt;
  version: ColumnType<number, never, never>;
}

/** Advisory monthly spend target of one project (ADR-0051); NULL target = cleared. */
export interface ProjectSpendTargetsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  /** Integer micro-dollars (bigint; read back as a string by node-postgres). */
  monthly_target_micros: ColumnType<string | null, number | null, number | null>;
  version: ColumnType<number, never, never>;
  created_by: string;
  updated_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** One immutable impact check of a pull request's contracts at a head (ADR-0060). */
export interface PullRequestImpactChecksTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  pull_request_id: string;
  application_id: string;
  head_sha: string;
  status: 'complete' | 'partial' | 'no_interfaces';
  compatibility: 'compatible' | 'potentially_breaking' | 'breaking' | 'unknown' | null;
  results: ColumnType<unknown[], string, never>;
  environments: ColumnType<Env[], Env[], never>;
  coverage_note: string;
  /** Per-version results (ADR-0066); NULL on checks recorded before migration 0052. */
  version_results: ColumnType<unknown[] | null, string | null, never>;
  requested_by: string;
  created_at: CreatedAt;
}

/** Per-repository merge policy (ADR-0063); no row means every option is off. */
/** The test runner of a repository's run snapshot (0060). Version 0 = the platform default. */
export interface RunTestProfile {
  repositoryId: string;
  runner: 'node_test' | 'python_unittest';
  version: number;
  timeoutSeconds: number;
}

/** The owner- or admin-selected test runner of one repository (ADR-0074); versioned. */
export interface RepositoryTestProfilesTable {
  tenant_id: string;
  company_id: string;
  repository_id: string;
  runner: 'node_test' | 'python_unittest';
  timeout_seconds: number;
  version: Generated<number>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/**
 * ADR-0118 (0105): one explicit run of a repository's test profile against an unmodified commit,
 * on the selected employee's execution environment. Inputs never change after the request; the
 * database snapshots the profile and the deadline.
 */
export interface RepositoryBaselineChecksTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  task_id: string;
  agent_id: string;
  repository_id: string;
  connection_id: string;
  owner_name: string;
  repo_name: string;
  default_branch: string;
  commit_sha: string;
  /** `{repositoryId, runner, version, timeoutSeconds}`, set by the database on insert. */
  test_profile: ColumnType<unknown, never, never>;
  runner_image: string;
  execution: 'platform' | 'pool';
  worker_pool_id: string | null;
  status: ColumnType<
    'queued' | 'running' | 'completed' | 'failed',
    never,
    'running' | 'completed' | 'failed'
  >;
  report: ColumnType<unknown, never, string>;
  log: ColumnType<string | null, never, string>;
  log_sha256: ColumnType<string | null, never, string>;
  failure_reason: ColumnType<string | null, never, string>;
  requested_by: string;
  created_at: ColumnType<Date, never, never>;
  deadline_at: ColumnType<Date, never, never>;
  started_at: ColumnType<Date | null, never, Date>;
  finished_at: ColumnType<Date | null, never, Date>;
}

/** A rework that continues from one pull request of the task (ADR-0074); never changes. */
export interface ReworkContinuationsTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  transition_id: string;
  pull_request_id: string;
  repository_id: string;
  pr_number: number;
  head_sha: string;
  head_branch: string;
  base_branch: string;
  base_sha: string;
  created_by: string;
  created_at: CreatedAt;
}

export interface RepositoryMergePoliciesTable {
  tenant_id: string;
  company_id: string;
  repository_id: string;
  require_contract_evidence: boolean;
  version: Generated<number>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/** An audited exception for one non-clean impact check (ADR-0063); never changes. */
export interface ContractEvidenceExceptionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  pull_request_id: string;
  check_id: string;
  /** Copied from the check by the database. */
  head_sha: ColumnType<string, string | undefined, never>;
  compatibility: ColumnType<
    'potentially_breaking' | 'breaking' | 'unknown',
    'potentially_breaking' | 'breaking' | 'unknown' | undefined,
    never
  >;
  reason: string;
  recorded_by: string;
  created_at: CreatedAt;
}

/** Task plan draft from an objective (ADR-0059); scope and snapshot never change. */
export type PlanDraftStatus =
  | 'draft'
  | 'generating'
  | 'ready'
  | 'failed'
  | 'applied'
  /** 0078: withdrawn by a person before the plan was generated (final). */
  | 'cancelled';
export interface PlanDraftUsage {
  promptTokens: number;
  completionTokens: number;
  costMicros: number;
}
export interface PlanDraftLimits {
  maxTotalTokens: number;
  maxCostMicros: number;
  maxDurationSeconds: number;
}
export interface PlanDraftsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  objective_id: string;
  objective_version: number;
  objective_title: string;
  objective_description: string;
  project_id: string;
  project_name: string;
  agent_id: string;
  agent_version: number;
  planner_name: string;
  planner_instructions: string;
  model_routes: string[];
  limits: ColumnType<PlanDraftLimits, string, never>;
  status: ColumnType<PlanDraftStatus, PlanDraftStatus | undefined, PlanDraftStatus>;
  planning_run_id: string;
  model_route: string | null;
  usage: ColumnType<PlanDraftUsage, string | undefined, string>;
  failure_reason: string | null;
  generated_at: Date | null;
  applied_at: Date | null;
  applied_by: string | null;
  /** 0048: whether the planning run's usage is known (historical rows: unknown). */
  usage_measured: Generated<boolean>;
  /** 0048: set once at hand-off; a draft still generating after it is reconciled. */
  dispatch_deadline: Date | null;
  reconcile_claim_token: string | null;
  reconcile_claimed_until: Date | null;
  /** 0068: `ledger` = only spend-ledger workers may execute it (ADR-0081); never updated. */
  execution_route: ColumnType<ExecutionRoute, ExecutionRoute | undefined, never>;
  /** 0078: set once, when a person cancels the draft (ADR-0091). */
  cancelled_at: ColumnType<Date | null, never, Date>;
  cancelled_by: ColumnType<string | null, never, string>;
  /** 0078: whether a model call of the planning run was already authorized at cancellation. */
  cancelled_after_call: ColumnType<boolean | null, never, boolean>;
  /** 0090: the failed draft this one generates again (ADR-0103); set once, at insert. */
  retry_of: ColumnType<string | null, string | null | undefined, never>;
  /** 0129 (ADR-0143): the planner's private worker pool, pinned at creation; never updated. */
  worker_pool_id: ColumnType<string | null, string | null | undefined, never>;
  /** 0198 (ADR-0217): the Cowork prompt, pinned at creation with its preview basis; never updated. */
  cowork_intent: ColumnType<string | null, string | null | undefined, never>;
  /** 0198 (ADR-0217): the preview basis reviewed before drafting; never updated. */
  preview_basis: ColumnType<unknown, string | null | undefined, never>;
  version: Generated<number>;
  created_by: string;
  updated_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}
/** A task launched from an applied plan draft: a run started or a run intent recorded (0048). */
export interface PlanDraftLaunchesTable {
  tenant_id: string;
  company_id: string;
  draft_id: string;
  task_id: string;
  task_version: number;
  agent_id: string;
  repository_id: string | null;
  outcome: 'started' | 'authorized';
  run_id: string | null;
  intent_id: string | null;
  created_by: string;
  created_at: CreatedAt;
}
/** A model-proposed task of a plan draft (untrusted data until a person applies it). */
export interface PlanDraftTasksTable {
  tenant_id: string;
  company_id: string;
  draft_id: string;
  key: string;
  position: number;
  title: string;
  description: string;
  acceptance_criteria: ColumnType<string[], string, string>;
  depends_on: string[];
  selected: ColumnType<boolean, boolean | undefined, boolean>;
  created_task_id: ColumnType<string | null, never, string>;
  /** 0090: requirements of the draft's snapshot this task is proposed to realize (ADR-0103). */
  requirement_ids: ColumnType<string[], string[] | undefined, string[]>;
}
/** 0090: an agreed requirement selected for a plan draft, as it was at creation (ADR-0103). */
export interface PlanDraftRequirementsTable {
  tenant_id: string;
  company_id: string;
  draft_id: string;
  requirement_id: string;
  position: number;
  requirement_version: number;
  key: string;
  statement: string;
  created_at: CreatedAt;
}

/**
 * 0101: a person's repair of a ready draft: the chosen proposed tasks realize the agreed successor
 * of a superseded requirement of the snapshot (ADR-0114). Immutable.
 */
export interface PlanDraftRequirementAmendmentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  draft_id: string;
  draft_version: number;
  predecessor_id: string;
  successor_id: string;
  successor_key: string;
  successor_version: number;
  successor_statement: string;
  task_keys: string[];
  created_by: string;
  created_at: CreatedAt;
}

/**
 * 0108: chosen unstarted tasks of a replaced requirement carried forward to its agreed successor
 * (ADR-0121). Immutable.
 */
export interface RequirementCarryForwardsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  predecessor_id: string;
  predecessor_version: number;
  successor_id: string;
  successor_version: number;
  task_ids: string[];
  created_by: string;
  created_at: CreatedAt;
}

/**
 * 0108: a verified GitHub delivery reporting a tracked pull request closed or reopened (ADR-0121).
 * A report, never the refreshed state. Written only by auth.record_pull_request_event.
 */
export interface PullRequestWebhookEventsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  pull_request_id: string;
  connection_id: string;
  repository_id: string;
  delivery_id: string;
  number: number;
  action: 'closed' | 'reopened';
  reported_merged: boolean | null;
  sender_login: string | null;
  reported_at: Date | null;
  received_at: CreatedAt;
}

/** One browser's Web Push subscription for one person in one tenant (ADR-0058). */
export interface PushSubscriptionsTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  kinds: ColumnType<PushKind[], PushKind[], PushKind[]>;
  /** The subscriber's own name for this browser (ADR-0141, migration 0127). */
  label: ColumnType<string | null, string | null | undefined, string | null>;
  /** ADR-0193, migration 0176: no notification to this browser before this instant. */
  paused_until: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}
/** `verification_due` is its own opt-in (ADR-0072, migration 0058). */
export type PushKind =
  | 'approval'
  | 'task_review'
  | 'failed_run'
  | 'blocked_task'
  | 'verification_due'
  /** ADR-0096, migration 0083. */
  | 'staging_invalidated'
  | 'migration_ready'
  /** ADR-0101, migration 0088. */
  | 'plan_ready'
  /** ADR-0103, migration 0090. */
  | 'plan_failed'
  /** ADR-0117, migration 0104: requested rework waiting for its starter. */
  | 'rework_requested'
  /** ADR-0125, migration 0112: a provider question waiting for the person who must answer it. */
  | 'capability_question'
  /** ADR-0134, migration 0121: a live run whose outcome stayed unknown, for owners. */
  | 'run_outcome_unknown'
  /** ADR-0163, migration 0146: a newly recorded tracker conflict, for owners and admins. */
  | 'tracker_conflict'
  /** ADR-0168, migration 0151: a review question for its teammate, and its answer for the reviewer. */
  | 'review_question'
  | 'review_answer'
  /** ADR-0183, migration 0166: a review question its teammate returned, for its reviewer. */
  | 'review_returned'
  /** ADR-0186, migration 0169: accepted work a knowledge correction reopened, for its reviewer. */
  | 'knowledge_reopened';

/** One push per (subscription, queue-item episode), planned by the relay (ADR-0058). */
export interface PushDeliveriesTable {
  id: Generated<string>;
  tenant_id: string;
  subscription_id: string;
  company_id: string;
  kind: PushKind;
  record_type:
    | 'task'
    | 'change_proposal'
    | 'access_grant'
    | 'capability_request'
    | 'approval_request'
    | 'deployment'
    | 'consumer_migration'
    | 'plan_draft'
    | 'agent_run'
    | 'tracker_conflict'
    | 'review_question'
    /** ADR-0186, migration 0169: a corrected knowledge version (`knowledge_reopened`). */
    | 'knowledge_item';
  record_id: string;
  episode: string;
  event_id: string;
  status: ColumnType<
    'pending' | 'sent' | 'skipped' | 'failed' | 'gone',
    'pending' | undefined,
    'pending' | 'sent' | 'skipped' | 'failed' | 'gone'
  >;
  reason: ColumnType<string | null, never, string | null>;
  response_status: ColumnType<number | null, never, number | null>;
  claim_token: ColumnType<string | null, never, string | null>;
  claimed_until: ColumnType<Date | null, never, Date | null>;
  created_at: CreatedAt;
  finished_at: ColumnType<Date | null, never, Date | null>;
  /** 0095: HTTP attempts made; a 429/503 keeps the row pending until `not_before`. */
  attempts: ColumnType<number, never, number>;
  not_before: ColumnType<Date | null, never, Date | null>;
  /** 0128: when the sender last made an HTTP request for this delivery (ADR-0142). */
  last_attempt_at: ColumnType<Date | null, never, Date | null>;
}

/** A signal or change record linked to the deployment meant to fix or carry it (ADR-0064). */
export interface DeploymentVerificationLinksTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  deployment_id: string;
  signal_id: string | null;
  change_record_id: string | null;
  note: string | null;
  linked_by: string;
  created_at: CreatedAt;
}

/**
 * One immutable recovery action on a failed post-release check (ADR-0076): a remediation task
 * linked to it, or a rollback deployment requested from it.
 */
export interface DeploymentCheckResponsesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  deployment_id: string;
  verification_id: string;
  kind: 'remediation_task' | 'rollback';
  task_id: string | null;
  rollback_deployment_id: string | null;
  note: string | null;
  responded_by: string;
  created_at: CreatedAt;
}

/** The immutable withdrawal of a verification link: who, when and why (ADR-0068). */
export interface DeploymentVerificationLinkWithdrawalsTable {
  tenant_id: string;
  company_id: string;
  deployment_id: string;
  link_id: string;
  reason: string;
  withdrawn_by: string;
  created_at: CreatedAt;
}

/** One immutable post-release check of a deployment (ADR-0064); corrections are new rows. */
export interface DeploymentVerificationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  deployment_id: string;
  checked: string;
  observed_at: ColumnType<Date, Date, never>;
  outcome: 'verified' | 'failed';
  evidence_urls: ColumnType<string[], string[] | undefined, never>;
  corrects_id: string | null;
  recorded_by: string;
  created_at: CreatedAt;
  /** The staging invalidation this production check addresses (ADR-0089); set on insert only. */
  addresses_staging_invalidation: ColumnType<string | null, string | null | undefined, never>;
}

/** Evidence records a post-release check cites (ADR-0064). */
export interface DeploymentVerificationEvidenceTable {
  tenant_id: string;
  company_id: string;
  verification_id: string;
  evidence_id: string;
  created_at: CreatedAt;
}
/** The hand-off of one run to its workflow `agent-run-<id>` (0051, ADR-0065). */
export interface RunDispatchesTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  run_id: string;
  workflow_id: string;
  intent_id: string | null;
  cause: ColumnType<Record<string, string>, string | undefined, never>;
  state: Generated<'pending' | 'started' | 'refused'>;
  attempts: Generated<number>;
  last_error: string | null;
  due_at: Generated<Date>;
  claim_token: ColumnType<string | null, never, never>;
  claimed_until: ColumnType<Date | null, never, never>;
  /** 0068: copied from the run on insert (ADR-0081). */
  execution_route: ColumnType<ExecutionRoute, ExecutionRoute | undefined, never>;
  created_by: string;
  created_at: CreatedAt;
  settled_at: Date | null;
}

/** Durable hand-off of one plan draft to its planning workflow (0073, ADR-0086). */
export interface PlanDispatchesTable {
  tenant_id: string;
  company_id: string;
  draft_id: string;
  planning_run_id: string;
  workflow_id: string;
  execution_route: ColumnType<ExecutionRoute, ExecutionRoute, never>;
  /** 0078: `cancelled` — the pending hand-off was withdrawn with its draft. */
  state: Generated<'pending' | 'started' | 'refused' | 'cancelled'>;
  attempts: Generated<number>;
  last_error: string | null;
  due_at: Generated<Date>;
  /** No workflow is started after it (the bounded retry window). */
  expires_at: ColumnType<Date, Date | undefined, never>;
  claim_token: ColumnType<string | null, never, never>;
  claimed_until: ColumnType<Date | null, never, never>;
  created_by: string;
  created_at: CreatedAt;
  settled_at: Date | null;
}

/** Opt-in hard monthly model-spend limit of one project (ADR-0069); NULL = no limit. */
export interface ProjectSpendLimitsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  /** Integer micro-dollars (bigint; read back as a string). */
  limit_micros: ColumnType<string | null, number | null, number | null>;
  /** First UTC month the limit binds (first day of the month). */
  effective_month: ColumnType<string | null, string | null, string | null>;
  version: ColumnType<number, never, never>;
  created_by: string;
  updated_by: string;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

/** Ledger head per project and UTC month of call authorization (ADR-0069); definer-written. */
export interface ProjectSpendMonthsTable {
  tenant_id: string;
  company_id: string;
  project_id: string;
  month: ColumnType<string, never, never>;
  settled_micros: ColumnType<string, never, never>;
  held_micros: ColumnType<string, never, never>;
  calls: ColumnType<number, never, never>;
  updated_at: ColumnType<Date, never, never>;
}

/** One authorized provider call attempt (ADR-0069); definer-written. */
export interface ModelSpendReservationsTable {
  id: ColumnType<string, never, never>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  month: ColumnType<string, never, never>;
  run_kind: 'task_run' | 'planning_run';
  run_id: string;
  agent_run_id: string | null;
  plan_draft_id: string | null;
  attempt_key: string;
  step: string;
  attempt: number;
  route: string;
  endpoint_version: number | null;
  prompt_per_1k_micros: ColumnType<string, never, never>;
  completion_per_1k_micros: ColumnType<string, never, never>;
  prompt_token_bound: ColumnType<string | null, never, never>;
  output_token_bound: ColumnType<string | null, never, never>;
  request_digest: string | null;
  private_pool: boolean;
  reserved_micros: ColumnType<string, never, never>;
  state: 'held' | 'settled' | 'released' | 'ambiguous';
  prompt_tokens: ColumnType<string | null, never, never>;
  completion_tokens: ColumnType<string | null, never, never>;
  settled_micros: ColumnType<string | null, never, never>;
  exceeded_bound: boolean;
  note: string | null;
  created_at: ColumnType<Date, never, never>;
  resolved_at: ColumnType<Date | null, never, never>;
  /** The provider's id of the answer to this attempt, when one arrived (ADR-0083). */
  provider_response_id: ColumnType<string | null, never, never>;
}

/** Evidence of one operator settlement of an ambiguous hold (ADR-0083); definer-written. */
export interface ModelSpendReconciliationsTable {
  id: ColumnType<string, never, never>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  reservation_id: string;
  month: ColumnType<string, never, never>;
  provider_response_id: string;
  route: string;
  endpoint_version: number | null;
  provider_model: string;
  prompt_tokens: ColumnType<string, never, never>;
  completion_tokens: ColumnType<string, never, never>;
  reserved_micros: ColumnType<string, never, never>;
  settled_micros: ColumnType<string, never, never>;
  exceeded_bound: boolean;
  reconciled_by: string;
  created_at: ColumnType<Date, never, never>;
}

/** One required CI check of a repository's merge policy (ADR-0079). */
export interface RequiredCheckRow {
  name: string;
  /** The GitHub App that must produce the run; null: any app, when only one produces the name. */
  appId: string | null;
  appSlug: string | null;
}

/** Required named CI checks before merge (ADR-0079); no row or an empty list: none. */
export interface RepositoryCheckPoliciesTable {
  tenant_id: string;
  company_id: string;
  repository_id: string;
  required_checks: ColumnType<RequiredCheckRow[], string, string>;
  version: Generated<number>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/** Who completes an approved merge of a repository (ADR-0082); no row: `direct`, version 0. */
export interface RepositoryMergeModesTable {
  tenant_id: string;
  company_id: string;
  repository_id: string;
  mode: 'direct' | 'external';
  version: Generated<number>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/** One inspected revision of a build sync (migration 0072). */
export interface BuildSyncRevisionRow {
  revision: string;
  pullRequestIds: string[];
  runs: number;
  coverage: 'complete' | 'partial' | 'unavailable';
  pages: number;
  reason: string | null;
}

/** One GitHub Actions build sync and what it inspected (migration 0072); immutable. */
export interface BuildSyncsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  repository_id: string;
  result: 'runs_found' | 'none' | 'incomplete';
  revisions: ColumnType<BuildSyncRevisionRow[], string, never>;
  recorded: number;
  updated: number;
  synced_by: string;
  observed_at: Date;
  created_at: CreatedAt;
}

/** How completely GitHub's run listing of one revision was read by a CI history load (0078). */
export interface CiHistoryListingRow {
  coverage: 'complete' | 'partial' | 'unavailable';
  pages: number;
  runs: number;
  reason: string | null;
}
/** One run attempt a CI history load looked for (0078). */
export interface CiHistoryAttemptRow {
  runId: string;
  attempt: number;
  outcome:
    'fetched' | 'listed' | 'already_recorded' | 'missing' | 'refused' | 'mismatch' | 'not_read';
  buildId: string | null;
  reason: string | null;
}
/** One "Load CI history" of a build or deployment's revision (migration 0078); immutable. */
export interface CiHistoryLoadsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  repository_id: string;
  build_id: string | null;
  deployment_id: string | null;
  revision: string;
  result: 'complete' | 'gaps' | 'budget_exhausted' | 'interrupted';
  listing: ColumnType<CiHistoryListingRow, string, never>;
  attempts: ColumnType<CiHistoryAttemptRow[], string, never>;
  requests: number;
  recorded: number;
  updated: number;
  loaded_by: string;
  observed_at: Date;
  created_at: CreatedAt;
}

/** Opt-in release policy of an application (ADR-0085); no row: off, version 0. */
export interface ApplicationReleasePoliciesTable {
  tenant_id: string;
  company_id: string;
  application_id: string;
  require_verified_staging: boolean;
  version: Generated<number>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/**
 * The platform's own reads of a GitHub deployment's statuses (ADR-0089): the last
 * `deployment_status` prompt, when the next read is due, the reconciler's lease and the last read.
 */
export interface DeploymentStatusReadsTable {
  tenant_id: string;
  company_id: string;
  deployment_id: string;
  prompted_at: Date | null;
  prompt_delivery_id: string | null;
  prompts: ColumnType<number, never, never>;
  next_read_at: ColumnType<Date, never, Date>;
  claim_token: string | null;
  claimed_at: Date | null;
  claimed_until: Date | null;
  last_read_at: Date | null;
  last_trigger: 'webhook' | 'catch_up' | null;
  last_result: 'in_progress' | 'finished' | 'already_finished' | 'failed' | null;
  last_detail: string | null;
  failures: ColumnType<number, never, number>;
  created_at: CreatedAt;
}

/** 0082: a person removed a ready plan from their own work queue for one draft version. */
export interface PlanDraftQueueDismissalsTable {
  tenant_id: string;
  company_id: string;
  draft_id: string;
  draft_version: number;
  user_id: string;
  /** 0125 (ADR-0139): the review assignment revision it was made in (0: before any handoff). */
  assignment_revision: ColumnType<number, number | undefined, never>;
  /** Set by the database. */
  dismissed_at: ColumnType<Date, never, never>;
}

/** 0125 (ADR-0139): who a ready plan draft's queue item waits for, one row per handoff. */
/** 0136 (ADR-0153): one immutable answer to a review handoff's question, with its return. */
export interface PlanReviewAnswersTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  draft_id: string;
  /** The assignment whose note it answers. */
  question_revision: number;
  /** The handoff that returned the plan, committed with it (question_revision + 1). */
  return_revision: number;
  /** The draft version the teammate reviewed. */
  draft_version: number;
  /** Plain text; never in events, audit metadata, notifications or planner input. */
  answer: string;
  answered_by: string;
  /** Set by the database. */
  created_at: ColumnType<Date, never, never>;
}

export interface PlanReviewAssignmentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  draft_id: string;
  draft_version: number;
  revision: number;
  assignee_id: string;
  /** Null: the item was with owners and admins when it was handed off. */
  previous_assignee_id: string | null;
  assigned_by: string;
  /** 0131 (ADR-0148): the "What needs review?" note written with the handoff, plain text. */
  note: ColumnType<string | null, string | null | undefined, never>;
  /** Set by the database. */
  created_at: ColumnType<Date, never, never>;
}

/**
 * 0131 (ADR-0148): a person's confirmation that a ready plan, at `draft_version`, serves the
 * objective at `to_objective_version` (it served `from_objective_version` before). Immutable.
 */
export interface PlanDraftObjectiveConfirmationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  draft_id: string;
  draft_version: number;
  from_objective_version: number;
  to_objective_version: number;
  objective_title: string;
  objective_description: string;
  confirmed_by: string;
  /** Set by the database. */
  created_at: ColumnType<Date, never, never>;
}

/**
 * The outcome reconciler's view of one dispatched run (0080, ADR-0093): the last observation of
 * its workflow, the next check and the reconciler's lease.
 */
export interface RunOutcomeChecksTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  run_id: string;
  state: ColumnType<
    'watching' | 'unknown' | 'recovered' | 'closed' | 'abandoned',
    'watching' | 'unknown' | 'recovered' | 'closed' | 'abandoned' | undefined
  >;
  /** Temporal's status name, or NOT_FOUND / UNREACHABLE. */
  workflow_status: string | null;
  detail: string | null;
  checks: ColumnType<number, number | undefined, number>;
  first_checked_at: Date | null;
  last_checked_at: Date | null;
  next_check_at: ColumnType<Date, Date | undefined, Date>;
  recovered_at: Date | null;
  claim_token: string | null;
  claimed_until: Date | null;
  created_at: CreatedAt;
  /** Moves with every change of what was observed (0084, ADR-0097); set by the database. */
  revision: ColumnType<number, never, never>;
  /** When the outcome first became unknown in this episode (0091, ADR-0104); set by the database. */
  unknown_since: ColumnType<Date | null, never, never>;
  /** The uninterrupted unknown period (0121, ADR-0134); set by the database. */
  unknown_episode: ColumnType<string | null, never, never>;
  /** Consecutive unknown observations in that period (0121, ADR-0134); set by the database. */
  unknown_streak: ColumnType<number, never, never>;
}

/** Durable delivery of a task run's cancellation to its workflow (0079, ADR-0092). */
export interface RunCancellationsTable {
  tenant_id: string;
  company_id: string;
  run_id: string;
  workflow_id: string;
  requested_by: string;
  requested_at: Date;
  state: Generated<'pending' | 'delivered' | 'run_ended' | 'workflow_closed'>;
  attempts: Generated<number>;
  last_error: string | null;
  due_at: Generated<Date>;
  claim_token: ColumnType<string | null, never, never>;
  claimed_until: ColumnType<Date | null, never, never>;
  settled_at: Date | null;
}

/** One committed authorization of a run's tool effect or publication (0079, ADR-0092). */
export interface RunEffectAuthorizationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  run_id: string;
  seq: number;
  kind: 'tool' | 'publication';
  name: string;
  authorized_at: ColumnType<Date, never, never>;
}

/** An owner's closure of a fenced run whose outcome is unknown (0084, ADR-0097). Immutable. */
export interface RunAbandonmentsTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  run_id: string;
  decided_by: string;
  reason: string;
  check_revision: number;
  workflow_status: 'NOT_FOUND' | 'UNREACHABLE';
  last_checked_at: Date | null;
  cancel_requested_at: Date;
  unsettled_calls: number;
  unsettled_micros: ColumnType<string, number, never>;
  decided_at: ColumnType<Date, never, never>;
}

/** 0113: a person's agreement, replacement or drop of a requirement (ADR-0126). Immutable. */
export interface RequirementDecisionsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  requirement_id: string;
  kind: 'agreed' | 'replaced' | 'dropped';
  from_version: number | null;
  to_version: number;
  successor_id: string | null;
  reason: string | null;
  actor_id: string;
  created_at: CreatedAt;
}

/**
 * 0113: a fresh backlog task on an agreed successor that follows a task of the replaced
 * requirement which can no longer be carried forward (ADR-0126). Immutable.
 */
export interface TaskFollowUpsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  task_id: string;
  predecessor_task_id: string;
  requirement_id: string;
  requirement_version: number;
  predecessor_requirement_id: string;
  created_by: string;
  created_at: CreatedAt;
}

/** 0122 (ADR-0135): a reader's mark that one company change entry is reviewed. */
export interface ChangeReviewsTable {
  tenant_id: string;
  company_id: string;
  user_id: string;
  source_type: string;
  source_id: string;
  reviewed_at: CreatedAt;
}

/** 0144 (ADR-0161): a run started from the files of an unpublished terminal attempt. */
export interface RunFileStartsTable {
  tenant_id: string;
  company_id: string;
  task_id: string;
  run_id: string;
  source_run_id: string;
  source_terminal_seq: number;
  source_terminal_type: string;
  repository_id: string;
  base_sha: string;
  manifest_digest: string;
  file_count: number;
  total_bytes: number;
  created_by: string;
  created_at: CreatedAt;
}

/** 0144 (ADR-0161): one inherited file of such a run, in the source's first-write order. */
export interface RunFileStartFilesTable {
  tenant_id: string;
  company_id: string;
  run_id: string;
  ordinal: number;
  path: string;
  sha256: string;
  size_bytes: number;
  source_seq: number;
  /** 0147 (ADR-0164): null for an inherited deletion (no content). */
  source_artifact_id: string | null;
  artifact_id: string | null;
  /** 0147 (ADR-0164): the source deleted the path (`sha256` is the revision it deleted). */
  deleted: Generated<boolean>;
}

/** 0165 (ADR-0182): a project's Next task; NULL once cleared (by a member or the task closing). */
export interface ProjectNextTasksTable {
  tenant_id: string;
  company_id: string;
  project_id: string;
  task_id: string | null;
  version: ColumnType<number, never, never>;
  updated_by: string;
  updated_at: ColumnType<Date, never, never>;
  cleared_state: ColumnType<'accepted' | 'cancelled' | null, never, never>;
}

/** ADR-0192 (0175): append-only; the latest revision names the task's coordinator. */
export interface TaskCoordinatorAssignmentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  project_id: string;
  task_id: string;
  revision: number;
  coordinator_id: string;
  previous_coordinator_id: ColumnType<string | null, never, never>;
  assigned_by: string;
  created_at: ColumnType<Date, never, never>;
}
