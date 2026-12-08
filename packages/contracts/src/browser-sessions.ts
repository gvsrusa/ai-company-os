import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';

/**
 * Cowork slice 13b (ADR-0227 addendum): open one recorded search citation in a controlled,
 * isolated browser session. A session belongs to the person who opened it and to one citation
 * (run, tool sequence, citation number) of a recorded `web_search` receipt. No browser runtime
 * is qualified: a deployment refuses to open sessions unless it enables isolated browsing, and
 * the read model says so. Navigation evidence is kept apart from the receipt's `search_snippet`.
 */

export const BROWSER_SESSION_STATES = [
  /** Waiting for an isolated worker to take the lease. */
  'requested',
  'active',
  /** Stop requested; the worker has not confirmed the process ended. */
  'stopping',
  'stopped',
  /** Clear requested; the worker has not reported the profile's disposal. */
  'clearing',
  'cleared',
  /** The worker's lease expired (or no worker claimed the request in time). */
  'worker_lost',
  /** The worker reported that isolation could not be established or held. */
  'isolation_failed',
  /** The citation's destination is not a public address this path may open. */
  'destination_denied',
  /** Disposal was attempted but not verified; the profile is quarantined. */
  'cleanup_unconfirmed',
] as const;
export const BrowserSessionState = z.enum(BROWSER_SESSION_STATES);

/** The person opens a session for one citation of one recorded search of the run. */
export const BrowserSessionCreate = z
  .object({
    toolSeq: z.number().int().min(1).max(2_147_483_647),
    citationRef: z.number().int().min(1).max(999),
  })
  .strict()
  .meta({ id: 'BrowserSessionCreate' });

/** Navigate within the approved origins (If-Match: the session version). */
export const BrowserSessionNavigate = z
  .object({ url: z.string().trim().min(1).max(2000) })
  .strict()
  .meta({ id: 'BrowserSessionNavigate' });

/** Give the run's own employee control for a bounded time, or take it back. */
export const BrowserSessionControl = z
  .discriminatedUnion('holder', [
    z
      .object({
        holder: z.literal('agent'),
        durationSeconds: z.number().int().min(60).max(1800).optional(),
      })
      .strict(),
    z.object({ holder: z.literal('person') }).strict(),
  ])
  .meta({ id: 'BrowserSessionControl' });

export const BrowserSessionStop = z.object({}).strict().meta({ id: 'BrowserSessionStop' });

/** Clearing destroys the isolated profile (logins, local storage); the person confirms it. */
export const BrowserSessionClear = z
  .object({ confirm: z.literal('clear') })
  .strict()
  .meta({ id: 'BrowserSessionClear' });

/** The facts of the search receipt the session was opened from. */
export const BrowserSessionSource = z
  .object({
    toolSeq: z.number().int().min(1),
    eventSeq: z.number().int().min(1),
    citationRef: z.number().int().min(1),
    rank: z.number().int().min(1).nullable(),
    title: z.string().max(300),
    /** Origin and path of the citation; its query string is never stored here. */
    origin: z.string(),
    path: z.string(),
    query: z.string().nullable(),
    retrievedAt: Timestamp.nullable(),
    responseSha256: z.string().nullable(),
    brokerReceiptId: Uuid.nullable(),
    connector: z.string().nullable(),
  })
  .strict();

export const BrowserControl = z
  .object({
    holder: z.enum(['person', 'agent']),
    revision: z.number().int().min(1),
    agentId: Uuid.nullable(),
    expiresAt: Timestamp.nullable(),
    /** Whether the holder may navigate now (the session is active and an agent grant unexpired). */
    current: z.boolean(),
  })
  .strict();

export const BrowserControlChange = z
  .object({
    revision: z.number().int().min(1),
    holder: z.enum(['person', 'agent']),
    agentId: Uuid.nullable(),
    expiresAt: Timestamp.nullable(),
    reason: z.enum(['granted', 'revoked', 'stopped', 'cleared']),
    changedBy: Uuid,
    at: Timestamp,
  })
  .strict();

/** A navigation the holder asked for. Its full address is erased once a worker takes it. */
export const BrowserCommand = z
  .object({
    seq: z.number().int().min(1),
    generation: z.number().int().min(1),
    controlRevision: z.number().int().min(1),
    actor: z.enum(['person', 'agent']),
    origin: z.string(),
    path: z.string(),
    state: z.enum(['queued', 'delivered', 'superseded']),
    at: Timestamp,
  })
  .strict();

/** Sanitized navigation evidence from the worker: origin and path only. */
export const BrowserNavigationEvent = z
  .object({
    seq: z.number().int().min(1),
    generation: z.number().int().min(1),
    actor: z.enum(['person', 'agent', 'worker']),
    kind: z.enum([
      'navigated',
      'redirect_denied',
      'subresource_denied',
      'destination_denied',
      'blocked_action',
      'timeout',
      'page_error',
    ]),
    origin: z.string().nullable(),
    path: z.string().nullable(),
    disposition: z.enum(['allowed', 'denied']),
    reason: z.string().nullable(),
    at: Timestamp,
  })
  .strict();

export const BrowserSessionReceipt = z
  .object({
    kind: z.enum(['stop', 'clear']),
    generation: z.number().int().min(1),
    requestedBy: Uuid,
    requestedAt: Timestamp,
    disposition: z.enum([
      'pending',
      'stopped',
      'not_started',
      'cleared',
      'nothing_to_clear',
      'cleanup_unconfirmed',
    ]),
    profileDisposed: z.boolean().nullable(),
    runtime: z.string().nullable(),
    reason: z.string().nullable(),
    confirmedAt: Timestamp.nullable(),
  })
  .strict();

export const BrowserSession = z
  .object({
    id: Uuid,
    companyId: Uuid,
    projectId: Uuid,
    runId: Uuid,
    ownerId: Uuid,
    source: BrowserSessionSource,
    approvedOrigins: z.array(z.string()).min(1).max(8),
    state: BrowserSessionState,
    stateReason: z.string().nullable(),
    generation: z.number().int().min(1),
    runtime: z
      .object({
        /** The runtime the worker reported; null until a worker claims the session. */
        identity: z.string().nullable(),
        qualified: z.boolean(),
        leaseExpiresAt: Timestamp.nullable(),
      })
      .strict(),
    control: BrowserControl,
    controlHistory: z.array(BrowserControlChange).max(50),
    commands: z.array(BrowserCommand).max(100),
    navigation: z.array(BrowserNavigationEvent).max(200),
    receipts: z.array(BrowserSessionReceipt).max(100),
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
    viewer: z
      .object({
        canNavigate: z.boolean(),
        canControl: z.boolean(),
        canStop: z.boolean(),
        canClear: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'BrowserSession' });
export type BrowserSession = z.infer<typeof BrowserSession>;

/** Whether this deployment opens citations in an isolated browser at all. */
export const BrowserIsolation = z
  .object({
    available: z.boolean(),
    qualified: z.boolean(),
    reason: z.string(),
  })
  .strict();

/** The caller's own sessions for one run, newest first. */
export const RunBrowserSessions = z
  .object({
    runId: Uuid,
    isolation: BrowserIsolation,
    items: z.array(BrowserSession).max(50),
  })
  .strict()
  .meta({ id: 'RunBrowserSessions' });
