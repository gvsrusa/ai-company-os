import {
  Connection,
  defaultGrpcRetryOptions,
  isGrpcServiceError,
  makeGrpcRetryInterceptor,
} from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import type { TemporalTls } from '@aicos/integrations';
import { workflowsPath } from './worker.js';

/**
 * ADR-0142: the one supported way to retrieve and replay a large workflow execution (a long
 * private run records one bounded model job, up to 1 MB, per step, so its history can be many
 * times larger than a gRPC message).
 *
 * - The execution is pinned: the run id is the one asked for, or the one `describe` names, and
 *   every page is requested for exactly that run.
 * - History is read in bounded pages (`maximumPageSize` events). A page larger than the read
 *   ceiling (the gRPC receive limit) is asked for again with the same continuation token and half
 *   as many events, down to one; one event larger than the ceiling is reported explicitly, with
 *   the execution, the event id and the limit. Any other page failure is retried a bounded number
 *   of times with the same token, then reported; a partial history is never returned.
 * - Before it is returned, the history is checked: event ids start at 1 and are contiguous and in
 *   order, the first event starts the workflow, and a closed execution ends with its close event
 *   and has exactly the length `describe` reported.
 * - Reading is read-only: it calls DescribeWorkflowExecution and GetWorkflowExecutionHistory only,
 *   so run state, pool jobs and spend are untouched, and replay runs in an isolated replay worker
 *   (no activities, no task queue of the platform).
 */

/** grpc-js's own default receive limit, the ceiling a default client connection reads with. */
export const DEFAULT_HISTORY_READ_LIMIT_BYTES = 4 * 1024 * 1024;
/** Events asked for per page at first (the server's own default page is larger). */
export const DEFAULT_HISTORY_PAGE_EVENTS = 256;
/** Attempts per page for failures other than its size (after the connection's own retries). */
const PAGE_ATTEMPTS = 3;

const GRPC_NOT_FOUND = 5;
const GRPC_RESOURCE_EXHAUSTED = 8;
const EVENT_STARTED = 1;
/** Completed, failed, timed out, canceled, terminated, continued as new. */
const CLOSE_EVENTS = new Set([2, 3, 4, 21, 27, 28]);
const STATUS_RUNNING = 1;

/** The execution a read concerns, as named in every error. */
export interface ExecutionRef {
  namespace: string;
  workflowId: string;
  runId: string | null;
}
const named = (e: ExecutionRef) =>
  `workflow ${e.workflowId}${e.runId ? ` run ${e.runId}` : ''} in namespace ${e.namespace}`;

export class HistoryNotFound extends Error {
  override readonly name = 'HistoryNotFound';
  constructor(readonly execution: ExecutionRef) {
    super(`history_not_found: ${named(execution)} does not exist (or is no longer retained)`);
  }
}
/**
 * The smallest page the server returns is one stored batch of events (a workflow task's
 * decisions are written together), so a request for one event may carry several: the batch that
 * begins at `eventId` contains an event larger than the limit.
 */
export class HistoryEventTooLarge extends Error {
  override readonly name = 'HistoryEventTooLarge';
  constructor(
    readonly execution: ExecutionRef,
    readonly eventId: number,
    readonly limitBytes: number,
  ) {
    super(
      `history_event_too_large: ${named(execution)} cannot be read past event ${eventId - 1}: the smallest page from event ${eventId} on (one stored batch of events) is larger than the read limit of ${limitBytes} bytes, so an event in it alone exceeds the limit; raise the limit to read it`,
    );
  }
}
export class HistoryReadFailed extends Error {
  override readonly name = 'HistoryReadFailed';
  constructor(
    readonly execution: ExecutionRef,
    readonly detail: string,
    options?: { cause?: unknown },
  ) {
    super(
      `history_read_failed: ${named(execution)}: ${detail}; no partial history is returned`,
      options,
    );
  }
}

/** The two WorkflowService calls a read makes (Connection.workflowService). */
export type HistoryService = Pick<
  Connection['workflowService'],
  'describeWorkflowExecution' | 'getWorkflowExecutionHistory'
>;
/** A history event as decoded. */
export type HistoryEvent = NonNullable<
  NonNullable<
    Awaited<ReturnType<HistoryService['getWorkflowExecutionHistory']>>['history']
  >['events']
>[number];

export interface ReadHistoryOptions {
  namespace: string;
  workflowId: string;
  /** The exact run; omitted: the run `describe` names (the latest), pinned for every page. */
  runId?: string;
  /** The connection's receive limit, reported when one event exceeds it. */
  limitBytes?: number;
  /** Events per page at first. */
  pageEvents?: number;
}
export interface ExecutionHistory {
  workflowId: string;
  runId: string;
  /** Ready for Worker.runReplayHistory. */
  history: { events: HistoryEvent[] };
  /** Pages received, and requests repeated with fewer events after a size error. */
  pages: number;
  smallerRetries: number;
  /** Whether the execution had closed when it was described. */
  closed: boolean;
}

/** A Long (protobufjs int64), number or numeric string as a number. */
const num = (v: unknown): number => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return Number(v);
  if (v && typeof v === 'object' && 'toNumber' in v && typeof v.toNumber === 'function')
    return (v as { toNumber(): number }).toNumber();
  return Number.NaN;
};
const details = (e: unknown) =>
  isGrpcServiceError(e) ? (e.details ?? e.message) : e instanceof Error ? e.message : String(e);
/** grpc-js refusing a response larger than the receive limit (not the server's rate limit). */
export const isMessageTooLarge = (e: unknown) =>
  isGrpcServiceError(e) &&
  e.code === GRPC_RESOURCE_EXHAUSTED &&
  /larger than max/i.test(e.details ?? e.message);

/**
 * A connection for reading histories: the receive limit is set explicitly (grpc-js's own
 * default unless given) and a response over it is not retried as if it were a transient
 * RESOURCE_EXHAUSTED (the SDK's default interceptor would retry it ten times): the reader asks for
 * a smaller page instead. Other transient failures keep the SDK's retries.
 */
export async function historyConnection(opts: {
  address: string;
  tls?: TemporalTls | null;
  limitBytes?: number;
}): Promise<Connection> {
  const limit = opts.limitBytes ?? DEFAULT_HISTORY_READ_LIMIT_BYTES;
  const base = defaultGrpcRetryOptions();
  return Connection.connect({
    address: opts.address,
    ...(opts.tls ? { tls: opts.tls } : {}),
    channelArgs: { 'grpc.max_receive_message_length': limit },
    interceptors: [
      makeGrpcRetryInterceptor({
        ...base,
        retryableDecider: (attempt, status) =>
          !(status.code === GRPC_RESOURCE_EXHAUSTED && /larger than max/i.test(status.details)) &&
          base.retryableDecider(attempt, status),
      }),
    ],
  });
}

/** Retrieves one execution's complete history, or fails explicitly (see the module comment). */
export async function readExecutionHistory(
  service: HistoryService,
  opts: ReadHistoryOptions,
): Promise<ExecutionHistory> {
  const limitBytes = opts.limitBytes ?? DEFAULT_HISTORY_READ_LIMIT_BYTES;
  const initial = Math.max(1, Math.floor(opts.pageEvents ?? DEFAULT_HISTORY_PAGE_EVENTS));
  const ref: ExecutionRef = {
    namespace: opts.namespace,
    workflowId: opts.workflowId,
    runId: opts.runId ?? null,
  };
  let described;
  try {
    described = await service.describeWorkflowExecution({
      namespace: opts.namespace,
      execution: { workflowId: opts.workflowId, ...(opts.runId ? { runId: opts.runId } : {}) },
    });
  } catch (e) {
    if (isGrpcServiceError(e) && e.code === GRPC_NOT_FOUND) throw new HistoryNotFound(ref);
    throw new HistoryReadFailed(ref, `describe failed: ${details(e)}`, { cause: e });
  }
  const info = described.workflowExecutionInfo;
  const runId = info?.execution?.runId ?? opts.runId;
  if (!runId) throw new HistoryReadFailed(ref, 'describe named no run id');
  if (opts.runId && runId !== opts.runId)
    throw new HistoryReadFailed(ref, `describe answered for run ${runId}`);
  const pinned: ExecutionRef = { ...ref, runId };
  const closed = (info?.status ?? STATUS_RUNNING) !== STATUS_RUNNING;
  const length = num(info?.historyLength);

  const events: HistoryEvent[] = [];
  let token: Uint8Array | undefined;
  let size = initial;
  let pages = 0;
  let smallerRetries = 0;
  for (;;) {
    let page;
    for (let attempt = 1; ; attempt += 1) {
      try {
        page = await service.getWorkflowExecutionHistory({
          namespace: opts.namespace,
          execution: { workflowId: opts.workflowId, runId },
          maximumPageSize: size,
          ...(token ? { nextPageToken: token } : {}),
        });
        break;
      } catch (e) {
        if (isMessageTooLarge(e)) {
          if (size === 1) throw new HistoryEventTooLarge(pinned, events.length + 1, limitBytes);
          size = Math.max(1, Math.floor(size / 2));
          smallerRetries += 1;
          attempt = 0; // a smaller page is a new request, with its own attempts
          continue;
        }
        if (isGrpcServiceError(e) && e.code === GRPC_NOT_FOUND)
          throw events.length
            ? new HistoryReadFailed(pinned, `page after event ${events.length} not found`, {
                cause: e,
              })
            : new HistoryNotFound(pinned);
        if (attempt >= PAGE_ATTEMPTS)
          throw new HistoryReadFailed(
            pinned,
            `the page after event ${events.length} failed ${attempt} times: ${details(e)}`,
            { cause: e },
          );
      }
    }
    pages += 1;
    const got = page.history?.events ?? [];
    for (const ev of got) {
      const id = num(ev.eventId);
      if (id !== events.length + 1)
        throw new HistoryReadFailed(
          pinned,
          `event ${Number.isNaN(id) ? 'without an id' : id} arrived where event ${events.length + 1} was expected`,
        );
      events.push(ev);
    }
    const next = page.nextPageToken;
    if (!next || next.length === 0) break;
    if (got.length === 0) throw new HistoryReadFailed(pinned, 'an empty page named a next page');
    token = next;
    // Grow back towards the first page size after a page that fit.
    size = Math.min(initial, size * 2);
  }
  const first = events[0];
  const last = events.at(-1);
  if (!first || !last) throw new HistoryReadFailed(pinned, 'the history has no events');
  if (first.eventType !== EVENT_STARTED)
    throw new HistoryReadFailed(pinned, 'the first event does not start the workflow');
  if (closed) {
    if (!CLOSE_EVENTS.has(last.eventType ?? -1))
      throw new HistoryReadFailed(pinned, `the last of ${events.length} events does not close it`);
    if (Number.isFinite(length) && length > 0 && length !== events.length)
      throw new HistoryReadFailed(
        pinned,
        `${events.length} events were read where describe reported ${length}`,
      );
  } else if (Number.isFinite(length) && events.length < length)
    throw new HistoryReadFailed(
      pinned,
      `${events.length} events were read where describe reported at least ${length}`,
    );
  return {
    workflowId: opts.workflowId,
    runId,
    history: { events },
    pages,
    smallerRetries,
    closed,
  };
}

/**
 * Replays one retrieved history against the current workflow code in an isolated replay worker
 * (no activities run, nothing is dispatched). Throws DeterminismViolationError (or the workflow's
 * own replay failure) when today's code would decide differently from what was recorded.
 */
export async function replayExecution(h: Pick<ExecutionHistory, 'history' | 'workflowId'>) {
  await Worker.runReplayHistory(
    { workflowsPath, replayName: `replay-${h.workflowId}` },
    h.history,
    h.workflowId,
  );
}
