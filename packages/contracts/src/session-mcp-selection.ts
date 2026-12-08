import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { SessionTurnIdentity } from './session-turns.js';

/**
 * Cowork 07d (docs/design/cowork/BATCH5.md §07d, ADR-0224 addendum): narrow MCP tools for one
 * session and remove its runtime configuration.
 *
 * The employee's MCP grant (07b) and the company execution policy stay the authority. A session
 * narrows them for one employee without changing the grant or any other session of the same
 * employee. Effective = active connection ∧ discovered ∧ policy ∧ employee grant ∧ session
 * subset, and nothing once the session's MCP configuration has ended. The execution worker
 * checks that intersection again (plus the run's own authority) immediately before every MCP
 * invocation, so a deselected or revoked tool is denied at its next call even when a backend
 * still lists it.
 *
 * Legacy sessions have no stored selection: `inherited` (revision 0) permits everything the
 * employee is effectively granted. An `explicit` empty selection permits zero MCP tools.
 * A backend whose acknowledgement of the current generation is stale or missing grants nothing.
 */

export const SESSION_MCP_MAX_TOOLS = 30;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** `mcp:<server alias>:<tool name>`, the identity the employee grant and policy use. */
export const SessionMcpToolId = z
  .string()
  .regex(/^mcp:[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_.-]{1,64}$/)
  .meta({ id: 'SessionMcpToolId' });

export const SessionMcpMode = z.enum(['inherited', 'explicit']);
export type SessionMcpMode = z.infer<typeof SessionMcpMode>;

/** Why a tool is not effective in this session, first failing condition first. */
export const SESSION_MCP_EXCLUSIONS = [
  'session_ended',
  'not_discovered',
  'connection_inactive',
  'policy_denies',
  'not_granted',
  'deselected',
] as const;
export const SessionMcpExclusion = z.enum(SESSION_MCP_EXCLUSIONS);
export type SessionMcpExclusion = z.infer<typeof SessionMcpExclusion>;

export const SessionMcpTool = z
  .object({
    toolId: SessionMcpToolId,
    name: z.string(),
    /** Null when the server no longer offers a tool the employee is still granted. */
    description: z.string().nullable(),
    risk: z.enum(['read', 'high']),
    granted: z.boolean(),
    selected: z.boolean(),
    effective: z.boolean(),
    exclusion: SessionMcpExclusion.nullable(),
  })
  .strict()
  .meta({ id: 'SessionMcpTool' });
export type SessionMcpTool = z.infer<typeof SessionMcpTool>;

export const SessionMcpTransport = z.enum(['streamable_http', 'stdio']);

export const SessionMcpServer = z
  .object({
    connectionId: Uuid,
    alias: z.string(),
    displayName: z.string(),
    status: z.string(),
    transport: SessionMcpTransport,
    tools: z.array(SessionMcpTool),
  })
  .strict()
  .meta({ id: 'SessionMcpServer' });
export type SessionMcpServer = z.infer<typeof SessionMcpServer>;

export const SessionMcpBackendName = z.enum(['hosted', 'codex_exec']);
export const SessionMcpBackendState = z.enum(['applied', 'pending', 'skipped', 'incompatible']);
export type SessionMcpBackendState = z.infer<typeof SessionMcpBackendState>;
/** `not_required`: nothing remote to remove (configured by reference, or never configured). */
export const SessionMcpCleanupState = z.enum(['not_required', 'pending', 'removed', 'failed']);

export const SessionMcpBackend = z
  .object({
    backend: SessionMcpBackendName,
    transport: SessionMcpTransport,
    state: SessionMcpBackendState,
    /** e.g. `inherited`, `transport_unsupported`, `external_sync_disabled`, `nothing_selected`. */
    reason: z.string().nullable(),
    /** 0 while inherited (no stored selection). */
    generation: z.number().int().min(0),
    configDigest: Digest.nullable(),
    acknowledgedAt: Timestamp.nullable(),
    fencedAt: Timestamp.nullable(),
    cleanup: SessionMcpCleanupState,
  })
  .strict()
  .meta({ id: 'SessionMcpBackend' });
export type SessionMcpBackend = z.infer<typeof SessionMcpBackend>;

export const SessionMcpBasis = z
  .object({
    agentVersion: z.number().int().min(0),
    policyVersion: z.number().int().min(0),
    discoveryDigest: Digest,
  })
  .strict()
  .meta({ id: 'SessionMcpBasis' });
export type SessionMcpBasis = z.infer<typeof SessionMcpBasis>;

/** A queued or running turn of this employee in this session (14c's frozen identity). */
export const SessionMcpLiveTurn = SessionTurnIdentity.extend({
  state: z.enum(['queued', 'running']),
  /** The selection changed (or ended) after this turn was reviewed: its next MCP call follows
   * the current selection, not the tools it was reviewed with. */
  changedSinceReview: z.boolean(),
})
  .strict()
  .meta({ id: 'SessionMcpLiveTurn' });
export type SessionMcpLiveTurn = z.infer<typeof SessionMcpLiveTurn>;

export const SessionMcpSelectionView = z
  .object({
    sessionId: Uuid,
    companyId: Uuid,
    agent: z
      .object({
        id: Uuid,
        name: z.string(),
        status: z.string(),
        version: z.number().int().min(0),
      })
      .strict(),
    role: z.enum(['owner', 'manager', 'participant']).nullable(),
    canEdit: z.boolean(),
    editRefusal: z.string().nullable(),
    selection: z
      .object({
        mode: SessionMcpMode,
        /** The explicit subset; empty while inherited. */
        tools: z.array(SessionMcpToolId),
        revision: z.number().int().min(0),
        generation: z.number().int().min(0),
        updatedAt: Timestamp.nullable(),
        updatedBy: Uuid.nullable(),
      })
      .strict(),
    basis: SessionMcpBasis,
    servers: z.array(SessionMcpServer),
    effectiveTools: z.array(SessionMcpToolId),
    /** SHA-256 of the sorted effective tool ids (the 14c tool revision rule). */
    effectiveRevision: Digest,
    backends: z.array(SessionMcpBackend),
    liveTurns: z.array(SessionMcpLiveTurn),
    ended: z.object({ endedAt: Timestamp, endedBy: Uuid }).strict().nullable(),
    maxTools: z.literal(SESSION_MCP_MAX_TOOLS),
    observedAt: Timestamp,
    /** The selection revision (also the ETag); send it as `If-Match` (`"0"` while inherited). */
    version: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'SessionMcpSelectionView' });
export type SessionMcpSelectionView = z.infer<typeof SessionMcpSelectionView>;

export const SessionMcpSelectionUpdate = z
  .object({
    mode: SessionMcpMode,
    tools: z.array(SessionMcpToolId).max(SESSION_MCP_MAX_TOOLS),
    basis: SessionMcpBasis,
  })
  .strict()
  .refine((u) => new Set(u.tools).size === u.tools.length, {
    path: ['tools'],
    message: 'tools must be distinct',
  })
  .refine((u) => u.mode === 'explicit' || u.tools.length === 0, {
    path: ['tools'],
    message: 'An inherited selection names no tools; choose explicit to narrow',
  })
  .meta({ id: 'SessionMcpSelectionUpdate' });
export type SessionMcpSelectionUpdate = z.infer<typeof SessionMcpSelectionUpdate>;

/** The end request carries nothing; who and when are the caller and the server clock. */
export const SessionMcpCleanupRequest = z
  .object({})
  .strict()
  .meta({ id: 'SessionMcpCleanupRequest' });

export const SessionMcpCleanupItem = z
  .object({
    receiptId: Uuid,
    agentId: Uuid,
    generation: z.number().int().positive(),
    backend: SessionMcpBackendName,
    transport: SessionMcpTransport,
    configDigest: Digest,
    toolCount: z.number().int().min(0),
    acknowledgedAt: Timestamp.nullable(),
    /** When this configuration stopped authorizing anything (a later generation or the end). */
    fencedAt: Timestamp.nullable(),
    /** Immediate: no new effect through this configuration once fenced. */
    newEffects: z.enum(['allowed', 'denied']),
    /** Observed removal of remote configuration; `none` when nothing remote was written. */
    remoteConfiguration: z.enum(['none', 'pending', 'removed', 'failed']),
    cleanedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'SessionMcpCleanupItem' });
export type SessionMcpCleanupItem = z.infer<typeof SessionMcpCleanupItem>;

export const SessionMcpCleanupReceipt = z
  .object({
    sessionId: Uuid,
    state: z.enum(['open', 'ended']),
    endedAt: Timestamp.nullable(),
    endedBy: Uuid.nullable(),
    items: z.array(SessionMcpCleanupItem),
  })
  .strict()
  .meta({ id: 'SessionMcpCleanupReceipt' });
export type SessionMcpCleanupReceipt = z.infer<typeof SessionMcpCleanupReceipt>;

/** Effective tools as the server resolves them, for a selection being edited (no request). */
export function previewEffective(
  view: SessionMcpSelectionView,
  mode: SessionMcpMode,
  tools: readonly string[],
): string[] {
  const chosen = new Set(tools);
  return view.servers
    .flatMap((s) => s.tools)
    .filter((t) => t.exclusion === null || t.exclusion === 'deselected')
    .filter((t) => mode === 'inherited' || chosen.has(t.toolId))
    .map((t) => t.toolId)
    .sort();
}

/** One sentence for an exclusion. */
export function exclusionText(e: SessionMcpExclusion): string {
  switch (e) {
    case 'session_ended':
      return 'The MCP configuration of this session has ended.';
    case 'not_discovered':
      return 'The server no longer offers this tool.';
    case 'connection_inactive':
      return 'The connection is not active (revoked, failed or not yet verified).';
    case 'policy_denies':
      return 'The company execution policy does not permit it.';
    case 'not_granted':
      return 'The employee is not granted this tool.';
    case 'deselected':
      return 'Not selected for this session.';
  }
}
