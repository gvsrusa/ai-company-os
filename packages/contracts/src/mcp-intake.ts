import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0224 (Cowork slice 07c): review MCP server definitions before they become connections, and
 * bind OAuth to exactly one connection.
 *
 * Definitions are parsed as data. A preview starts no process and sends no request; it returns a
 * sanitized candidate and a disposition per entry. Commands, arguments, environment values, header
 * values, host paths and token-bearing URLs never appear in any response or diagnostic. OAuth
 * tokens live only in the company's secret store; responses carry opaque `vault:` references.
 */

/** The largest pasted manifest, in bytes. */
export const MCP_INTAKE_MAX_DOCUMENT = 65_536;
/** The most definitions one manifest may hold. */
export const MCP_INTAKE_MAX_ENTRIES = 50;

/** A pasted `mcpServers` (or VS Code `servers`) document, or an opted-in installation's report. */
export const McpIntakePreviewRequest = z
  .discriminatedUnion('source', [
    z
      .object({
        source: z.literal('json'),
        document: z
          .string()
          .trim()
          .min(1)
          .refine((s) => new TextEncoder().encode(s).length <= MCP_INTAKE_MAX_DOCUMENT, {
            message: 'must be at most 65536 bytes',
          }),
      })
      .strict(),
    z.object({ source: z.literal('installation'), poolId: Uuid, installationId: Uuid }).strict(),
  ])
  .meta({ id: 'McpIntakePreviewRequest' });
export type McpIntakePreviewRequest = z.infer<typeof McpIntakePreviewRequest>;

export const McpTransport = z
  .enum(['streamable_http', 'sse', 'stdio', 'websocket', 'unknown'])
  .meta({ id: 'McpTransport' });

/**
 * Why an entry is not imported. `command_entry`: it runs a local command (never imported);
 * `unsupported_transport`: SSE, WebSocket or an unknown transport; `embedded_secret`: inline
 * headers, environment, URL credentials or a query string; `unknown_field`: a field the importer
 * does not read; `invalid_entry`/`invalid_url`/`invalid_name`: malformed; `duplicate_alias`: the
 * alias repeats in the manifest or is already a connection; `policy_denied`: a private or plain
 * http target the reviewer may not allow.
 */
export const McpIntakeSkipReason = z
  .enum([
    'command_entry',
    'unsupported_transport',
    'embedded_secret',
    'unknown_field',
    'invalid_entry',
    'invalid_url',
    'invalid_name',
    'duplicate_alias',
    'policy_denied',
  ])
  .meta({ id: 'McpIntakeSkipReason' });
export type McpIntakeSkipReason = z.infer<typeof McpIntakeSkipReason>;

const CandidateKey = z.string().regex(/^e[0-9]{1,2}$/);
const Alias = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
/** An endpoint origin and path; never credentials, a query string or a fragment. */
const Endpoint = z
  .string()
  .max(1000)
  .regex(/^https?:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/);

export const McpIntakeCandidate = z
  .object({
    key: CandidateKey,
    name: z.string().min(1).max(64),
    alias: Alias.nullable(),
    transport: McpTransport.nullable(),
    endpoint: Endpoint.nullable(),
    requiresPrivateNetwork: z.boolean(),
    disposition: z.enum(['importable', 'skipped']),
    reason: McpIntakeSkipReason.nullable(),
    /** A specific, safe explanation (never echoes a value from the definition). */
    detail: z.string().min(1).max(400),
  })
  .strict()
  .superRefine((c, ctx) => {
    if ((c.disposition === 'skipped') !== (c.reason !== null)) {
      ctx.addIssue({ code: 'custom', message: 'a skipped candidate (only) has a reason' });
    }
    if (c.disposition === 'importable' && (c.alias === null || c.endpoint === null)) {
      ctx.addIssue({
        code: 'custom',
        message: 'an importable candidate has an alias and endpoint',
      });
    }
  })
  .meta({ id: 'McpIntakeCandidate' });
export type McpIntakeCandidate = z.infer<typeof McpIntakeCandidate>;

/** Where the reviewed definitions came from. A detected observation is bound to its report. */
export const McpIntakeSourceObservation = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('json') }).strict(),
    z
      .object({
        kind: z.literal('installation'),
        poolId: Uuid,
        installationId: Uuid,
        reportId: Uuid,
      })
      .strict(),
  ])
  .meta({ id: 'McpIntakeSourceObservation' });

export const McpIntakeDigest = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/)
  .meta({ id: 'McpIntakeDigest' });

export const McpIntakeApplyReceipt = z
  .object({
    reviewId: Uuid,
    digest: McpIntakeDigest,
    appliedAt: Timestamp,
    created: z.array(
      z
        .object({
          key: CandidateKey,
          connectionId: Uuid,
          alias: Alias,
          displayName: z.string().min(1).max(64),
        })
        .strict(),
    ),
    /** Importable candidates the reviewer did not confirm: nothing was created for them. */
    notConfirmed: z.array(CandidateKey),
    skipped: z.array(z.object({ key: CandidateKey, reason: McpIntakeSkipReason }).strict()),
  })
  .strict()
  .meta({ id: 'McpIntakeApplyReceipt' });
export type McpIntakeApplyReceipt = z.infer<typeof McpIntakeApplyReceipt>;

/** The actual handshake and discovery result of a created connection (connection verification). */
export const McpTransportTestOutcome = z
  .object({
    outcome: z.enum(['not_run', 'succeeded', 'failed']),
    transport: z.literal('streamable_http'),
    checkedAt: Timestamp.nullable(),
    /** Server name and version from the handshake. */
    server: z.string().max(300).nullable(),
    /** Tool names discovered by the handshake. */
    tools: z.array(z.string().max(64)),
    error: z.string().max(500).nullable(),
  })
  .strict()
  .meta({ id: 'McpTransportTestOutcome' });
export type McpTransportTestOutcome = z.infer<typeof McpTransportTestOutcome>;

export const McpIntakeConnection = z
  .object({
    key: CandidateKey,
    connectionId: Uuid,
    alias: Alias.nullable(),
    status: z.enum(['pending', 'active', 'failed', 'revoked']),
    authorized: z.boolean(),
    transportTest: McpTransportTestOutcome,
  })
  .strict()
  .meta({ id: 'McpIntakeConnection' });
export type McpIntakeConnection = z.infer<typeof McpIntakeConnection>;

/** A reviewed manifest: sanitized candidates and the digest that apply must confirm. */
export const McpIntakeReview = z
  .object({
    id: Uuid,
    companyId: Uuid,
    source: McpIntakeSourceObservation,
    digest: McpIntakeDigest,
    counts: z.object({ importable: z.number().int().min(0), skipped: z.number().int().min(0) }),
    candidates: z.array(McpIntakeCandidate).min(1).max(MCP_INTAKE_MAX_ENTRIES),
    createdAt: Timestamp,
    expiresAt: Timestamp,
    receipt: McpIntakeApplyReceipt.nullable(),
    /** Present on reads: the connections this review created, with their current state. */
    connections: z.array(McpIntakeConnection).optional(),
  })
  .strict()
  .meta({ id: 'McpIntakeReview' });
export type McpIntakeReview = z.infer<typeof McpIntakeReview>;

export const McpIntakeApply = z
  .object({
    digest: McpIntakeDigest,
    keys: z.array(CandidateKey).min(1).max(MCP_INTAKE_MAX_ENTRIES),
  })
  .strict()
  .refine((a) => new Set(a.keys).size === a.keys.length, {
    message: 'duplicate key',
    path: ['keys'],
  })
  .meta({ id: 'McpIntakeApply' });
export type McpIntakeApply = z.infer<typeof McpIntakeApply>;

// ------------------------------------------------------------------ OAuth

export const McpOAuthStart = z
  .object({
    clientId: z.string().regex(/^[A-Za-z0-9._:~-]{1,200}$/),
    /** This company's intake callback on an allowed web origin (MCP_OAUTH_REDIRECT_ORIGINS). */
    redirectUri: z.url().max(1000),
    /** Return to this review's candidate after authorization. */
    reviewId: Uuid.nullable().optional(),
    scope: z
      .string()
      .max(500)
      .regex(/^[\x21\x23-\x5B\x5D-\x7E]+( [\x21\x23-\x5B\x5D-\x7E]+)*$/)
      .nullable()
      .optional(),
  })
  .strict()
  .meta({ id: 'McpOAuthStart' });
export type McpOAuthStart = z.infer<typeof McpOAuthStart>;

/** The single-use, expiring authorization attempt. The state is only in `authorizationUrl`. */
export const McpOAuthState = z
  .object({
    attemptId: Uuid,
    connectionId: Uuid,
    issuer: z.url(),
    authorizationUrl: z.url(),
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'McpOAuthState' });
export type McpOAuthState = z.infer<typeof McpOAuthState>;

const OAuthToken = z.string().regex(/^[\x21-\x7E]+$/);
export const McpOAuthCallback = z
  .object({
    state: OAuthToken.min(16).max(200),
    code: OAuthToken.max(2000).optional(),
    error: OAuthToken.max(100).optional(),
    iss: OAuthToken.max(500).optional(),
  })
  .strict()
  .refine((c) => (c.code === undefined) !== (c.error === undefined), {
    message: 'exactly one of code or error is required',
    path: ['code'],
  })
  .meta({ id: 'McpOAuthCallback' });
export type McpOAuthCallback = z.infer<typeof McpOAuthCallback>;

/** An opaque credential reference; never token material. */
export const McpCredentialRef = z
  .string()
  .regex(/^vault:MCP_OAUTH_[0-9A-F]{32}$/)
  .meta({ id: 'McpCredentialRef' });

export const McpOAuthGranted = z
  .object({
    connectionId: Uuid,
    attemptId: Uuid,
    reviewId: Uuid.nullable(),
    issuer: z.string(),
    credentialRef: McpCredentialRef,
    scope: z.string().max(500).nullable(),
    hasRefreshToken: z.boolean(),
    grantedAt: Timestamp,
    accessExpiresAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'McpOAuthGranted' });
export type McpOAuthGranted = z.infer<typeof McpOAuthGranted>;

export const McpRevocationReceipt = z
  .object({
    id: Uuid,
    connectionId: Uuid,
    requestedAt: Timestamp,
    /** Local fencing and credential revocation happen in the revoking transaction. */
    localDisposition: z.literal('invalidated'),
    providerDisposition: z.enum(['pending', 'revoked', 'failed', 'not_supported']),
    attempts: z.number().int().min(0),
    lastAttemptAt: Timestamp.nullable(),
    lastError: z.string().max(500).nullable(),
    completedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'McpRevocationReceipt' });
export type McpRevocationReceipt = z.infer<typeof McpRevocationReceipt>;

export const McpRevocationResult = McpRevocationReceipt.extend({
  connectionStatus: z.enum(['pending', 'active', 'failed', 'revoked']),
})
  .strict()
  .meta({ id: 'McpRevocationResult' });
export type McpRevocationResult = z.infer<typeof McpRevocationResult>;

export const McpConnectionOAuth = z
  .object({
    connectionId: Uuid,
    status: z.enum(['not_authorized', 'authorized', 'revoked']),
    grant: z
      .object({
        issuer: z.string(),
        clientId: z.string(),
        credentialRef: McpCredentialRef,
        scope: z.string().nullable(),
        hasRefreshToken: z.boolean(),
        grantedAt: Timestamp,
        accessExpiresAt: Timestamp.nullable(),
      })
      .strict()
      .nullable(),
    /** The caller's own latest attempt. */
    lastAttempt: z
      .object({
        id: Uuid,
        issuer: z.string(),
        reviewId: Uuid.nullable(),
        outcome: z.enum(['pending', 'granted', 'denied', 'exchange_failed']),
        consumed: z.boolean(),
        createdAt: Timestamp,
        expiresAt: Timestamp,
      })
      .strict()
      .nullable(),
    lastRevocation: McpRevocationReceipt.nullable(),
  })
  .strict()
  .meta({ id: 'McpConnectionOAuth' });
export type McpConnectionOAuth = z.infer<typeof McpConnectionOAuth>;

// ------------------------------------------------------------------ detected configuration

/** Fixed configuration sources a worker may read (never a caller-supplied path). */
export const MCP_CONFIG_SOURCES = [
  'claude_code_user',
  'claude_code_project',
  'cursor_user',
  'vscode_user',
] as const;

/** One sanitized definition an installation observed. Contents are reduced to booleans. */
export const McpConfigObservation = z
  .object({
    source: z.enum(MCP_CONFIG_SOURCES),
    name: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
    transport: McpTransport,
    endpoint: Endpoint.max(760).nullable(),
    hasCommand: z.boolean(),
    hasEnv: z.boolean(),
    hasHeaders: z.boolean(),
  })
  .strict()
  .meta({ id: 'McpConfigObservation' });

/** `POST /v1/worker-pools/installations/{id}/mcp-config`, with the installation's own credential. */
export const McpConfigReport = z
  .object({
    reportId: Uuid,
    sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    observedAt: Timestamp,
    expiresInSeconds: z.number().int().min(60).max(3600),
    entries: z.array(McpConfigObservation).max(MCP_INTAKE_MAX_ENTRIES),
  })
  .strict()
  .meta({ id: 'McpConfigReport' });
export type McpConfigReport = z.infer<typeof McpConfigReport>;

export const McpConfigReceipt = z
  .object({
    reportId: Uuid,
    sequence: z.number().int(),
    outcome: z.enum(['recorded', 'duplicate']),
    receivedAt: Timestamp,
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'McpConfigReceipt' });

export const McpConfigIntakeOptIn = z
  .object({ enabled: z.boolean() })
  .strict()
  .meta({ id: 'McpConfigIntakeOptIn' });

export const McpConfigIntakeOptInResult = z
  .object({ poolId: Uuid, installationId: Uuid, enabled: z.boolean() })
  .strict()
  .meta({ id: 'McpConfigIntakeOptInResult' });

/** Whether a preview may read an installation's detected configuration now. */
export const McpIntakeSourceState = z
  .enum(['fresh', 'stale', 'never_reported', 'not_opted_in', 'revoked'])
  .meta({ id: 'McpIntakeSourceState' });

export const McpIntakeSources = z
  .object({
    items: z.array(
      z
        .object({
          poolId: Uuid,
          poolName: z.string(),
          installationId: Uuid,
          state: McpIntakeSourceState,
          optedIn: z.boolean(),
          entryCount: z.number().int().min(0).nullable(),
          receivedAt: Timestamp.nullable(),
          expiresAt: Timestamp.nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'McpIntakeSources' });
export type McpIntakeSources = z.infer<typeof McpIntakeSources>;

/** Safe, human copy for each skip reason (headline only; rows carry the specific detail). */
export const MCP_SKIP_REASON_LABELS: Record<McpIntakeSkipReason, string> = {
  command_entry: 'Runs a local command',
  unsupported_transport: 'Unsupported transport',
  embedded_secret: 'Carries a credential inline',
  unknown_field: 'Unknown field',
  invalid_entry: 'Not a definition',
  invalid_url: 'Missing or invalid URL',
  invalid_name: 'Unusable name',
  duplicate_alias: 'Alias already used',
  policy_denied: 'Private target not allowed',
};
