import { z } from 'zod';
import { Uuid } from './common.js';
import { BlueprintKey } from './blueprints.js';

/**
 * Cowork 23f — which canonical roles are qualified and installable in a company (ADR-0218
 * addendum). A read projection of the reviewed role catalog (`docs/design/cowork/manifests/`)
 * against the destination. Qualification belongs to a role *revision* (upstream definition,
 * local rules and required skill revisions) and needs passing workload evidence plus every
 * operation it depends on. Installability is this company's: the bound blueprint revision is
 * visible, the role-hire preview is not blocked, the execution policy allows its routes and
 * tools, and its required skill revisions are active. A role is `available` only when both hold;
 * `canHire` adds the caller's authority. Hiring stays with the signed role-hire preview.
 */
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Commit = z.string().regex(/^[0-9a-f]{40}$/);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const RoleQualificationBlocker = z
  .object({
    code: z.enum([
      'no_local_template',
      'operation_not_qualified',
      'no_evidence',
      'evidence_other_revision',
      'evidence_failed',
      'evidence_superseded',
      'reader_check_failed',
      'template_not_visible',
      'rules_changed',
      'hire_conflict',
      'route_denied',
      'tool_denied',
      'skill_missing',
      'skill_revoked',
    ]),
    detail: z.string(),
  })
  .strict();

/** One operation of the tools/formats or providers/harnesses/channels manifest. */
export const RoleQualificationOperation = z
  .object({
    id: z.string(),
    label: z.string(),
    ownerSlice: z.string(),
    status: z.enum(['qualified', 'notQualified']),
    blocker: z.string().nullable(),
  })
  .strict();

/**
 * The exercise that decides the revision's qualification. `references` name records only of the
 * company being viewed; `referencesWithheld` says others were recorded elsewhere.
 */
export const RoleQualificationEvidence = z
  .object({
    id: z.string(),
    outcome: z.enum(['passed', 'failed']),
    recordedAt: Day,
    owner: z.string(),
    environment: z.string(),
    outputDigest: Digest.nullable(),
    reader: z
      .object({
        name: z.string(),
        version: z.string(),
        outcome: z.enum(['passed', 'failed', 'notRequired']),
        observed: z.string().nullable(),
      })
      .strict(),
    references: z
      .object({
        taskId: Uuid.nullable(),
        runId: Uuid.nullable(),
        productionJobId: Uuid.nullable(),
        readerReceiptId: Uuid.nullable(),
      })
      .strict(),
    referencesWithheld: z.boolean(),
  })
  .strict();

export const RoleQualificationTemplate = z
  .object({
    blueprintId: Uuid,
    blueprintName: z.string(),
    versionId: Uuid,
    versionNumber: z.number().int().positive(),
    roleKey: BlueprintKey,
    /** The employee of this company holding the template's lineage, else null. */
    existingAgentId: Uuid.nullable(),
  })
  .strict();

export const RoleQualification = z
  .object({
    /** The canonical upstream assistant id. */
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    name: z.string(),
    /** The name the role inventory audit uses. */
    auditName: z.string(),
    family: z.string(),
    sortOrder: z.number().int(),
    upstream: z
      .object({
        ruleFile: z.string(),
        ruleDigest: Digest,
        skills: z.array(z.string()),
        agentRef: z.string(),
      })
      .strict(),
    /** The role revision a workload qualifies; null while no local template is pinned. */
    revision: Digest.nullable(),
    local: z
      .object({
        roleKey: BlueprintKey,
        rulesDigest: Digest,
        skills: z.array(z.object({ key: z.string(), digest: Digest }).strict()),
      })
      .strict()
      .nullable(),
    workload: z
      .object({
        id: z.string(),
        task: z.string(),
        criterion: z.string(),
        acceptedOutput: z.string(),
      })
      .strict(),
    operations: z.array(RoleQualificationOperation),
    qualification: z
      .object({
        state: z.enum(['qualified', 'notQualified']),
        evidence: RoleQualificationEvidence.nullable(),
        blockers: z.array(RoleQualificationBlocker),
      })
      .strict(),
    destination: z
      .object({
        state: z.enum(['installable', 'installed', 'notInstallable']),
        template: RoleQualificationTemplate.nullable(),
        blockers: z.array(RoleQualificationBlocker),
      })
      .strict(),
    /** Installable here and the caller may hire (owner/admin). */
    canHire: z.boolean(),
    /** Qualified and installable (or already installed) here. */
    available: z.boolean(),
    invalidators: z.array(z.string()),
  })
  .strict()
  .meta({ id: 'RoleQualification' });

export const RoleQualificationList = z
  .object({
    companyId: Uuid,
    manifest: z
      .object({
        id: z.literal('cowork-roles'),
        version: z.number().int().positive(),
        recordedAt: Day,
        owner: z.string(),
        baseline: z.object({ product: z.string(), release: z.string(), commit: Commit }).strict(),
        source: z
          .object({
            repository: z.string(),
            path: z.string(),
            commit: Commit,
            committedAt: Day,
            digest: Digest,
            manifestVersion: z.string(),
            count: z.number().int().nonnegative(),
          })
          .strict(),
        /** The operation manifests and the evidence index served with the role manifest. */
        files: z.array(
          z
            .object({
              id: z.enum([
                'cowork-tools-formats',
                'cowork-providers-harnesses-channels',
                'cowork-role-evidence',
              ]),
              version: z.number().int().positive(),
              recordedAt: Day,
              note: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
    /** Each canonical role counted once: the denominator, qualified revisions, available here. */
    totals: z
      .object({
        roles: z.number().int().nonnegative(),
        qualified: z.number().int().nonnegative(),
        available: z.number().int().nonnegative(),
      })
      .strict(),
    canHire: z.boolean(),
    items: z.array(RoleQualification),
  })
  .strict()
  .meta({ id: 'RoleQualificationList' });
