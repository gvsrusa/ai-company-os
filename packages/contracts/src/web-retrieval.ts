import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Cowork slice 13 (ADR-0227): one bounded, sourced web search made by a run's `web_search` tool
 * through a named, approved `http:<alias>` connection. Receipts live on the run's tool events,
 * keyed by run and tool sequence; there is no table of their own.
 */

/** Bounds of one search (the adapter's fixed limits; `maxResults` is the run's request). */
export const WEB_SEARCH_QUERY_MAX = 400;
export const WEB_SEARCH_RESULTS_MAX = 10;
export const WEB_SEARCH_RESULTS_DEFAULT = 5;

/** The arguments the model passes to `web_search`. */
export const WebSearchArguments = z
  .object({
    connector: z
      .string()
      .regex(/^[a-z][a-z0-9-]{1,30}$/)
      .describe('Alias of the approved search connection (the run also needs http:<alias>)'),
    query: z.string().trim().min(1).max(WEB_SEARCH_QUERY_MAX),
    maxResults: z.number().int().min(1).max(WEB_SEARCH_RESULTS_MAX).optional(),
  })
  .strict()
  .meta({ id: 'WebSearchArguments' });

/**
 * What happened. `ok` and `zero_results` are retrievals. The others returned nothing to the run:
 * - `invalid_request`: the arguments were outside the bounds; nothing was sent.
 * - `connector_not_granted`: the run, the employee or the company policy does not grant both
 *   `web_search` and `http:<alias>` now (or no such connection exists); nothing was sent.
 * - `connector_inactive`: the connection is not active; nothing was sent.
 * - `destination_denied`: the search path is outside the connection's path scope, or the address
 *   is one integrations may not reach; no request reached it.
 * - `redirect_denied`: the provider answered with a redirect, which is never followed.
 * - `timeout`, `byte_limit`: the answer took too long or was larger than the cap.
 * - `malformed_response`: the answer was not a recognised JSON result list.
 * - `credential_unavailable`: the connection's credential could not be resolved (revoked or
 *   missing); nothing was sent. `credential_rejected`: the provider refused it (401/403).
 * - `provider_error`: any other non-success status. `stopped`: the run's effect fence refused
 *   (stopped, cancelled, past its deadline). `unavailable`: the transport or broker failed.
 * - `not_permitted`: the call was refused before any effect (tool not granted to the run).
 * - `unrecorded`: a tool result without a retrieval receipt.
 */
export const WEB_RETRIEVAL_OUTCOMES = [
  'ok',
  'zero_results',
  'invalid_request',
  'connector_not_granted',
  'connector_inactive',
  'destination_denied',
  'redirect_denied',
  'timeout',
  'byte_limit',
  'malformed_response',
  'credential_unavailable',
  'credential_rejected',
  'provider_error',
  'stopped',
  'unavailable',
  'not_permitted',
  'unrecorded',
] as const;
export const WebRetrievalOutcome = z.enum(WEB_RETRIEVAL_OUTCOMES);

/**
 * One source as the search provider described it. `search_snippet` is the provider's own text
 * about a page; the page itself was not fetched (`fetched_page` is reserved for an isolated
 * inspection, which is not qualified). `excerpt` is null once its retention has passed.
 */
export const WebCitation = z
  .object({
    ref: z.number().int().min(1),
    rank: z.number().int().min(1),
    kind: z.enum(['search_snippet', 'fetched_page']),
    title: z.string().max(300),
    url: z.string().max(2000),
    excerpt: z.string().max(1000).nullable(),
  })
  .strict()
  .meta({ id: 'WebCitation' });

export const WebRetrievalBounds = z
  .object({
    maxResults: z.number().int().min(1).max(WEB_SEARCH_RESULTS_MAX).nullable(),
    maxBytes: z.number().int().min(1),
    timeoutMs: z.number().int().min(1),
  })
  .strict();

/** The retrieval receipt of one `web_search` call. */
export const WebRetrieval = z
  .object({
    toolSeq: z.number().int().min(1),
    eventSeq: z.number().int().min(1),
    state: z.enum(['succeeded', 'failed', 'rejected', 'incomplete']),
    requestedAt: Timestamp.nullable(),
    outcome: WebRetrievalOutcome.nullable(),
    adapter: z.string().nullable(),
    connector: z.string().nullable(),
    connectorName: z.string().nullable(),
    connectionId: Uuid.nullable(),
    query: z.string().nullable(),
    bounds: WebRetrievalBounds.nullable(),
    /** Origin and path of the request (the query is `query`); never credentials. */
    destination: z.string().nullable(),
    /** Whether a request may have reached the provider. False for every denial before sending. */
    requested: z.boolean(),
    status: z.number().int().nullable(),
    retrievedAt: Timestamp.nullable(),
    responseSha256: z.string().nullable(),
    credentialPath: z.enum(['broker', 'worker']).nullable(),
    brokerReceiptId: Uuid.nullable(),
    /** No search charge is reserved or reconciled on any ledger; it is reported as unknown. */
    charge: z.literal('unknown'),
    dropped: z.number().int().min(0),
    error: z.string().nullable(),
    evidence: z.enum(['current', 'expired']),
    citations: z.array(WebCitation).max(WEB_SEARCH_RESULTS_MAX),
  })
  .strict()
  .meta({ id: 'WebRetrieval' });

/** The run's own answer, with the `[n]` citation numbers it used. Untrusted text. */
export const WebRetrievalAnswer = z
  .object({
    text: z.string(),
    truncated: z.boolean(),
    citedRefs: z.array(z.number().int()),
    unknownRefs: z.array(z.number().int()),
  })
  .strict();

const WebRetrievalContext = {
  runId: Uuid,
  companyId: Uuid,
  runState: z.string(),
  answer: WebRetrievalAnswer.nullable(),
  excerptRetentionDays: z.number().int().min(1),
  inspection: z.object({ available: z.boolean(), reason: z.string() }).strict(),
};

export const RunWebRetrievals = z
  .object({ ...WebRetrievalContext, items: z.array(WebRetrieval).max(200) })
  .strict()
  .meta({ id: 'RunWebRetrievals' });

export const RunWebRetrievalDetail = z
  .object({ ...WebRetrievalContext, retrieval: WebRetrieval })
  .strict()
  .meta({ id: 'RunWebRetrievalDetail' });
