import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  SKILL_FILE_BYTES_MAX,
  SKILL_FILES_MAX,
  SKILL_PACKAGE_BYTES_MAX,
  SkillDiff,
  SkillInstallation,
  SkillKey,
  SkillManifest,
  SkillVersion,
} from './skill-versions.js';

/**
 * Cowork 06b — import skill packages and revoke the reviewed set of revisions (ADR-0223
 * addendum). Intake takes a folder, a parent folder of several packages, a ZIP or one SKILL.md
 * under one set of ceilings and returns one attributable result per candidate. Accepted
 * candidates are normalized into `aicos.skill/v1` and verified like a pasted package; nothing is
 * installed until a person selects an exact digest. Package-level limits are 06's: 16 UTF-8
 * instruction/data files, 32 KiB per file, 64 KiB per package.
 */
export const SKILL_INTAKE_LIMITS = {
  /** Bytes received: the archive, or the sum of the uploaded files. */
  inputBytes: 512 * 1024,
  /** Declared and actual expanded size of every entry together. */
  expandedBytes: 2 * 1024 * 1024,
  entries: 256,
  depth: 6,
  pathBytes: 600,
  packages: 16,
  seconds: 2,
  files: SKILL_FILES_MAX,
  fileBytes: SKILL_FILE_BYTES_MAX,
  packageBytes: SKILL_PACKAGE_BYTES_MAX,
} as const;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const trimmed = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((s) => s.trim() === s, 'No leading or trailing whitespace');
const Actor = z.object({ id: Uuid, you: z.boolean() }).strict();

/** `registry`: staged by a Cowork 25 registry import (ADR-0234), never uploaded. */
export const SkillIntakeSource = z.enum(['folder', 'parent', 'zip', 'skillMd', 'registry']);
export const SkillIntakePublisher = z
  .object({ kind: z.enum(['company', 'thirdParty']), name: trimmed(1, 120) })
  .strict()
  .meta({ id: 'SkillIntakePublisher' });

/** One uploaded entry. Browsers send files; other clients may report links and special files. */
export const SkillIntakeEntry = z
  .object({
    path: z.string().min(1).max(SKILL_INTAKE_LIMITS.pathBytes),
    type: z.enum(['file', 'directory', 'symlink', 'special']),
    executable: z.boolean(),
    contentBase64: z.string().max(Math.ceil(SKILL_INTAKE_LIMITS.inputBytes / 3) * 4),
  })
  .strict()
  .meta({ id: 'SkillIntakeEntry' });

const Claim = { publisher: SkillIntakePublisher, sourceRef: trimmed(1, 500).nullable() };
export const SkillIntakeCreate = z
  .discriminatedUnion('source', [
    z
      .object({
        source: z.literal('folder'),
        entries: z.array(SkillIntakeEntry).min(1).max(SKILL_INTAKE_LIMITS.entries),
        ...Claim,
      })
      .strict(),
    z
      .object({
        source: z.literal('parent'),
        entries: z.array(SkillIntakeEntry).min(1).max(SKILL_INTAKE_LIMITS.entries),
        ...Claim,
      })
      .strict(),
    z
      .object({
        source: z.literal('zip'),
        archiveBase64: z
          .string()
          .min(1)
          .max(Math.ceil(SKILL_INTAKE_LIMITS.inputBytes / 3) * 4),
        ...Claim,
      })
      .strict(),
    z
      .object({
        source: z.literal('skillMd'),
        content: z.string().min(1).max(SKILL_INTAKE_LIMITS.inputBytes),
        ...Claim,
      })
      .strict(),
  ])
  .superRefine((b, ctx) => {
    if ((b.publisher.kind === 'thirdParty') !== (b.sourceRef !== null))
      ctx.addIssue({
        code: 'custom',
        path: ['sourceRef'],
        message:
          'a third-party package names where it came from; a company one has no outside source',
      });
  })
  .meta({ id: 'SkillIntakeCreate' });

export const SkillIntakeIssueCode = z.enum([
  'traversal',
  'link',
  'specialFile',
  'executable',
  'duplicatePath',
  'notText',
  'invalidPath',
  'fileTooLarge',
  'tooManyFiles',
  'packageTooLarge',
  'missingInstructions',
  'metadata',
  'verification',
]);
export const SkillIntakeIssue = z
  .object({ path: z.string(), code: SkillIntakeIssueCode, message: z.string() })
  .strict()
  .meta({ id: 'SkillIntakeIssue' });

/** A normalized file: relative path, kind, size and digest (the manifest entry). */
export const SkillIntakeFile = z
  .object({
    path: z.string(),
    kind: z.enum(['instructions', 'data']),
    bytes: z.number().int().min(0),
    digest: Digest,
  })
  .strict()
  .meta({ id: 'SkillIntakeFile' });

/** One candidate package and what selecting it would change in the company now. */
export const SkillIntakeItem = z
  .object({
    id: Uuid,
    ordinal: z.number().int().min(0),
    /** The candidate's folder within the upload ('' for the upload itself). */
    root: z.string(),
    disposition: z.enum(['accepted', 'rejected']),
    issues: z.array(SkillIntakeIssue),
    key: SkillKey.nullable(),
    version: z.string().nullable(),
    packageDigest: Digest.nullable(),
    fileCount: z.number().int().min(0),
    totalBytes: z.number().int().min(0),
    /** The staged bytes were disposed of (24 h); it can no longer be selected. */
    disposed: z.boolean(),
    name: z.string().nullable(),
    description: z.string().nullable(),
    publisher: z.object({ kind: z.string(), name: z.string() }).strict().nullable(),
    sourceRef: z.string().nullable(),
    requiredTools: z.array(z.string()),
    files: z.array(SkillIntakeFile),
    existingVersion: z
      .object({ id: Uuid, sameBytes: z.boolean(), revoked: z.boolean() })
      .strict()
      .nullable(),
    installation: SkillInstallation.nullable(),
    /** The installation revision a selection is reviewed against (0 when not installed). */
    priorRevision: z.number().int().min(0),
    diff: SkillDiff.nullable(),
    selection: z
      .object({
        versionId: Uuid,
        approved: z.boolean(),
        selectedBy: Actor,
        selectedAt: Timestamp,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'SkillIntakeItem' });

export const SkillIntake = z
  .object({
    id: Uuid,
    companyId: Uuid,
    source: SkillIntakeSource,
    publisher: z.object({ kind: z.enum(['company', 'thirdParty']), name: z.string() }).strict(),
    sourceRef: z.string().nullable(),
    receivedBytes: z.number().int().min(0),
    expandedBytes: z.number().int().min(0),
    entryCount: z.number().int().min(0),
    /** Paths beside the packages of a parent upload, not part of any candidate. */
    ignored: z.array(z.string()),
    createdBy: Actor,
    createdAt: Timestamp,
    discardAfter: Timestamp,
    canApprove: z.boolean(),
    items: z.array(SkillIntakeItem),
  })
  .strict()
  .meta({ id: 'SkillIntake' });

/** One candidate with the exact staged text of each file (inert: shown, never run). */
export const SkillIntakeItemDetail = z
  .object({
    intakeId: Uuid,
    companyId: Uuid,
    item: SkillIntakeItem,
    manifest: SkillManifest.nullable(),
    files: z.array(SkillIntakeFile.extend({ content: z.string().nullable() }).strict()),
  })
  .strict()
  .meta({ id: 'SkillIntakeItemDetail' });

export const SkillIntakeSelection = z
  .object({
    items: z
      .array(
        z
          .object({
            itemId: Uuid,
            /** The digest the person reviewed. */
            packageDigest: Digest,
            /** The installation revision it was reviewed against. */
            priorRevision: z.number().int().min(0),
          })
          .strict(),
      )
      .min(1)
      .max(16),
  })
  .strict()
  .meta({ id: 'SkillIntakeSelection' });

export const SkillIntakeInstallReceipt = z
  .object({
    intakeId: Uuid,
    /** True when pinned for company use (owner/admin); false for private drafts. */
    approved: z.boolean(),
    items: z.array(
      z
        .object({ itemId: Uuid, version: SkillVersion, installation: SkillInstallation.nullable() })
        .strict(),
    ),
    intake: SkillIntake,
  })
  .strict()
  .meta({ id: 'SkillIntakeInstallReceipt' });

/** Who and what uses a skill, as the reader may see it. */
export const SkillUsedBy = z
  .object({
    companyId: Uuid,
    key: SkillKey,
    installation: z
      .object({
        versionId: Uuid,
        version: z.string(),
        packageDigest: Digest,
        revision: z.number().int().positive(),
        state: z.enum(['active', 'revoked']),
      })
      .strict()
      .nullable(),
    assignments: z.array(
      z
        .object({
          agentId: Uuid,
          agentName: z.string(),
          agentStatus: z.string(),
          revision: z.number().int().positive(),
        })
        .strict(),
    ),
    runs: z.array(
      z
        .object({
          runId: Uuid,
          taskId: Uuid,
          agentId: Uuid,
          runState: z.string(),
          inFlight: z.boolean(),
          versionId: Uuid,
          version: z.string(),
          packageDigest: Digest,
          receiptState: z.enum(['active', 'excluded']),
          recordedAt: Timestamp,
        })
        .strict(),
    ),
    planDrafts: z.array(
      z
        .object({
          planDraftId: Uuid,
          planningRunId: Uuid,
          status: z.string(),
          versionId: Uuid,
          version: z.string(),
          packageDigest: Digest,
          receiptState: z.enum(['active', 'excluded']),
          recordedAt: Timestamp,
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'SkillUsedBy' });

export const SkillVersionFileQuery = z.object({ path: z.string().min(1).max(600) }).strict();
/** One file of one version, exactly as reviewed and digested. */
export const SkillVersionFile = z
  .object({
    versionId: Uuid,
    companyId: Uuid,
    key: SkillKey,
    version: z.string(),
    status: z.enum(['draft', 'approved', 'revoked']),
    packageDigest: Digest,
    path: z.string(),
    kind: z.enum(['instructions', 'data']),
    bytes: z.number().int().min(0),
    digest: Digest,
    content: z.string(),
  })
  .strict()
  .meta({ id: 'SkillVersionFile' });

export const SkillRevocationSet = z
  .object({ versionIds: z.array(Uuid).min(1).max(50) })
  .strict()
  .meta({ id: 'SkillRevocationSet' });

const RevokedVersion = z
  .object({
    versionId: Uuid,
    key: SkillKey,
    name: z.string(),
    version: z.string(),
    packageDigest: Digest,
    installationRevision: z.number().int().positive(),
  })
  .strict();

/** What revoking a set affects now, and the digest a confirmation binds. */
export const SkillRevocationImpact = z
  .object({
    companyId: Uuid,
    versions: z.array(RevokedVersion),
    assignments: z.array(
      z
        .object({
          agentId: Uuid,
          agentName: z.string(),
          key: SkillKey,
          revision: z.number().int().positive(),
        })
        .strict(),
    ),
    /** Queued or running runs given one of these versions: each is refused its next effect. */
    runs: z.array(
      z
        .object({ runId: Uuid, taskId: Uuid, agentId: Uuid, key: SkillKey, state: z.string() })
        .strict(),
    ),
    /** Plan drafts still planning with one of these versions: their next model call is refused. */
    planDrafts: z.array(
      z.object({ planDraftId: Uuid, key: SkillKey, status: z.string() }).strict(),
    ),
    impactDigest: Digest,
  })
  .strict()
  .meta({ id: 'SkillRevocationImpact' });

export const SkillRevocationBatchCreate = z
  .object({
    versionIds: z.array(Uuid).min(1).max(50),
    impactDigest: Digest,
    reason: trimmed(1, 500),
  })
  .strict()
  .meta({ id: 'SkillRevocationBatchCreate' });

/** Content-free receipt of one confirmed batch revocation. */
export const SkillRevocationBatch = z
  .object({
    id: Uuid,
    companyId: Uuid,
    impactDigest: Digest,
    reason: z.string(),
    revokedBy: Actor,
    createdAt: Timestamp,
    versions: z.array(RevokedVersion),
    assignmentCount: z.number().int().min(0),
    fencedRuns: z.number().int().min(0),
    planDrafts: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'SkillRevocationBatch' });

/** What a plan draft's planning run was given (06 follow-up); empty for older drafts. */
export const PlanDraftSkillReceipt = z
  .object({
    planDraftId: Uuid,
    companyId: Uuid,
    planningRunId: Uuid,
    agentId: Uuid,
    items: z.array(
      z
        .object({
          key: SkillKey,
          name: z.string(),
          versionId: Uuid,
          version: z.string(),
          packageDigest: Digest,
          installationRevision: z.number().int().positive(),
          requiredTools: z.array(z.string()),
          source: z.enum(['builtin', 'company', 'thirdParty']),
          publisher: z.object({ kind: z.string(), name: z.string() }).strict(),
          state: z.enum(['active', 'excluded']),
          reason: z.enum(['excludedForTask', 'missingTools', 'revoked']).nullable(),
          missingTools: z.array(z.string()),
          recordedAt: Timestamp,
          revokedSince: z.object({ reason: z.string(), revokedAt: Timestamp }).strict().nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'PlanDraftSkillReceipt' });
