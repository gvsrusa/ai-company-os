import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Cowork 06 — install, activate and revoke one versioned skill (ADR-0223). One bounded package
 * format (`aicos.skill/v1`) carries built-in, company-authored and reviewed third-party content:
 * reviewed instructions and data only. Installing instructions confers no tool, connector or
 * executable permission: a run is given a skill only when it already holds every tool the skill
 * requires.
 */
export const SKILL_SCHEMA = 'aicos.skill/v1';
export const SKILL_RUNTIME = 'aicos-agent-runtime/1';
export const SKILL_FILES_MAX = 16;
export const SKILL_FILE_BYTES_MAX = 32 * 1024;
export const SKILL_PACKAGE_BYTES_MAX = 64 * 1024;
export const SKILL_TOOLS_MAX = 30;
export const SKILL_PARAMS_MAX = 20;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const trimmed = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((s) => s.trim() === s, 'No leading or trailing whitespace');

export const SkillKey = z.string().regex(/^[a-z][a-z0-9-]{1,62}$/, 'A skill key');
export const SkillSemver = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/, 'MAJOR.MINOR.PATCH');
export const SkillSource = z.enum(['builtin', 'company', 'thirdParty']);
export const SkillPublisherKind = z.enum(['platform', 'company', 'thirdParty']);
/** A tool a skill needs: a built-in tool, `http:<alias>` or `mcp:<alias>:<tool>`. */
export const SkillTool = z
  .string()
  .max(100)
  .regex(
    /^(?:[a-z][a-z_]{1,62}|http:[a-z][a-z0-9-]{1,30}|mcp:[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_.-]{1,64})$/,
  );
const FilePath = z
  .string()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){0,4}$/)
  .refine((p) => !p.split('/').some((s) => s === '.' || s === '..'), 'No . or .. segments');

const Param = z
  .object({ name: z.string().regex(/^[a-z][A-Za-z0-9_]{0,63}$/), description: trimmed(1, 500) })
  .strict();

/** A manifest entry: the file's path, kind, digest of its UTF-8 bytes and size. */
export const SkillFileEntry = z
  .object({
    path: FilePath,
    /** `executable` is refused: it needs a separately qualified worker path. */
    kind: z.enum(['instructions', 'data']),
    digest: Digest,
    bytes: z.number().int().min(0).max(SKILL_FILE_BYTES_MAX),
  })
  .strict()
  .meta({ id: 'SkillFileEntry' });

export const SkillManifest = z
  .object({
    schema: z.literal(SKILL_SCHEMA),
    key: SkillKey,
    name: trimmed(1, 120),
    version: SkillSemver,
    description: trimmed(1, 1000),
    publisher: z.object({ kind: SkillPublisherKind, name: trimmed(1, 120) }).strict(),
    source: z.object({ kind: SkillSource, ref: trimmed(1, 500).nullable() }).strict(),
    requiredTools: z.array(SkillTool).max(SKILL_TOOLS_MAX),
    inputs: z.array(Param).max(SKILL_PARAMS_MAX),
    outputs: z.array(Param).max(SKILL_PARAMS_MAX),
    compatibility: z.object({ runtime: z.literal(SKILL_RUNTIME) }).strict(),
    files: z.array(SkillFileEntry).min(1).max(SKILL_FILES_MAX),
  })
  .strict()
  .refine((m) => m.files.filter((f) => f.kind === 'instructions').length === 1, {
    message: 'a package has exactly one instructions file',
    path: ['files'],
  })
  .refine(
    (m) =>
      ({ builtin: 'platform', company: 'company', thirdParty: 'thirdParty' })[m.source.kind] ===
      m.publisher.kind,
    { message: 'the publisher must match the source', path: ['publisher', 'kind'] },
  )
  .refine((m) => m.source.kind !== 'thirdParty' || m.source.ref !== null, {
    message: 'a third-party package names where it came from',
    path: ['source', 'ref'],
  })
  .meta({ id: 'SkillManifest' });

/** The bytes to import: the manifest and each file's text. */
export const SkillPackage = z
  .object({
    manifest: SkillManifest,
    files: z
      .array(z.object({ path: FilePath, content: z.string().max(SKILL_FILE_BYTES_MAX) }).strict())
      .min(1)
      .max(SKILL_FILES_MAX),
  })
  .strict()
  .meta({ id: 'SkillPackage' });

/** What to preview: a built-in by key, or a company-authored or third-party package. */
export const SkillImport = z
  .discriminatedUnion('source', [
    z.object({ source: z.literal('builtin'), key: SkillKey }).strict(),
    z.object({ source: z.literal('company'), package: SkillPackage }).strict(),
    z.object({ source: z.literal('thirdParty'), package: SkillPackage }).strict(),
  ])
  .meta({ id: 'SkillImport' });

const InstallBinding = {
  /** The package digest the person reviewed in the preview. */
  packageDigest: Digest,
  /** The installation revision the preview showed (0 when not installed). */
  priorRevision: z.number().int().min(0),
};
/** Confirm an install/update (owner/admin) or record a private draft (other members). */
export const SkillInstall = z
  .discriminatedUnion('source', [
    z.object({ source: z.literal('builtin'), key: SkillKey, ...InstallBinding }).strict(),
    z.object({ source: z.literal('company'), package: SkillPackage, ...InstallBinding }).strict(),
    z
      .object({ source: z.literal('thirdParty'), package: SkillPackage, ...InstallBinding })
      .strict(),
  ])
  .meta({ id: 'SkillInstall' });

/** Approve a reviewed draft: binds the version, its digest and the installation revision. */
export const SkillReview = z
  .object({ versionId: Uuid, packageDigest: Digest, priorRevision: z.number().int().min(0) })
  .strict()
  .meta({ id: 'SkillReview' });

export const SkillRevocationCreate = z
  .object({ versionId: Uuid, priorRevision: z.number().int().min(1), reason: trimmed(1, 500) })
  .strict()
  .meta({ id: 'SkillRevocationCreate' });

const Actor = z.object({ id: Uuid, you: z.boolean() }).strict();

export const SkillVersionStatus = z.enum(['draft', 'approved', 'revoked']);
export const SkillVersion = z
  .object({
    id: Uuid,
    companyId: Uuid,
    key: SkillKey,
    version: z.string(),
    name: z.string(),
    source: SkillSource,
    publisher: z.object({ kind: SkillPublisherKind, name: z.string() }).strict(),
    description: z.string(),
    packageDigest: Digest,
    requiredTools: z.array(z.string()),
    createdBy: Actor,
    createdAt: Timestamp,
    approval: z
      .object({
        installationRevision: z.number().int().positive(),
        approvedBy: Actor,
        approvedAt: Timestamp,
      })
      .strict()
      .nullable(),
    revocation: z
      .object({
        installationRevision: z.number().int().positive(),
        reason: z.string(),
        revokedBy: Actor,
        revokedAt: Timestamp,
      })
      .strict()
      .nullable(),
    status: SkillVersionStatus,
    /** Present on detail reads: the reviewed bytes. */
    manifest: SkillManifest.optional(),
    files: z
      .array(
        z
          .object({ path: z.string(), kind: z.enum(['instructions', 'data']), content: z.string() })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .meta({ id: 'SkillVersion' });

export const SkillInstallation = z
  .object({
    key: SkillKey,
    state: z.enum(['active', 'revoked']),
    revision: z.number().int().positive(),
    versionId: Uuid,
    version: SkillVersion,
    updatedBy: Actor,
    updatedAt: Timestamp,
    assignedCount: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'SkillInstallation' });

/** One employee's assignment of one skill and whether it could use the installed version. */
export const SkillAssignment = z
  .object({
    agentId: Uuid,
    agentName: z.string(),
    agentStatus: z.string(),
    key: SkillKey,
    state: z.enum(['assigned', 'removed', 'unassigned']),
    /** Assignment revision; 0 before the first. Sent back as If-Match. */
    revision: z.number().int().min(0),
    effectiveTools: z.array(z.string()),
    missingTools: z.array(z.string()),
    canUse: z.boolean(),
  })
  .strict()
  .meta({ id: 'SkillAssignment' });

export const SkillAssignmentUpdate = z
  .object({ assigned: z.boolean() })
  .strict()
  .meta({ id: 'SkillAssignmentUpdate' });

export const SkillBuiltinEntry = z
  .object({
    key: SkillKey,
    name: z.string(),
    version: z.string(),
    description: z.string(),
    packageDigest: Digest,
    requiredTools: z.array(z.string()),
    installedVersion: z.string().nullable(),
    manifest: SkillManifest.optional(),
    files: z
      .array(
        z
          .object({ path: z.string(), kind: z.enum(['instructions', 'data']), content: z.string() })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .meta({ id: 'SkillBuiltinEntry' });

export const SkillCatalogQuery = z.object({ source: SkillSource.optional() }).strict();
export const SkillCatalog = z
  .object({
    companyId: Uuid,
    canManage: z.boolean(),
    canAuthor: z.boolean(),
    installed: z.array(SkillInstallation),
    drafts: z.array(SkillVersion),
    builtins: z.array(SkillBuiltinEntry),
  })
  .strict()
  .meta({ id: 'SkillCatalog' });

export const SkillDetail = z
  .object({
    companyId: Uuid,
    key: SkillKey,
    canManage: z.boolean(),
    installation: SkillInstallation.nullable(),
    /** Every version the caller may see, newest version first, with its reviewed bytes. */
    versions: z.array(SkillVersion),
    assignments: z.array(SkillAssignment),
    builtin: SkillBuiltinEntry.nullable(),
  })
  .strict()
  .meta({ id: 'SkillDetail' });

const FileRef = z.object({ path: z.string(), digest: Digest }).strict();
export const SkillDiff = z
  .object({
    versionFrom: z.string(),
    versionTo: z.string(),
    digestFrom: Digest,
    digestTo: Digest,
    toolsAdded: z.array(z.string()),
    toolsRemoved: z.array(z.string()),
    toolsKept: z.array(z.string()),
    filesAdded: z.array(FileRef),
    filesRemoved: z.array(FileRef),
    filesChanged: z.array(z.object({ path: z.string(), from: Digest, to: Digest }).strict()),
    filesUnchanged: z.array(FileRef),
    inputsChanged: z.boolean(),
    outputsChanged: z.boolean(),
  })
  .strict()
  .meta({ id: 'SkillDiff' });

/** What installing would change. Nothing is written by a preview. */
export const SkillPreview = z
  .object({
    companyId: Uuid,
    source: SkillSource,
    key: SkillKey,
    version: z.string(),
    name: z.string(),
    publisher: z.object({ kind: SkillPublisherKind, name: z.string() }).strict(),
    packageDigest: Digest,
    manifest: SkillManifest,
    files: z.array(
      z
        .object({ path: z.string(), kind: z.enum(['instructions', 'data']), content: z.string() })
        .strict(),
    ),
    requiredTools: z.array(z.string()),
    installation: SkillInstallation.nullable(),
    priorRevision: z.number().int().min(0),
    existingVersion: z
      .object({ id: Uuid, sameBytes: z.boolean(), revoked: z.boolean() })
      .strict()
      .nullable(),
    diff: SkillDiff.nullable(),
    /** Every employee, and whether it could use this candidate with the tools it has now. */
    assignments: z.array(SkillAssignment),
    canApprove: z.boolean(),
  })
  .strict()
  .meta({ id: 'SkillPreview' });

export const SkillInstallReceipt = z
  .object({
    /** True when the version was pinned for company use; false for a private draft. */
    approved: z.boolean(),
    version: SkillVersion,
    installation: SkillInstallation.nullable(),
  })
  .strict()
  .meta({ id: 'SkillInstallReceipt' });

export const SkillRevocationReceipt = z
  .object({
    version: SkillVersion,
    installation: SkillInstallation,
    /** Queued or running runs given this version: each is refused its next effect. */
    fencedRuns: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'SkillRevocationReceipt' });

export const SkillExclusionReason = z.enum(['excludedForTask', 'missingTools', 'revoked']);
export const SkillActivationItem = z
  .object({
    key: SkillKey,
    name: z.string(),
    versionId: Uuid,
    version: z.string(),
    packageDigest: Digest,
    installationRevision: z.number().int().positive(),
    requiredTools: z.array(z.string()),
    state: z.enum(['active', 'excluded']),
    reason: SkillExclusionReason.nullable(),
    missingTools: z.array(z.string()),
  })
  .strict()
  .meta({ id: 'SkillActivationItem' });

/** What a new run of this employee (for this task) would be given now. */
export const SkillActivation = z
  .object({
    agentId: Uuid,
    companyId: Uuid,
    taskId: Uuid.nullable(),
    effectiveTools: z.array(z.string()),
    items: z.array(SkillActivationItem),
  })
  .strict()
  .meta({ id: 'SkillActivation' });
export const SkillActivationQuery = z.object({ taskId: Uuid.optional() }).strict();

export const SkillTaskExclusions = z
  .object({
    taskId: Uuid,
    companyId: Uuid,
    excluded: z.array(z.object({ key: SkillKey, createdBy: Actor, createdAt: Timestamp }).strict()),
  })
  .strict()
  .meta({ id: 'SkillTaskExclusions' });

/** Exactly what one run was given (or not, and why), as recorded when it was created. */
export const RunSkillReceipt = z
  .object({
    runId: Uuid,
    companyId: Uuid,
    taskId: Uuid,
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
          source: SkillSource,
          publisher: z.object({ kind: SkillPublisherKind, name: z.string() }).strict(),
          state: z.enum(['active', 'excluded']),
          reason: SkillExclusionReason.nullable(),
          missingTools: z.array(z.string()),
          recordedAt: Timestamp,
          /** The version was revoked after this run was given it. */
          revokedSince: z.object({ reason: z.string(), revokedAt: Timestamp }).strict().nullable(),
          /** The skill was excluded from the task after this run was given it. */
          excludedSince: Timestamp.nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'RunSkillReceipt' });

/** Canonical JSON (sorted keys, no whitespace): the bytes the package digest is taken over. */
export function canonicalSkillJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalSkillJson).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalSkillJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}
