import { startNativeWorkflows } from './native-workflows.js';
import { randomUUID } from 'node:crypto';
import { pino, type Logger } from 'pino';
import { createDb } from '@aicos/database';
import type {
  ChatMessage,
  ModelAdapter,
  ModelPricing,
  ModelRequest,
  ModelResponse,
  ToolCall,
} from '@aicos/agent-runtime';
import type { MasterKeyring, RepositoryService } from '@aicos/integrations';
import { createWorker } from '../../apps/worker/src/worker.js';
import type { ModelRegistry } from '../../apps/worker/src/models.js';
import { pgUrl } from './env.js';
import { TEST_ENVELOPE_KEY, type ApiClient } from './api.js';
import type { TestDatabase } from './db.js';

/**
 * TEST-ONLY model: returns scripted responses so policy, budget and cancellation behaviour can be
 * asserted deterministically. It is never registered in the production worker.
 */
export class ScriptedModel implements ModelAdapter {
  readonly id = 'scripted-test@1';
  readonly provider = 'test';
  readonly model = 'scripted';
  calls = 0;
  constructor(
    private readonly script: (
      step: number,
      messages: ChatMessage[],
    ) => Partial<ModelResponse> & { delayMs?: number },
    /** Declared price; an `openai-compatible:` route is charged at its endpoint's price instead. */
    readonly pricing: ModelPricing = { promptPer1kMicros: 0, completionPer1kMicros: 0 },
  ) {}
  /**
   * Like a provider that honours `max_tokens`, so a paid scripted route can be reserved before
   * the call (the run's cost budget binds every paid call, ADR-0088). The scripted usage must
   * stay within the bound for the test to be meaningful. `UnboundedModel` opts out.
   */
  readonly boundsOutput: boolean = true;
  serializeRequest(req: ModelRequest): string {
    return JSON.stringify({
      model: this.model,
      max_tokens: req.maxOutputTokens,
      messages: req.messages,
      tools: req.tools,
    });
  }
  async chat(req: ModelRequest): Promise<ModelResponse> {
    const step = this.calls++;
    const r = this.script(step, req.messages);
    if (r.delayMs) await new Promise((res) => setTimeout(res, r.delayMs));
    return {
      content: r.content ?? '',
      toolCalls: r.toolCalls ?? [],
      promptTokens: r.promptTokens ?? 100,
      completionTokens: r.completionTokens ?? 20,
      durationMs: r.delayMs ?? 1,
    };
  }
}

/** TEST-ONLY: a scripted model whose usage cannot be bounded before the call (ADR-0069). */
export class UnboundedModel extends ScriptedModel {
  override readonly boundsOutput: boolean = false;
}

export const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id: `c_${randomUUID().slice(0, 8)}`,
  name,
  arguments: args,
});

export interface TestWorker {
  taskQueue: string;
  stop(): Promise<void>;
}

/** Real Temporal worker with the real activities and the aicos_worker database role. */
export async function startTestWorker(
  db: TestDatabase,
  taskQueue: string,
  modelFor: ModelRegistry,
  opts: {
    loopbackIntegrations?: boolean;
    secretKeyring?: MasterKeyring | null;
    poolPickupSeconds?: number;
    planningTaskQueue?: string;
    /** Deadline of one model call (ADR-0069 tests of timeouts). */
    modelTimeoutMs?: number;
    /** Where the worker logs; silent by default. */
    log?: Logger;
    /** Repository adapter for a resolved token (a local stand-in for GitHub). */
    repoFor?: (token: string) => RepositoryService;
    /** ADR-0136: a smaller private write-time publication limit. */
    poolWriteLimitBytes?: number;
    /** Native workflows only: environment of a GitHub stand-in (githubRepositoryTransport). */
    transportEnv?: Record<string, string>;
    /** Extra environment of the native workflow worker (ADR-0207: CREDENTIAL_BROKER_URL). */
    workerEnv?: Record<string, string>;
  } = {},
): Promise<TestWorker> {
  const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
  const hosted = process.env.AICOS_TEST_NATIVE_WORKFLOWS === 'true';
  const scriptedPlanning =
    Boolean(opts.repoFor) ||
    (!modelFor.transport && process.env.AICOS_TEST_NATIVE_MODELS !== 'true');
  const { worker, connection } = await createWorker({
    nativeWorkflows: hosted,
    scriptedPlanning: scriptedPlanning && (hosted || Boolean(opts.planningTaskQueue)),
    scriptedRepository: Boolean(opts.repoFor),
    scriptedModel: !modelFor.transport && process.env.AICOS_TEST_NATIVE_MODELS !== 'true',
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
    namespace: 'aicos',
    taskQueue,
    ...(opts.planningTaskQueue ? { planningTaskQueue: opts.planningTaskQueue } : {}),
    deps: {
      db: wdb,
      envelopeKey: TEST_ENVELOPE_KEY,
      modelFor,
      log: opts.log ?? pino({ level: 'silent' }),
      loopbackIntegrations: opts.loopbackIntegrations ?? true,
      secretKeyring: opts.secretKeyring ?? null,
      ...(opts.poolPickupSeconds ? { poolPickupSeconds: opts.poolPickupSeconds } : {}),
      ...(opts.modelTimeoutMs ? { modelTimeoutMs: opts.modelTimeoutMs } : {}),
      ...(opts.repoFor ? { repoFor: opts.repoFor } : {}),
      ...(opts.poolWriteLimitBytes ? { poolWriteLimitBytes: opts.poolWriteLimitBytes } : {}),
    },
  });
  let stopWorkflows: (() => Promise<void>) | undefined;
  try {
    if (hosted) {
      stopWorkflows = await startNativeWorkflows(taskQueue, undefined, undefined, {
        scriptedPlanning,
        scriptedRepository: Boolean(opts.repoFor),
        workerDatabaseUrl: pgUrl('aicos_worker', db.name),
        ...(opts.transportEnv || opts.workerEnv
          ? { transportEnv: { ...opts.transportEnv, ...opts.workerEnv } }
          : {}),
        ...(opts.poolPickupSeconds ? { poolPickupSeconds: opts.poolPickupSeconds } : {}),
        envelopeKey: TEST_ENVELOPE_KEY,
        ...(modelFor.transport ? { modelTransport: modelFor.transport } : {}),
        ...(opts.modelTimeoutMs ? { modelTimeoutMs: opts.modelTimeoutMs } : {}),
        ...(opts.planningTaskQueue ? { planningTaskQueue: opts.planningTaskQueue } : {}),
      });
    }
  } catch (error) {
    await connection.close();
    await wdb.destroy();
    throw error;
  }
  const running = worker.run();
  return {
    taskQueue,
    async stop() {
      await stopWorkflows?.();
      worker.shutdown();
      await running;
      await connection.close();
      await wdb.destroy();
    },
  };
}

export async function waitForRun(
  api: ApiClient,
  tenantId: string,
  runId: string,
  done: (run: { state: string }) => boolean,
  timeoutMs = 60_000,
) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = await api.get(`/v1/agent-runs/${runId}`, { 'X-Tenant-Id': tenantId });
    if (r.status !== 200) throw new Error(`run read failed ${r.status}`);
    if (done(r.body)) return r.body;
    if (Date.now() > until)
      throw new Error(`timed out waiting for run ${runId}; last state ${r.body.state}`);
    await new Promise((res) => setTimeout(res, 250));
  }
}

export async function events(
  api: ApiClient,
  tenantId: string,
  runId: string,
): Promise<{ seq: number; type: string; payload: Record<string, unknown> }[]> {
  return (await api.get(`/v1/agent-runs/${runId}/events`, { 'X-Tenant-Id': tenantId })).body.items;
}
