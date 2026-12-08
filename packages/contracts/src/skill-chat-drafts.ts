import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  SKILL_FILES_MAX,
  SKILL_TOOLS_MAX,
  SkillKey,
  SkillSemver,
  SkillTool,
  SkillVersion,
} from './skill-versions.js';

/**
 * Cowork 06c (ADR-0223, reused): draft or revise a skill from explicitly selected conversation
 * history. The author picks messages of a session they can read and marks passages to redact;
 * the API resolves the selection from message IDs under the author's own access and seeds a
 * private draft with the selected, redacted text only. The author edits files privately, then
 * submits one digest-pinned package to the existing skill review: it becomes an unapproved
 * company skill version. Approval, activation and assignment remain separate existing actions,
 * and no history is ever sent to a registry.
 */
export const SKILL_CHAT_DRAFT_LIMITS = {
  /** Messages per selection. */
  messages: 20,
  /** Redacted ranges per message. */
  redactions: 20,
} as const;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const trimmed = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((s) => s.trim() === s, 'No leading or trailing whitespace');

/** A redacted passage: a half-open range of UTF-16 code units (JavaScript string indices). */
export const SkillChatRedaction = z
  .object({ start: z.number().int().min(0), end: z.number().int().min(1) })
  .strict()
  .refine((r) => r.start < r.end, { message: 'start must be before end', path: ['end'] })
  .meta({ id: 'SkillChatRedaction' });

const Redactions = z
  .array(SkillChatRedaction)
  .max(SKILL_CHAT_DRAFT_LIMITS.redactions)
  .refine((rs) => rs.every((r, i) => i === 0 || (rs[i - 1]?.end ?? 0) <= r.start), {
    message: 'ranges must be sorted and must not overlap',
  });

export const SkillChatMessageSelection = z
  .object({ messageId: Uuid, redactions: Redactions })
  .strict()
  .meta({ id: 'SkillChatMessageSelection' });

export const SkillChatDraftMode = z.enum(['new', 'revise']);

/** Preview a draft from selected messages. `revise` names an installed skill key. */
export const SkillChatDraftSelection = z
  .object({
    mode: SkillChatDraftMode,
    key: SkillKey,
    messages: z
      .array(SkillChatMessageSelection)
      .min(1)
      .max(SKILL_CHAT_DRAFT_LIMITS.messages)
      .refine((ms) => new Set(ms.map((m) => m.messageId.toLowerCase())).size === ms.length, {
        message: 'each message is selected once',
      }),
  })
  .strict()
  .meta({ id: 'SkillChatDraftSelection' });

/** Start a private draft from exactly the selection previewed. */
export const SkillChatDraftCreate = SkillChatDraftSelection.extend({ selectionDigest: Digest })
  .strict()
  .meta({ id: 'SkillChatDraftCreate' });

const FilePath = z
  .string()
  .min(1)
  .max(600)
  .regex(/^(?:\.\/)*[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){0,4}$/)
  .refine((p) => !p.split('/').some((s) => s === '..'), 'No .. segments');

export const SkillChatDraftFile = z
  .object({ path: z.string(), kind: z.enum(['instructions', 'data']), content: z.string() })
  .strict()
  .meta({ id: 'SkillChatDraftFile' });

/** Edit a draft at the revision the author reviewed; at least one field changes. */
export const SkillChatDraftEdit = z
  .object({
    revision: z.number().int().min(1),
    name: trimmed(1, 120).optional(),
    description: trimmed(1, 1000).optional(),
    version: SkillSemver.optional(),
    requiredTools: z.array(SkillTool).max(SKILL_TOOLS_MAX).optional(),
    files: z
      .array(SkillChatDraftFile.extend({ path: FilePath }).strict())
      .min(1)
      .max(SKILL_FILES_MAX)
      .refine((fs) => fs.filter((f) => f.kind === 'instructions').length === 1, {
        message: 'a package has exactly one instructions file',
      })
      .optional(),
  })
  .strict()
  .refine(
    (e) =>
      e.name !== undefined ||
      e.description !== undefined ||
      e.version !== undefined ||
      e.requiredTools !== undefined ||
      e.files !== undefined,
    { message: 'change at least one field' },
  )
  .meta({ id: 'SkillChatDraftEdit' });

/** Submit the reviewed package (draft revision and candidate digest) for company review. */
export const SkillChatDraftSubmit = z
  .object({ revision: z.number().int().min(1), candidateDigest: Digest })
  .strict()
  .meta({ id: 'SkillChatDraftSubmit' });

const Base = z
  .object({
    versionId: Uuid,
    version: z.string(),
    packageDigest: Digest,
    installationRevision: z.number().int().positive(),
  })
  .strict();

export const SkillChatFileChange = z
  .object({
    path: z.string(),
    change: z.enum(['added', 'changed', 'removed', 'unchanged']),
    kind: z.enum(['instructions', 'data']),
    baseContent: z.string().nullable(),
    content: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SkillChatFileChange' });

const Issue = z.object({ path: z.string(), message: z.string() }).strict();

export const SkillChatDraftPreview = z
  .object({
    sessionId: Uuid,
    companyId: Uuid,
    projectId: Uuid,
    mode: SkillChatDraftMode,
    key: SkillKey,
    name: z.string(),
    description: z.string(),
    version: z.string(),
    requiredTools: z.array(z.string()),
    base: Base.nullable(),
    /** In conversation order: the original text (the author can read it) and what the draft gets. */
    sources: z.array(
      z
        .object({
          messageId: Uuid,
          sequence: z.number().int().positive(),
          authorId: Uuid,
          you: z.boolean(),
          contentDigest: Digest,
          redactions: z.array(SkillChatRedaction),
          text: z.string(),
          excerpt: z.string(),
        })
        .strict(),
    ),
    files: z.array(SkillChatDraftFile),
    changes: z.array(SkillChatFileChange),
    /** Null while the package does not verify; `issues` says why. */
    candidateDigest: Digest.nullable(),
    issues: z.array(Issue),
    selectionDigest: Digest,
  })
  .strict()
  .meta({ id: 'SkillChatDraftPreview' });

export const SkillChatDraftState = z.enum(['open', 'submitted']);

export const SkillChatDraft = z
  .object({
    id: Uuid,
    companyId: Uuid,
    projectId: Uuid,
    sessionId: Uuid,
    mode: SkillChatDraftMode,
    key: SkillKey,
    name: z.string(),
    description: z.string(),
    version: z.string(),
    requiredTools: z.array(z.string()),
    revision: z.number().int().positive(),
    state: SkillChatDraftState,
    base: Base.nullable(),
    /** False when the installed version moved since the draft was made: submit needs a fresh draft. */
    baseCurrent: z.boolean(),
    installation: z
      .object({
        versionId: Uuid,
        state: z.enum(['active', 'revoked']),
        revision: z.number().int().positive(),
      })
      .strict()
      .nullable(),
    /** Provenance in conversation order; the excerpt is null once the author cannot read it. */
    sources: z.array(
      z
        .object({
          position: z.number().int().min(0),
          messageId: Uuid,
          sequence: z.number().int().positive(),
          contentDigest: Digest,
          redactions: z.array(SkillChatRedaction),
          available: z.boolean(),
          excerpt: z.string().nullable(),
        })
        .strict(),
    ),
    files: z.array(SkillChatDraftFile),
    changes: z.array(SkillChatFileChange),
    candidateDigest: Digest.nullable(),
    issues: z.array(Issue),
    submission: z
      .object({
        versionId: Uuid,
        packageDigest: Digest,
        draftRevision: z.number().int().positive(),
        submittedAt: Timestamp,
        version: SkillVersion,
      })
      .strict()
      .nullable(),
    canApprove: z.boolean(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SkillChatDraft' });

export const SkillChatDraftList = z
  .object({
    items: z.array(
      z
        .object({
          id: Uuid,
          sessionId: Uuid,
          projectId: Uuid,
          mode: SkillChatDraftMode,
          key: SkillKey,
          name: z.string(),
          version: z.string(),
          revision: z.number().int().positive(),
          state: SkillChatDraftState,
          sourceCount: z.number().int().min(0),
          updatedAt: Timestamp,
        })
        .strict(),
    ),
    canApprove: z.boolean(),
  })
  .strict()
  .meta({ id: 'SkillChatDraftList' });

export const SkillChatDraftSubmission = z
  .object({
    draft: SkillChatDraft,
    version: SkillVersion,
    /** The installation revision an approval of this version is reviewed against. */
    priorRevision: z.number().int().min(0),
    canApprove: z.boolean(),
  })
  .strict()
  .meta({ id: 'SkillChatDraftSubmission' });
