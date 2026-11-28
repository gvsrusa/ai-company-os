import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';

/**
 * Task plan drafts from an objective (ADR-0059). A planner agent proposes tasks for one project
 * linked to the objective; a person edits, selects and applies them. Model output is untrusted
 * data: it is parsed with PlanModelOutput and never executed or rendered as HTML.
 */
export const PLAN_MAX_TASKS = 30;
export const PlanTaskKey = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'lowercase letters, digits and dashes (max 40)');
const Criteria = z.array(z.string().trim().min(1).max(500)).max(20);
const DependsOn = z.array(PlanTaskKey).max(PLAN_MAX_TASKS);

export const PlanDraftStatus = z.enum(['draft', 'generating', 'ready', 'failed', 'applied']);

export const PlanDraftCreate = z
  .object({
    /** Must be a project linked to the objective. */
    projectId: Uuid,
    /** The AI employee who plans; it gets no tools at all. */
    agentId: Uuid,
  })
  .strict()
  .meta({ id: 'PlanDraftCreate' });

export const PlanDraftTask = z
  .object({
    key: PlanTaskKey,
    position: z.number().int().min(0),
    title: z.string(),
    description: z.string(),
    acceptanceCriteria: z.array(z.string()),
    dependsOn: z.array(z.string()),
    selected: z.boolean(),
    /** Set once the draft is applied and this task was created. */
    createdTaskId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'PlanDraftTask' });

const PlanDraftBase = z.object({
  id: Uuid,
  companyId: Uuid,
  objectiveId: Uuid,
  /** Objective version the plan was drafted from; apply refuses a changed objective. */
  objectiveVersion: Version,
  projectId: Uuid,
  projectName: z.string(),
  agentId: Uuid,
  agentVersion: Version,
  plannerName: z.string(),
  status: PlanDraftStatus,
  planningRunId: Uuid,
  modelRoutes: z.array(z.string()),
  /** Route that answered; null until the planning run called a model successfully. */
  modelRoute: z.string().nullable(),
  limits: z
    .object({
      maxTotalTokens: z.number(),
      maxCostMicros: z.number(),
      maxDurationSeconds: z.number(),
    })
    .strict(),
  usage: z
    .object({ promptTokens: z.number(), completionTokens: z.number(), costMicros: z.number() })
    .strict(),
  failureReason: z.string().nullable(),
  createdBy: Uuid,
  version: Version,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  generatedAt: Timestamp.nullable(),
  appliedAt: Timestamp.nullable(),
  appliedBy: Uuid.nullable(),
});
export const PlanDraft = PlanDraftBase.extend({ tasks: z.array(PlanDraftTask) })
  .strict()
  .meta({ id: 'PlanDraft' });
export const PlanDraftSummary = PlanDraftBase.extend({ taskCount: z.number().int().min(0) })
  .strict()
  .meta({ id: 'PlanDraftSummary' });
export const PlanDraftList = z
  .object({ items: z.array(PlanDraftSummary) })
  .strict()
  .meta({ id: 'PlanDraftList' });

/** Edits proposed tasks by key while the draft is ready (If-Match). Keys never change. */
export const PlanDraftTaskEdit = z
  .object({
    key: PlanTaskKey,
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().trim().max(10000).optional(),
    acceptanceCriteria: Criteria.optional(),
    dependsOn: DependsOn.optional(),
    selected: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.entries(v).some(([k, x]) => k !== 'key' && x !== undefined), {
    message: 'at least one field besides key is required',
  });
export const PlanDraftUpdate = z
  .object({ tasks: z.array(PlanDraftTaskEdit).min(1).max(PLAN_MAX_TASKS) })
  .strict()
  .refine((v) => new Set(v.tasks.map((t) => t.key)).size === v.tasks.length, {
    message: 'each key may appear once',
    path: ['tasks'],
  })
  .meta({ id: 'PlanDraftUpdate' });

// ------------------------------------------------------------------ model output
/** What the planner must answer: JSON only, validated strictly (unknown fields are refused). */
export const PlanModelOutput = z
  .object({
    tasks: z
      .array(
        z
          .object({
            key: PlanTaskKey,
            title: z.string().trim().min(1).max(300),
            description: z.string().trim().max(10000).default(''),
            acceptanceCriteria: Criteria.default([]),
            dependsOn: DependsOn.default([]),
          })
          .strict(),
      )
      .min(1)
      .max(PLAN_MAX_TASKS),
  })
  .strict();
export type PlanModelOutput = z.infer<typeof PlanModelOutput>;

/**
 * The first dependency cycle among `tasks` (keys in order, first key repeated at the end), or
 * null. Dependencies on keys not in `tasks` are ignored (a deselected task is not applied).
 */
export function planCycle(tasks: readonly { key: string; dependsOn: readonly string[] }[]) {
  const deps = new Map(tasks.map((t) => [t.key, t.dependsOn.filter((d) => d !== t.key)]));
  const self = tasks.find((t) => t.dependsOn.includes(t.key));
  if (self) return [self.key, self.key];
  const state = new Map<string, 'open' | 'done'>();
  const path: string[] = [];
  const visit = (k: string): string[] | null => {
    if (state.get(k) === 'done') return null;
    if (state.get(k) === 'open') return [...path.slice(path.indexOf(k)), k];
    state.set(k, 'open');
    path.push(k);
    for (const d of deps.get(k) ?? []) {
      if (!deps.has(d)) continue;
      const c = visit(d);
      if (c) return c;
    }
    path.pop();
    state.set(k, 'done');
    return null;
  };
  for (const t of tasks) {
    const c = visit(t.key);
    if (c) return c;
  }
  return null;
}

export type PlanParseResult = { ok: true; plan: PlanModelOutput } | { ok: false; reason: string };

/**
 * Parses a planner answer. Accepts a bare JSON object, optionally inside one ```json fence.
 * Refuses anything else, duplicate keys, unknown or self dependencies and cycles. The reason
 * names what was wrong, never the model's text.
 */
export function parsePlanOutput(text: string): PlanParseResult {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text.trim());
  const body = (fenced?.[1] ?? text).trim();
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'The planner did not answer with a JSON object.' };
  }
  const r = PlanModelOutput.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    return {
      ok: false,
      reason: `The planner's answer does not match the plan format (${issues}).`.slice(0, 1000),
    };
  }
  const keys = r.data.tasks.map((t) => t.key);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) return { ok: false, reason: `The planner used the task key ${dup} twice.` };
  for (const t of r.data.tasks)
    for (const d of t.dependsOn)
      if (!keys.includes(d))
        return { ok: false, reason: `Task ${t.key} depends on ${d}, which is not in the plan.` };
  const cyc = planCycle(r.data.tasks);
  if (cyc)
    return { ok: false, reason: `The planned dependencies form a cycle (${cyc.join(' → ')}).` };
  return { ok: true, plan: r.data };
}
