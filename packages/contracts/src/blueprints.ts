import { z } from 'zod';
import {
  APPROVAL_ACTIONS,
  BLUEPRINT_ITEM_KINDS,
  BLUEPRINT_KEY_PATTERN,
  BLUEPRINT_LIMITS,
  BLUEPRINT_PLAN_ACTIONS,
} from '@aicos/domain';
import { DisplayName, Slug, Timestamp, Uuid } from './common.js';
import { BuiltinToolName, ExecutionPolicyUpdate, ModelRoutes } from './runtime.js';
import { AgentDesignRole } from './design-system.js';
import { ApproverRole } from './approvals.js';
import { Environment } from './catalog.js';

/**
 * Company/department blueprints (PRD ORG-006; ADR-0042). A version's content is captured by the
 * platform from a company: department tree, agent role templates (never secrets, worker pools,
 * model endpoint credentials or integration tools, which are bound to one company's
 * connections), execution and approval policy defaults, and project templates with their
 * requirement and task templates.
 */
export const BlueprintKey = z.string().regex(BLUEPRINT_KEY_PATTERN);
export const BlueprintItemKind = z.enum(BLUEPRINT_ITEM_KINDS);
export const BlueprintPlanAction = z.enum(BLUEPRINT_PLAN_ACTIONS);

export const BlueprintDepartment = z
  .object({ key: BlueprintKey, slug: Slug, name: DisplayName, parentKey: BlueprintKey.nullable() })
  .strict();
export const BlueprintAgent = z
  .object({
    key: BlueprintKey,
    slug: Slug,
    name: DisplayName,
    roleTitle: DisplayName,
    instructions: z.string().trim().min(1).max(20000),
    allowedTools: z.array(BuiltinToolName).max(30),
    modelRoutes: ModelRoutes,
    designRole: AgentDesignRole,
    departmentKey: BlueprintKey.nullable(),
    reportsToKey: BlueprintKey.nullable(),
  })
  .strict();
export const BlueprintApprovalPolicy = z
  .object({
    action: z.enum(APPROVAL_ACTIONS),
    requiredApprovals: z.number().int().min(1).max(3),
    approverRole: ApproverRole,
    expiresAfterHours: z.number().int().min(1).max(720),
    gatedEnvironments: z.array(Environment).min(1).nullable(),
  })
  .strict();
export const BlueprintRequirement = z
  .object({
    key: BlueprintKey,
    statement: z.string().trim().min(1).max(2000),
    rationale: z.string().max(5000),
  })
  .strict();
export const BlueprintTask = z
  .object({
    key: BlueprintKey,
    title: z.string().trim().min(1).max(300),
    description: z.string().max(10000),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(20),
  })
  .strict();
export const BlueprintProject = z
  .object({
    key: BlueprintKey,
    slug: Slug,
    name: DisplayName,
    description: z.string().max(2000),
    requirements: z.array(BlueprintRequirement).max(BLUEPRINT_LIMITS.requirementsPerProject),
    tasks: z.array(BlueprintTask).max(BLUEPRINT_LIMITS.tasksPerProject),
  })
  .strict();
export const BlueprintContent = z
  .object({
    format: z.literal(1),
    departments: z.array(BlueprintDepartment).max(BLUEPRINT_LIMITS.departments),
    agents: z.array(BlueprintAgent).max(BLUEPRINT_LIMITS.agents),
    /** Null when the source company used the default policy. Integration tools are left out. */
    executionPolicy: ExecutionPolicyUpdate.extend({
      allowedTools: z.array(BuiltinToolName).max(30),
    })
      .strict()
      .nullable(),
    approvalPolicies: z.array(BlueprintApprovalPolicy).max(APPROVAL_ACTIONS.length),
    projects: z.array(BlueprintProject).max(BLUEPRINT_LIMITS.projects),
  })
  .strict()
  .meta({ id: 'BlueprintContent' });

export const BlueprintCreate = z
  .object({ name: DisplayName, description: z.string().trim().max(2000).default('') })
  .strict()
  .meta({ id: 'BlueprintCreate' });
export const Blueprint = z
  .object({
    id: Uuid,
    companyId: Uuid,
    name: z.string(),
    description: z.string(),
    createdBy: Uuid,
    createdAt: Timestamp,
    /** Highest captured version number; null before the first capture. */
    latestVersion: z.number().int().positive().nullable(),
  })
  .strict()
  .meta({ id: 'Blueprint' });
export const BlueprintList = z
  .object({ items: z.array(Blueprint) })
  .strict()
  .meta({ id: 'BlueprintList' });

export const BlueprintCounts = z
  .object({
    departments: z.number().int(),
    agents: z.number().int(),
    projects: z.number().int(),
    requirements: z.number().int(),
    tasks: z.number().int(),
    approvalPolicies: z.number().int(),
    executionPolicy: z.boolean(),
  })
  .strict();
export const BlueprintVersionSummary = z
  .object({
    id: Uuid,
    blueprintId: Uuid,
    number: z.number().int().positive(),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    capturedFromCompanyId: Uuid,
    createdBy: Uuid,
    createdAt: Timestamp,
    counts: BlueprintCounts,
  })
  .strict()
  .meta({ id: 'BlueprintVersionSummary' });
export const BlueprintVersion = BlueprintVersionSummary.extend({ content: BlueprintContent })
  .strict()
  .meta({ id: 'BlueprintVersion' });
export const BlueprintDetail = z
  .object({ blueprint: Blueprint, versions: z.array(BlueprintVersionSummary) })
  .strict()
  .meta({ id: 'BlueprintDetail' });

/** Capture takes no fields: the content is read from the company in the path. */
export const BlueprintCapture = z.object({}).strict().meta({ id: 'BlueprintCapture' });

export const BlueprintApply = z
  .object({
    versionId: Uuid,
    /** Returns the exact plan and writes nothing. */
    dryRun: z.boolean().default(false),
    /**
     * Apply blueprint policies weaker than the company's effective (default) policy. Without it
     * such policies are planned as `weakens` and not applied; with it each weakening is audited.
     */
    allowWeakerPolicies: z.boolean().default(false),
    /**
     * ADR-0154: the `planDigest` of the dry run the founder confirmed, required to apply. It binds
     * the tenant, target company, version, policy choice and every planned action with its
     * effective values; the apply recomputes the plan under its lock and changes nothing unless
     * the digest is the same (`blueprint_plan_changed` otherwise). Ignored by a dry run.
     */
    planDigest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
  })
  .strict()
  .refine((v) => v.dryRun || v.planDigest !== undefined, {
    path: ['planDigest'],
    message: 'required to apply: preview the plan with dryRun and confirm its planDigest',
  })
  .meta({ id: 'BlueprintApply' });
export const BlueprintPlanItem = z
  .object({
    kind: BlueprintItemKind,
    /** Template key; for policies `execution_policy` or `approval_policy:<action>`. */
    key: z.string(),
    action: BlueprintPlanAction,
    /** The existing or created object, when there is one. */
    id: Uuid.nullable(),
    detail: z.string().nullable(),
  })
  .strict();
export const BlueprintPlan = z
  .object({
    companyId: Uuid,
    versionId: Uuid,
    digest: z.string(),
    dryRun: z.boolean(),
    items: z.array(BlueprintPlanItem),
    created: z.number().int(),
    present: z.number().int(),
    kept: z.number().int(),
    /** Weaker policies left out (or, with allowWeakerPolicies, applied as `create`). */
    weakens: z.number().int(),
    conflicts: z.number().int(),
    /** The recorded application (null for a dry run). */
    applicationId: Uuid.nullable(),
    /** ADR-0154: the policy choice this plan was made with. */
    allowWeakerPolicies: z.boolean(),
    /**
     * ADR-0154: digest of what this plan binds (tenant, company, version and its digest, policy
     * choice, and each item's kind, key, action, existing id and detail, before anything is
     * created). Send it back as `planDigest` to apply exactly this plan.
     */
    planDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()
  .meta({ id: 'BlueprintPlan' });
