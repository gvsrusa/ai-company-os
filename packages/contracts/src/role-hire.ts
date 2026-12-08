import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { BlueprintAgent, BlueprintKey } from './blueprints.js';
import { Agent } from './runtime.js';

/**
 * Cowork 05 — preview and hire one role (ADR-0218). A role is one `BlueprintAgent` of an
 * immutable blueprint version. The preview shows exactly what hiring it into the destination
 * company would do, and signs a basis for the caller; the hire recomputes everything under the
 * company's blueprint lock and creates one employee and one immutable receipt, or nothing.
 *
 * Format-1 blueprints declare built-in tools and model routes only. No skill or sample-output
 * claim is made: no versioned source backs one yet.
 */
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const RoleHirePreviewQuery = z
  .object({ versionId: Uuid, roleKey: BlueprintKey })
  .strict()
  .meta({ id: 'RoleHirePreviewQuery' });

/** A relationship the role declares in its template. */
export const RoleHireDependencyKind = z.enum(['department', 'manager']);

/**
 * The destination revisions a hire is made against, signed for the caller, tenant, destination
 * company, version and role key (`token`). Policy version `0` is the unsaved default policy.
 * `departmentId`/`managerId` are the destination records the template's relationships resolve to,
 * or null when they are omitted.
 */
export const RoleHireBasis = z
  .object({
    versionId: Uuid,
    roleKey: BlueprintKey,
    sourceDigest: Digest,
    policyVersion: z.number().int().min(0),
    departmentId: Uuid.nullable(),
    managerId: Uuid.nullable(),
    token: z.string().min(1).max(4096),
  })
  .strict()
  .meta({ id: 'RoleHireBasis' });

/**
 * One declared relationship: `resolved` to an existing destination record (by the same template
 * key, or a department by the same slug), or `omitted`, which the hire must confirm. Hiring never
 * creates the department or manager.
 */
export const RoleHireDependency = z
  .object({
    kind: RoleHireDependencyKind,
    key: BlueprintKey,
    /** The related record's name in the source version (the key when the version lacks it). */
    sourceName: z.string(),
    state: z.enum(['resolved', 'omitted']),
    target: z
      .object({ id: Uuid, name: z.string(), matchedBy: z.enum(['templateKey', 'slug']) })
      .strict()
      .nullable(),
    detail: z.string(),
  })
  .strict();

/** What blocks the hire. Nothing is written while any is present. */
export const RoleHireConflict = z
  .object({
    code: z.enum(['slug_taken', 'key_other_revision', 'retired']),
    agentId: Uuid,
    detail: z.string(),
  })
  .strict();

/** Requested by the template, permitted by the destination policy, and refused by it. */
export const RoleHireCapabilities = z
  .object({
    requested: z.array(z.string()),
    effective: z.array(z.string()),
    denied: z.array(z.string()),
  })
  .strict();

export const RoleHirePreview = z
  .object({
    companyId: Uuid,
    blueprintId: Uuid,
    blueprintName: z.string(),
    versionId: Uuid,
    versionNumber: z.number().int().positive(),
    sourceDigest: Digest,
    role: BlueprintAgent,
    instructionsDigest: Digest,
    dependencies: z.array(RoleHireDependency),
    tools: RoleHireCapabilities,
    routes: RoleHireCapabilities,
    policy: z
      .object({
        version: z.number().int().min(0),
        isDefault: z.boolean(),
        routing: z.enum(['ordered', 'observed']),
      })
      .strict(),
    /**
     * Whether the destination policy lets this role plan at all: with ordered routing its first
     * route must be allowed, otherwise any one. The hire is still possible; the employee is shown
     * as unable to run until the policy or its routes change.
     */
    routeAllowed: z.boolean(),
    disposition: z.enum(['ready', 'alreadyInstalled', 'blocked']),
    /** The employee holding this exact lineage (alreadyInstalled), else null. */
    existingAgentId: Uuid.nullable(),
    conflicts: z.array(RoleHireConflict),
    /** The caller's role may hire (owner/admin: blueprint.manage and agent.manage). */
    canHire: z.boolean(),
    /** No workload has been qualified for a hired role yet. */
    qualification: z.literal('not_qualified'),
    /** Present when the disposition is `ready`. Send it back unchanged to hire. */
    basis: RoleHireBasis.nullable(),
  })
  .strict()
  .meta({ id: 'RoleHirePreview' });

export const RoleHireCreate = z
  .object({
    versionId: Uuid,
    roleKey: BlueprintKey,
    /** Every omitted relationship of the preview, confirmed. */
    confirmOmitted: z.array(RoleHireDependencyKind).max(2).default([]),
    basis: RoleHireBasis,
  })
  .strict()
  .meta({ id: 'RoleHireCreate' });

export const RoleHireReceipt = z
  .object({
    /** The immutable receipt; null when the employee came from a full blueprint apply. */
    receiptId: Uuid.nullable(),
    companyId: Uuid,
    agentId: Uuid,
    versionId: Uuid,
    roleKey: BlueprintKey,
    sourceDigest: Digest,
    disposition: z.enum(['created', 'alreadyInstalled']),
    origin: z.enum(['roleHire', 'blueprintApply']),
    hiredBy: Uuid.nullable(),
    hiredAt: Timestamp.nullable(),
    agent: Agent,
  })
  .strict()
  .meta({ id: 'RoleHireReceipt' });
