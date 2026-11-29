import { Inject, Injectable } from '@nestjs/common';
import type { Client } from '@temporalio/client';
import type { Logger } from 'pino';
import { ENV, LOGGER, TEMPORAL } from '../tokens.js';
import type { Env } from '../config/env.js';

/** A poller seen this recently counts as a spend-ledger worker that is online. */
export const LEDGER_WORKER_ONLINE_SECONDS = 120;
/** Temporal's answer is reused for this long per API process. */
const CACHE_MS = 10_000;
/** TaskQueueType.TASK_QUEUE_TYPE_WORKFLOW and TaskQueueKind.TASK_QUEUE_KIND_NORMAL. */
const WORKFLOW_QUEUE = 1;
const NORMAL_KIND = 1;

export type LedgerWorkerState = 'online' | 'offline' | 'unknown';

/**
 * Whether any worker built with the spend ledger is polling its task queue (ADR-0081), from
 * Temporal's own poller list. Offline means ledger-route work stays queued in Temporal (it is
 * never handed to another worker); unknown means Temporal could not be asked.
 */
@Injectable()
export class SpendLedgerWorkers {
  private cached: { at: number; state: LedgerWorkerState } | null = null;

  constructor(
    @Inject(TEMPORAL) private readonly temporal: Pick<Client, 'workflowService'>,
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  async state(): Promise<LedgerWorkerState> {
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.state;
    let state: LedgerWorkerState;
    try {
      const r = await this.temporal.workflowService.describeTaskQueue({
        namespace: this.env.TEMPORAL_NAMESPACE,
        taskQueue: { name: this.env.SPEND_LEDGER_TASK_QUEUE, kind: NORMAL_KIND },
        taskQueueType: WORKFLOW_QUEUE,
      });
      const since = Date.now() - LEDGER_WORKER_ONLINE_SECONDS * 1000;
      state = (r.pollers ?? []).some((p) => {
        const s = p.lastAccessTime?.seconds;
        return s != null && Number(s.toString()) * 1000 >= since;
      })
        ? 'online'
        : 'offline';
    } catch (e) {
      this.log.warn({ err: e }, 'spend-ledger task queue could not be described');
      state = 'unknown';
    }
    this.cached = { at: Date.now(), state };
    return state;
  }
}
