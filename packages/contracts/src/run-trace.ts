import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0200: who observed the fact a span records. `api` (the API serving a member), `pool_api`
 * (the API serving a private pool worker), `hosted_worker` (the platform's run-bound worker),
 * `database` (any other session, e.g. an operator's SQL) or `worker_reported` (a private worker's
 * own claim, never presented as the platform's observation).
 */
export const TRACE_OBSERVERS = [
  'api',
  'pool_api',
  'hosted_worker',
  'database',
  'worker_reported',
] as const;

export const TRACE_SPAN_NAMES = [
  'agent_run',
  'run.admitted',
  'run.started',
  'run.cancel_requested',
  'effect.authorized',
  'company.paused',
  'company.resumed',
  'approval.executed',
  'approval.failed',
  'publication.checked',
  'pool_job.queued',
  'pool_job.leased',
  'pool_job.renewed',
  'pool_job.renewal_refused',
  'pool_job.lease_ran_out',
  'pool_job.completed',
  'pool_job.failed',
  'pool_job.expired',
  'pool_job.cancelled',
  'pool_job.worker_stopped',
  'pool_job.pickup_timeout',
  'pool_job.observed',
  /** ADR-0209: model spend reservations, outcome reconciliation and handoffs. */
  'model.reserved',
  'model.settled',
  'model.released',
  'model.ambiguous',
  'outcome.watching',
  'outcome.unknown',
  'outcome.recovered',
  'outcome.closed',
  'outcome.abandoned',
  'handoff.started',
  'handoff.refused',
  'handoff.received',
  /** ADR-0207/0209: one span per credential broker receipt. */
  'broker.performed',
  'broker.failed',
  'broker.denied',
] as const;

const TraceId = z.string().regex(/^[0-9a-f]{32}$/);
const SpanId = z.string().regex(/^[0-9a-f]{16}$/);

/** A link; `source: caller` is a caller-supplied traceparent, recorded but granting nothing. */
export const TraceLink = z
  .object({ traceId: TraceId, spanId: SpanId, source: z.enum(['caller', 'platform']) })
  .strict()
  .meta({ id: 'TraceLink' });

/** Whether the span has reached the collector (`pending` during an outage). */
export const TraceSpanExport = z
  .object({
    state: z.enum(['pending', 'exported']),
    exportedAt: Timestamp.nullable(),
    attempts: z.number().int().min(0),
    /** A bounded code such as `http_503`, `connect` or `timeout`. */
    lastError: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'TraceSpanExport' });

/**
 * One span, written by the database in the transaction of the decision it records. `effectId` is
 * the stable identity of the fact; `spanId` is derived from it. Attributes are allowlisted codes,
 * ids and counts only (no prompts, outputs, reasons or credentials).
 */
export const TraceSpan = z
  .object({
    traceId: TraceId,
    spanId: SpanId,
    parentSpanId: SpanId.nullable(),
    name: z.enum(TRACE_SPAN_NAMES),
    effectId: z.string(),
    observer: z.enum(TRACE_OBSERVERS),
    status: z.enum(['unset', 'ok', 'error']),
    startedAt: Timestamp,
    endedAt: Timestamp,
    recordedAt: Timestamp,
    attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    links: z.array(TraceLink),
    export: TraceSpanExport,
  })
  .strict()
  .meta({ id: 'TraceSpan' });

/** The run or one of its review runs (`reviewOfRunId`), with its spans in start order. */
export const RunTraceRun = z
  .object({
    runId: Uuid,
    reviewOfRunId: Uuid.nullable(),
    traceId: TraceId,
    spans: z.array(TraceSpan),
  })
  .strict()
  .meta({ id: 'RunTraceRun' });

/** ADR-0200: `GET /v1/agent-runs/:runId/trace`. */
export const RunTrace = z
  .object({
    runId: Uuid,
    traceId: TraceId,
    runs: z.array(RunTraceRun),
    /** Company pause/resume decisions made while the run (or its reviews) was live. */
    companyDecisions: z.array(TraceSpan),
    /** Export state of the spans listed here; `oldestPendingAt` is when the oldest was recorded. */
    export: z
      .object({
        pending: z.number().int().min(0),
        exported: z.number().int().min(0),
        oldestPendingAt: Timestamp.nullable(),
      })
      .strict(),
    truncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'RunTrace' });
