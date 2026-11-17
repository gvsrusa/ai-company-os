/**
 * Company and department blueprints (PRD ORG-006; ADR-0042). Mirrored by CHECK constraints in
 * migration 0026. A blueprint version is an immutable capture of a company's structure; applying
 * it creates what is missing and reports what is already present, so re-applying creates nothing.
 */
export const BLUEPRINT_ITEM_KINDS = [
  'department',
  'agent',
  'execution_policy',
  'approval_policy',
  'project',
  'requirement',
  'task',
] as const;
export type BlueprintItemKind = (typeof BLUEPRINT_ITEM_KINDS)[number];

/**
 * - create: missing, created by the apply;
 * - present: created earlier from a blueprint with the same template key;
 * - kept: a company policy already set (not the default) is kept, never overwritten;
 * - conflict: something else holds the slug; nothing is applied while any conflict remains.
 */
export const BLUEPRINT_PLAN_ACTIONS = ['create', 'present', 'kept', 'conflict'] as const;
export type BlueprintPlanAction = (typeof BLUEPRINT_PLAN_ACTIONS)[number];

/** Capture limits: a blueprint is a template, not a copy of a company's history. */
export const BLUEPRINT_LIMITS = {
  departments: 200,
  agents: 200,
  projects: 100,
  requirementsPerProject: 200,
  tasksPerProject: 200,
} as const;

/** Template keys: stable across captures, unique per company where applied. */
export const BLUEPRINT_KEY_PATTERN = /^[a-z_]+:[A-Za-z0-9._:/-]{1,280}$/;
