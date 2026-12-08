import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Cowork 14 (docs/design/cowork/BATCH3.md §14, ADR-0228): project-scoped Cowork sessions.
 *
 * A session is personal to the person who started it, inside one project of their tenant. It has
 * an ordered history (server-allocated sequence), immutable record references per message and the
 * person's recoverable draft. A reference is a pointer resolved again on every read under the
 * reader's own access: a message that references a run never grants authority to start or resume
 * it. Folder attachments are not offered while no private folder path is qualified (09).
 */

export const SESSION_TITLE_MAX = 200;
export const SESSION_BODY_MAX = 20_000;
export const SESSION_REFERENCES_MAX = 10;
/** Pilot retention (DECISIONS §2): bodies are eligible for purge 30 days after last use. */
export const SESSION_RETENTION_DAYS = 30;

export const SessionReferenceKind = z.enum(['objective', 'task', 'run', 'planDraft']);
export type SessionReferenceKind = z.infer<typeof SessionReferenceKind>;

/** A reference as sent: the kind and id of a record of the session's company/project. */
export const SessionReferenceInput = z
  .object({ kind: SessionReferenceKind, id: Uuid })
  .strict()
  .meta({ id: 'SessionReferenceInput' });

const References = z
  .array(SessionReferenceInput)
  .max(SESSION_REFERENCES_MAX)
  .superRefine((refs, ctx) => {
    const seen = new Set<string>();
    refs.forEach((r, i) => {
      const key = `${r.kind}:${r.id.toLowerCase()}`;
      if (seen.has(key))
        ctx.addIssue({ code: 'custom', path: [i], message: 'The same record is referenced twice' });
      seen.add(key);
    });
  });

/**
 * A reference as a reader sees it. `retained`: visible in the session's scope (title and state
 * shown). `inaccessible`: the reader cannot see it there (or it no longer exists): no title is
 * disclosed. `expired` and `unavailable` are reserved for pinned attachments (an expired pin, or
 * one whose deployment path is not qualified); this slice emits only the first two.
 */
export const SessionAttachmentRef = z
  .object({
    kind: SessionReferenceKind,
    id: Uuid,
    status: z.enum(['retained', 'inaccessible', 'expired', 'unavailable']),
    title: z.string().nullable(),
    state: z.string().nullable(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.status !== 'retained' && (r.title !== null || r.state !== null))
      ctx.addIssue({
        code: 'custom',
        path: ['title'],
        message: 'Only a retained reference discloses its title and state',
      });
  })
  .meta({ id: 'SessionAttachmentRef' });
export type SessionAttachmentRef = z.infer<typeof SessionAttachmentRef>;

export const CoworkSession = z
  .object({
    id: Uuid,
    companyId: Uuid,
    project: z.object({ id: Uuid, name: z.string() }).strict(),
    title: z.string().min(1).max(SESSION_TITLE_MAX),
    /** The last allocated message sequence (0 before the first message). */
    revision: z.number().int().min(0),
    createdAt: Timestamp,
    lastUsedAt: Timestamp,
    /** When the session becomes eligible for the retention purge if it is not used again. */
    purgeEligibleAt: Timestamp,
    lastMessage: z
      .object({
        sequence: z.number().int().positive(),
        /** The first 140 characters of the message. */
        snippet: z.string(),
        createdAt: Timestamp,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'CoworkSession' });
export type CoworkSession = z.infer<typeof CoworkSession>;

export const CoworkSessionCreate = z
  .object({
    title: z.string().trim().min(1).max(SESSION_TITLE_MAX),
    /** Chosen by the client; sending it again returns the session it created. */
    clientSessionId: Uuid,
  })
  .strict()
  .meta({ id: 'CoworkSessionCreate' });
export type CoworkSessionCreate = z.infer<typeof CoworkSessionCreate>;

export const CoworkSessionCreated = z
  .object({ session: CoworkSession, replayed: z.boolean() })
  .strict()
  .meta({ id: 'CoworkSessionCreated' });

export const SessionRecentQuery = z
  .object({
    /** From `nextCursor`; bound to the caller, the tenant and this project or company. */
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()
  .meta({ id: 'SessionRecentQuery' });

/** The caller's sessions, most recently used first. */
export const SessionRecent = z
  .object({ items: z.array(CoworkSession), nextCursor: z.string().nullable() })
  .strict()
  .meta({ id: 'SessionRecent' });
export type SessionRecent = z.infer<typeof SessionRecent>;

export const SessionMessage = z
  .object({
    id: Uuid,
    sessionId: Uuid,
    /** Server-allocated, gap-free within the session, in send order. */
    sequence: z.number().int().positive(),
    authorId: Uuid,
    clientMessageId: Uuid,
    body: z.string().min(1).max(SESSION_BODY_MAX),
    contentDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    createdAt: Timestamp,
    references: z.array(SessionAttachmentRef).max(SESSION_REFERENCES_MAX),
  })
  .strict()
  .meta({ id: 'SessionMessage' });
export type SessionMessage = z.infer<typeof SessionMessage>;

export const SessionAppend = z
  .object({
    /** Chosen by the client and kept across retries; an exact replay returns the original. */
    clientMessageId: Uuid,
    /** The session revision the person last saw; a newer one refuses the append (412). */
    expectedRevision: z.number().int().min(0),
    body: z
      .string()
      .max(SESSION_BODY_MAX)
      .refine((s) => s.trim().length > 0, 'Write a message before sending it'),
    references: References.optional(),
  })
  .strict()
  .meta({ id: 'SessionAppend' });
export type SessionAppend = z.infer<typeof SessionAppend>;

export const SessionAppended = z
  .object({ message: SessionMessage, session: CoworkSession, replayed: z.boolean() })
  .strict()
  .meta({ id: 'SessionAppended' });
export type SessionAppended = z.infer<typeof SessionAppended>;

export const SessionMessagesQuery = z
  .object({
    /** From `olderCursor`; bound to the caller and this session. */
    cursor: z.string().min(1).max(512).optional(),
    /** Read the messages after a sequence already seen. */
    after: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()
  .refine((q) => q.cursor === undefined || q.after === undefined, {
    path: ['after'],
    message: 'Use either cursor or after, not both',
  })
  .meta({ id: 'SessionMessagesQuery' });

/** A window of a session's history, in ascending sequence order. */
export const SessionMessagePage = z
  .object({
    sessionId: Uuid,
    revision: z.number().int().min(0),
    items: z.array(SessionMessage),
    /** Reads the messages before this window; null at the start of the history. */
    olderCursor: z.string().nullable(),
    /** True when messages after this window exist. */
    hasNewer: z.boolean(),
  })
  .strict()
  .meta({ id: 'SessionMessagePage' });
export type SessionMessagePage = z.infer<typeof SessionMessagePage>;

export const SessionDraft = z
  .object({
    body: z.string().max(SESSION_BODY_MAX),
    clientMessageId: Uuid,
    /** The session revision the draft was written against. */
    baseRevision: z.number().int().min(0),
    revision: z.number().int().positive(),
    updatedAt: Timestamp,
    references: z.array(SessionAttachmentRef).max(SESSION_REFERENCES_MAX),
  })
  .strict()
  .meta({ id: 'SessionDraft' });
export type SessionDraft = z.infer<typeof SessionDraft>;

export const SessionDraftSave = z
  .object({
    body: z.string().max(SESSION_BODY_MAX),
    clientMessageId: Uuid,
    baseRevision: z.number().int().min(0),
    references: References.optional(),
  })
  .strict()
  .meta({ id: 'SessionDraftSave' });
export type SessionDraftSave = z.infer<typeof SessionDraftSave>;

export const CoworkSessionDetail = z
  .object({
    session: CoworkSession,
    /** The caller's own draft, or null. */
    draft: SessionDraft.nullable(),
    attachments: z
      .object({
        records: z.literal(true),
        /** Folder attachments need a currently qualified private folder path (09). */
        folders: z.object({ available: z.boolean(), reason: z.string() }).strict(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'CoworkSessionDetail' });
export type CoworkSessionDetail = z.infer<typeof CoworkSessionDetail>;

/**
 * After a stale append (412) the person sees the messages sent since their base revision and
 * resends with the same client message ID: the newest revision they have now seen, and only
 * messages they have not seen yet.
 */
export function interveningAfter(baseRevision: number, page: SessionMessagePage) {
  const unseen = page.items.filter((m) => m.sequence > baseRevision);
  return { unseen, nextExpectedRevision: page.revision };
}
