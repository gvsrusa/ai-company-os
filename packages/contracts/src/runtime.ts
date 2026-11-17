import { z } from 'zod';
import { RUN_OUTCOMES, RUN_STATES, TASK_STATES } from '@aicos/domain';
import { DisplayName, pageOf, Slug, Timestamp, Uuid, Version } from './common.js';

export const ToolName = z.enum([
  'catalog_search',
  'task_details',
  'workspace_list',
  'workspace_read',
  'workspace_write',
  'run_tests',
  'submit_design_concept',
]);
export const ModelRoute = z
  .string()
  .regex(
    /^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$/,
    'must look like provider:model, e.g. ollama:qwen3:4b',
  );

export const AgentCreate = z
  .object({
    slug: Slug,
    name: DisplayName,
    roleTitle: DisplayName,
    instructions: z.string().trim().min(1).max(20000),
    allowedTools: z.array(ToolName).max(10).default([]),
    modelRoute: ModelRoute,
  })
  .strict()
  .meta({ id: 'AgentCreate' });
export const Agent = z
  .object({
    id: Uuid,
    companyId: Uuid,
    slug: Slug,
    name: z.string(),
    roleTitle: z.string(),
    instructions: z.string(),
    instructionsDigest: z.string(),
    allowedTools: z.array(z.string()),
    modelRoute: z.string(),
    status: z.enum(['active', 'paused', 'retired']),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Agent' });
export const AgentList = z
  .object({ items: z.array(Agent) })
  .strict()
  .meta({ id: 'AgentList' });

export const ExecutionPolicyUpdate = z
  .object({
    allowedTools: z.array(ToolName).max(10),
    allowedModelRoutes: z.array(ModelRoute).min(1).max(10),
    maxSteps: z.number().int().min(1).max(50),
    maxToolCalls: z.number().int().min(0).max(100),
    maxTotalTokens: z.number().int().min(1000).max(2_000_000),
    maxDurationSeconds: z.number().int().min(10).max(7200),
  })
  .strict()
  .meta({ id: 'ExecutionPolicyUpdate' });
export const ExecutionPolicy = ExecutionPolicyUpdate.extend({
  companyId: Uuid,
  /** True when no policy was saved yet and the conservative defaults apply. */
  isDefault: z.boolean(),
  version: z.number().int().nonnegative(),
})
  .strict()
  .meta({ id: 'ExecutionPolicy' });

export const TaskState = z.enum(TASK_STATES);
export const TaskCreate = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().max(10000).default(''),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
    /** Repository the task changes (enables workspace tools for coding runs). */
    repositoryId: Uuid.nullable().default(null),
    /** Design brief the task explores or implements (DES-008 link). */
    designBriefId: Uuid.nullable().default(null),
  })
  .strict()
  .meta({ id: 'TaskCreate' });
export const Task = z
  .object({
    id: Uuid,
    projectId: Uuid,
    companyId: Uuid,
    title: z.string(),
    description: z.string(),
    acceptanceCriteria: z.array(z.string()),
    state: TaskState,
    assigneeAgentId: Uuid.nullable(),
    repositoryId: Uuid.nullable(),
    designBriefId: Uuid.nullable(),
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Task' });
export const TaskPage = pageOf(Task).meta({ id: 'TaskPage' });
export const TaskTransitionRequest = z
  .object({ to: TaskState, reason: z.string().trim().min(1).max(2000) })
  .strict()
  .meta({ id: 'TaskTransitionRequest' });
export const TaskTransition = z
  .object({
    id: Uuid,
    fromState: TaskState,
    toState: TaskState,
    actorType: z.enum(['human', 'agent', 'service']),
    actorId: Uuid,
    reason: z.string(),
    runId: Uuid.nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TaskTransition' });

export const RunUsage = z
  .object({
    steps: z.number(),
    toolCalls: z.number(),
    promptTokens: z.number(),
    completionTokens: z.number(),
  })
  .strict();
export const RunLimits = z
  .object({
    maxSteps: z.number(),
    maxToolCalls: z.number(),
    maxTotalTokens: z.number(),
    maxDurationSeconds: z.number(),
  })
  .strict();
export const AgentRun = z
  .object({
    id: Uuid,
    taskId: Uuid,
    taskTitle: z.string(),
    projectId: Uuid,
    agentId: Uuid,
    agentName: z.string(),
    agentVersion: z.number().int(),
    instructionsDigest: z.string(),
    modelProvider: z.string(),
    modelId: z.string(),
    adapterId: z.string(),
    state: z.enum(RUN_STATES),
    outcome: z.enum(RUN_OUTCOMES).nullable(),
    effectiveTools: z.array(z.string()),
    limits: RunLimits,
    usage: RunUsage,
    /** Agent output. Unverified: it has no authority until a human accepts the task. */
    output: z.string().nullable(),
    failureReason: z.string().nullable(),
    initiatedBy: Uuid,
    cancelRequestedAt: Timestamp.nullable(),
    createdAt: Timestamp,
    startedAt: Timestamp.nullable(),
    endedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'AgentRun' });
export const RunStart = z.object({ agentId: Uuid }).strict().meta({ id: 'RunStart' });
export const RunEvent = z
  .object({
    seq: z.number().int(),
    type: z.string(),
    payload: z.record(z.string(), z.unknown()),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunEvent' });
export const RunEventList = z
  .object({ items: z.array(RunEvent) })
  .strict()
  .meta({ id: 'RunEventList' });
export const RunEventsQuery = z
  .object({ after: z.coerce.number().int().min(-1).default(-1) })
  .strict();

export const TaskDetail = z
  .object({ task: Task, transitions: z.array(TaskTransition), runs: z.array(AgentRun) })
  .strict()
  .meta({ id: 'TaskDetail' });
