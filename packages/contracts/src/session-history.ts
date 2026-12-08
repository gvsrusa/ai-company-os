import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { CoworkSession, SESSION_TITLE_MAX, SessionMessage } from './cowork-sessions.js';

/**
 * Cowork 14b (docs/design/cowork/BATCH4.md §14b, ADR-0228 addendum): search message bodies and
 * organize visible conversation history.
 *
 * Sessions stay private by default: a session is visible to its owner and to people explicitly
 * added as participants, never through company or project membership, a group or a search. A
 * participant reads and appends; a manager (or the owner) also renames, archives, restores,
 * deletes and changes participants. Pins, read positions and groups are one person's own state.
 * The message `sequence` and append `expectedRevision` of slice 14 are unchanged; shared changes
 * have their own precondition, `metadataRevision`.
 */

export const SEARCH_QUERY_MAX = 200;
export const SEARCH_TERMS_MAX = 5;
export const SEARCH_TOTAL_CAP = 1000;
export const SEARCH_SNIPPET_MAX = 160;
export const PINS_MAX = 20;
export const GROUP_NAME_MAX = 80;
export const GROUP_MEMBERS_MAX = 100;
export const REVIEWED_SESSIONS_MAX = 100;

export const SessionRole = z.enum(['owner', 'manager', 'participant']);
export type SessionRole = z.infer<typeof SessionRole>;

/** The literal words of a search: 2–200 characters, at most five distinct words. */
export function searchTerms(q: string): string[] {
  const out: string[] = [];
  for (const t of q.trim().split(/\s+/u))
    if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  return out;
}

export const SessionSearchQuery = z
  .object({
    /** Literal words; every one must occur in a message (case-insensitive). */
    q: z
      .string()
      .trim()
      .min(2)
      .max(SEARCH_QUERY_MAX)
      .refine((q) => searchTerms(q).length <= SEARCH_TERMS_MAX, {
        message: `Use at most ${SEARCH_TERMS_MAX} words`,
      }),
    /** Search one session only. */
    sessionId: Uuid.optional(),
    projectId: Uuid.optional(),
    includeArchived: z.enum(['true', 'false']).optional(),
    /** From `nextCursor`; bound to the caller, the company and this exact query. */
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()
  .meta({ id: 'SessionSearchQuery' });

/** The exact address of one message: enough to open the session focused on it. */
export const SessionMessageAddress = z
  .object({ sessionId: Uuid, messageId: Uuid, sequence: z.number().int().positive() })
  .strict()
  .meta({ id: 'SessionMessageAddress' });
export type SessionMessageAddress = z.infer<typeof SessionMessageAddress>;

export const SessionSearchHit = z
  .object({
    sessionId: Uuid,
    sessionTitle: z.string().min(1).max(SESSION_TITLE_MAX),
    project: z.object({ id: Uuid, name: z.string() }).strict(),
    archived: z.boolean(),
    messageId: Uuid,
    sequence: z.number().int().positive(),
    authorId: Uuid,
    createdAt: Timestamp,
    /** Up to 160 characters of the message around the first word's first occurrence. */
    snippet: z
      .object({
        text: z.string().max(SEARCH_SNIPPET_MAX),
        truncatedStart: z.boolean(),
        truncatedEnd: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'SessionSearchHit' });
export type SessionSearchHit = z.infer<typeof SessionSearchHit>;

/** Newest hit first, in the fixed window the first page opened. */
export const SessionSearchPage = z
  .object({
    items: z.array(SessionSearchHit),
    /** Hits in the window under the caller's current access, capped at 1000. */
    total: z.number().int().min(0).max(SEARCH_TOTAL_CAP),
    totalCapped: z.boolean(),
    nextCursor: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SessionSearchPage' });
export type SessionSearchPage = z.infer<typeof SessionSearchPage>;

export const SessionWindowQuery = z
  .object({
    messageId: Uuid,
    radius: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict()
  .meta({ id: 'SessionWindowQuery' });

/** The messages around one message. `olderCursor` continues with `GET …/messages?cursor=`. */
export const SessionMessageWindow = z
  .object({
    sessionId: Uuid,
    revision: z.number().int().min(0),
    focus: z.object({ messageId: Uuid, sequence: z.number().int().positive() }).strict(),
    items: z.array(SessionMessage),
    olderCursor: z.string().nullable(),
    hasNewer: z.boolean(),
  })
  .strict()
  .meta({ id: 'SessionMessageWindow' });
export type SessionMessageWindow = z.infer<typeof SessionMessageWindow>;

export const SessionHistoryQuery = z
  .object({
    view: z.enum(['active', 'archived']).optional(),
    projectId: Uuid.optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()
  .meta({ id: 'SessionHistoryQuery' });

export const SessionHistoryItem = z
  .object({
    session: CoworkSession,
    shared: z
      .object({
        role: SessionRole,
        metadataRevision: z.number().int().min(0),
        archivedAt: Timestamp.nullable(),
        /** People added besides the owner. */
        participantCount: z.number().int().min(0),
      })
      .strict(),
    /** The caller's own state; nobody else's. */
    personal: z
      .object({
        pinRank: z
          .number()
          .int()
          .min(0)
          .max(PINS_MAX - 1)
          .nullable(),
        readSequence: z.number().int().min(0),
        unread: z.number().int().min(0),
      })
      .strict(),
    /** The caller's groups this session is in. */
    groupIds: z.array(Uuid),
  })
  .strict()
  .meta({ id: 'SessionHistoryItem' });
export type SessionHistoryItem = z.infer<typeof SessionHistoryItem>;

export const SessionGroup = z
  .object({
    id: Uuid,
    companyId: Uuid,
    name: z.string().min(1).max(GROUP_NAME_MAX),
    revision: z.number().int().positive(),
    /** Members the caller can still see, in order. */
    sessionIds: z.array(Uuid).max(GROUP_MEMBERS_MAX),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SessionGroup' });
export type SessionGroup = z.infer<typeof SessionGroup>;

export const SessionHistory = z
  .object({
    /** The caller's pinned open sessions, in order (first active page only). */
    pinned: z.array(SessionHistoryItem).max(PINS_MAX),
    /** Most recently used first; pinned ones are not repeated in the active view. */
    items: z.array(SessionHistoryItem),
    groups: z.array(SessionGroup),
    nextCursor: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SessionHistory' });
export type SessionHistory = z.infer<typeof SessionHistory>;

const DistinctIds = (max: number) =>
  z
    .array(Uuid)
    .max(max)
    .refine((ids) => new Set(ids.map((i) => i.toLowerCase())).size === ids.length, {
      message: 'The same session is listed twice',
    });

export const SessionPinsUpdate = z
  .object({
    /** The pinned order the person saw; another one refuses the change (412). */
    expected: DistinctIds(PINS_MAX),
    pinned: DistinctIds(PINS_MAX),
  })
  .strict()
  .meta({ id: 'SessionPinsUpdate' });
export type SessionPinsUpdate = z.infer<typeof SessionPinsUpdate>;

export const SessionPins = z
  .object({ pinned: z.array(Uuid).max(PINS_MAX) })
  .strict()
  .meta({ id: 'SessionPins' });

export const SessionReadPositionUpdate = z
  .object({ readSequence: z.number().int().min(0) })
  .strict()
  .meta({ id: 'SessionReadPositionUpdate' });

export const SessionReadPosition = z
  .object({
    sessionId: Uuid,
    readSequence: z.number().int().min(0),
    revision: z.number().int().min(0),
    unread: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'SessionReadPosition' });

export const SessionGroupCreate = z
  .object({
    name: z.string().trim().min(1).max(GROUP_NAME_MAX),
    clientGroupId: Uuid,
    sessionIds: DistinctIds(GROUP_MEMBERS_MAX).optional(),
  })
  .strict()
  .meta({ id: 'SessionGroupCreate' });

export const SessionGroupCreated = z
  .object({ group: SessionGroup, replayed: z.boolean() })
  .strict()
  .meta({ id: 'SessionGroupCreated' });

export const SessionGroupUpdate = z
  .object({
    name: z.string().trim().min(1).max(GROUP_NAME_MAX).optional(),
    sessionIds: DistinctIds(GROUP_MEMBERS_MAX).optional(),
  })
  .strict()
  .refine((u) => u.name !== undefined || u.sessionIds !== undefined, {
    message: 'Change the name, the sessions or both',
  })
  .meta({ id: 'SessionGroupUpdate' });

export const SessionParticipant = z
  .object({ userId: Uuid, canManage: z.boolean(), addedAt: Timestamp })
  .strict()
  .meta({ id: 'SessionParticipant' });

export const SessionSharing = z
  .object({
    sessionId: Uuid,
    title: z.string().min(1).max(SESSION_TITLE_MAX),
    /** The precondition (If-Match) of every shared change. */
    metadataRevision: z.number().int().min(0),
    archivedAt: Timestamp.nullable(),
    ownerId: Uuid,
    myRole: SessionRole,
    participants: z.array(SessionParticipant),
  })
  .strict()
  .meta({ id: 'SessionSharing' });
export type SessionSharing = z.infer<typeof SessionSharing>;

export const SessionRename = z
  .object({ title: z.string().trim().min(1).max(SESSION_TITLE_MAX) })
  .strict()
  .meta({ id: 'SessionRename' });

export const SessionParticipantPut = z
  .object({ canManage: z.boolean() })
  .strict()
  .meta({ id: 'SessionParticipantPut' });

export const SessionLifecycleAction = z.enum(['archive', 'restore', 'delete']);
export type SessionLifecycleAction = z.infer<typeof SessionLifecycleAction>;

export const SessionLifecyclePreviewRequest = z
  .object({
    action: SessionLifecycleAction,
    groupId: Uuid.optional(),
    sessionIds: DistinctIds(REVIEWED_SESSIONS_MAX).min(1).optional(),
  })
  .strict()
  .refine((r) => (r.groupId === undefined) !== (r.sessionIds === undefined), {
    message: 'Name either a group or the sessions',
  })
  .meta({ id: 'SessionLifecyclePreviewRequest' });

export const SessionLifecyclePreview = z
  .object({
    action: SessionLifecycleAction,
    group: z
      .object({ id: Uuid, name: z.string(), revision: z.number().int().positive() })
      .strict()
      .nullable(),
    /** Exactly the sessions the action would change, with the caller's authority over each. */
    sessions: z.array(
      z
        .object({
          id: Uuid,
          title: z.string(),
          project: z.object({ id: Uuid, name: z.string() }).strict(),
          metadataRevision: z.number().int().min(0),
          archived: z.boolean(),
          role: SessionRole,
          eligible: z.boolean(),
          reason: z.string().nullable(),
        })
        .strict(),
    ),
    eligibleCount: z.number().int().min(0),
    /** True when the caller may apply it to every listed session now. */
    canApply: z.boolean(),
    consequence: z.string(),
  })
  .strict()
  .meta({ id: 'SessionLifecyclePreview' });
export type SessionLifecyclePreview = z.infer<typeof SessionLifecyclePreview>;

const ReviewedSession = z.object({ id: Uuid, metadataRevision: z.number().int().min(0) }).strict();

export const SessionLifecycleRequest = z
  .object({
    action: SessionLifecycleAction,
    /** Chosen by the client; the same request again returns the original result. */
    clientRequestId: Uuid,
    groupId: Uuid.optional(),
    groupRevision: z.number().int().min(0).optional(),
    sessions: z
      .array(ReviewedSession)
      .min(1)
      .max(REVIEWED_SESSIONS_MAX)
      .refine((s) => new Set(s.map((x) => x.id.toLowerCase())).size === s.length, {
        message: 'The same session is listed twice',
      }),
  })
  .strict()
  .refine((r) => (r.groupId === undefined) === (r.groupRevision === undefined), {
    path: ['groupRevision'],
    message: 'A group is confirmed with its revision',
  })
  .meta({ id: 'SessionLifecycleRequest' });
export type SessionLifecycleRequest = z.infer<typeof SessionLifecycleRequest>;

export const SessionLifecycleResult = z
  .object({
    action: SessionLifecycleAction,
    group: z
      .object({ id: Uuid, revision: z.number().int().min(0) })
      .strict()
      .nullable(),
    sessions: z.array(ReviewedSession),
    appliedAt: Timestamp,
    replayed: z.boolean(),
  })
  .strict()
  .meta({ id: 'SessionLifecycleResult' });
export type SessionLifecycleResult = z.infer<typeof SessionLifecycleResult>;

/** The confirmation body for exactly what a preview showed. */
export function confirmReviewed(
  preview: SessionLifecyclePreview,
  clientRequestId: string,
): SessionLifecycleRequest {
  return {
    action: preview.action,
    clientRequestId,
    ...(preview.group ? { groupId: preview.group.id, groupRevision: preview.group.revision } : {}),
    sessions: preview.sessions.map((s) => ({ id: s.id, metadataRevision: s.metadataRevision })),
  };
}
