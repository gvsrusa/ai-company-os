import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { PlanDraft } from '@aicos/contracts';
import type { Client } from '@temporalio/client';
import type { ApiClient } from './api.js';
import type { TestDatabase } from './db.js';
import { nativeTestEnv, startNative, stopNative } from './native-api.js';
import { temporalRpc } from './temporal-rpc.js';

const exec = promisify(execFile);

export async function planOutcomes(db: TestDatabase, env: Record<string, string> = {}) {
  const binary = process.env.AICOS_PLAN_RECONCILER_BIN;
  const args = binary ? [] : ['run', '--quiet', '--locked', '--bin', 'aicos-reconcile-plans'];
  const { stdout } = await exec(binary ?? 'cargo', args, {
    env: nativeTestEnv(db.runtimeUrl, env),
  });
  return JSON.parse(stdout) as Record<string, number>;
}

export async function observingPlanOutcome(db: TestDatabase, observe: () => Promise<number>) {
  const rpc = await temporalRpc(async (method) =>
    method === 'DescribeWorkflowExecution' ? { code: await observe() } : {},
  );
  try {
    return await planOutcomes(db, { TEMPORAL_ADDRESS: rpc.address });
  } finally {
    await rpc.close();
  }
}

/** One durable request identity, replayable through any of the test's Rust API processes. */
export function planRequest(
  db: TestDatabase,
  who: ApiClient,
  url: string,
  taskQueue: string,
  objective: string,
  body: { projectId: string; agentId: string },
  headers: Record<string, string>,
) {
  const key = headers['Idempotency-Key'] ?? randomUUID();
  const path = '/v1/objectives/' + objective + '/plan-drafts';
  const post = (target: string) =>
    who.at(target).post(path, body, { ...headers, 'Idempotency-Key': key });
  const replay = async (target = url) => PlanDraft.parse((await post(target).expect(201)).body);
  return {
    replay,
    /** Abort the first post-commit update. The admission and its receipt have already committed. */
    async interrupt() {
      await db.su
        .query(`CREATE FUNCTION test_interrupt_plan_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'test stopped the post-commit hand-off'; END $$;
        CREATE TRIGGER test_interrupt_plan_dispatch BEFORE UPDATE OF status ON plan_drafts
        FOR EACH ROW WHEN (OLD.status='draft' AND NEW.status='generating')
        EXECUTE FUNCTION test_interrupt_plan_dispatch()`);
      try {
        await post(url).expect(500);
        const receipt = await db.su.query(
          'SELECT response_body FROM idempotency_keys WHERE key=$1',
          [key],
        );
        return { ...PlanDraft.parse(receipt.rows[0]?.response_body), replay };
      } finally {
        await db.su.query(
          'DROP TRIGGER test_interrupt_plan_dispatch ON plan_drafts; DROP FUNCTION test_interrupt_plan_dispatch()',
        );
      }
    },
    /** Forward the original envelope to a real Temporal workflow and lose its acknowledgement,
     * or return a definitive refusal without forwarding anything. */
    async withStartReply(client?: Client, queue?: string) {
      let starts = 0;
      const rpc = await temporalRpc(async (method, request) => {
        if (method === 'DescribeWorkflowExecution') return { code: 5 };
        if (method === 'DescribeTaskQueue')
          return {
            body: { pollers: [{ lastAccessTime: { seconds: Math.floor(Date.now() / 1000) } }] },
          };
        if (method !== 'StartWorkflowExecution') return {};
        if (!client) return { code: 3 };
        starts++;
        await client.workflowService.startWorkflowExecution(
          queue ? { ...request, taskQueue: { name: queue } } : request,
        );
        return { code: 4 }; // DEADLINE_EXCEEDED after the real start was accepted.
      });
      let service: Awaited<ReturnType<typeof startNative>> | undefined;
      try {
        service = await startNative(db.runtimeUrl, {
          TEMPORAL_ADDRESS: rpc.address,
          TEMPORAL_TASK_QUEUE: taskQueue,
        });
        return { draft: await replay(service.publicUrl), starts };
      } finally {
        await stopNative(service?.child);
        await rpc.close();
      }
    },
  };
}
