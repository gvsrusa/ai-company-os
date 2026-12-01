import { randomUUID } from 'node:crypto';
import { temporalRpc } from './temporal-rpc.js';
import type { TestDatabase } from './db.js';
import { runNativeJob, startNative, stopNative } from './native-api.js';
import type { ApiClient } from './api.js';

/** A persisted, undispatched run. Tests can simulate a crash between commit and hand-off. */
export async function seedUndispatchedRun(
  db: TestDatabase,
  taskId: string,
  agentId: string,
  userId: string,
) {
  const id = randomUUID();
  await db.su.query(
    `INSERT INTO agent_runs (id,tenant_id,company_id,project_id,task_id,agent_id,agent_version,
       instructions_digest,model_provider,model_id,adapter_id,workflow_id,limits,effective_tools,initiated_by)
     SELECT $1::uuid,t.tenant_id,t.company_id,t.project_id,t.id,a.id,a.version,a.instructions_digest,
       'test','scripted','pending','agent-run-'||$1::uuid::text,'{}',a.allowed_tools,$4
     FROM tasks t JOIN agents a ON a.id=$3 WHERE t.id=$2`,
    [id, taskId, agentId, userId],
  );
  await db.su.query("UPDATE tasks SET state='running' WHERE id=$1", [taskId]);
  await db.su.query(
    `INSERT INTO run_dispatches (run_id,tenant_id,company_id,task_id,workflow_id,created_by)
    SELECT id,tenant_id,company_id,task_id,workflow_id,initiated_by FROM agent_runs WHERE id=$1`,
    [id],
  );
  return { id };
}

export type Status = 'NOT_FOUND' | 'UNREACHABLE' | 'RUNNING' | 'TERMINATED';

/** Commit the cancellation through the API while its Temporal connection is unavailable. */
export async function fenceRun(
  db: TestDatabase,
  user: ApiClient,
  headers: Record<string, string>,
  run: string,
) {
  const api = await startNative(db.runtimeUrl, { TEMPORAL_ADDRESS: '127.0.0.1:1' });
  try {
    return (
      await user.at(api.publicUrl).post(`/v1/agent-runs/${run}/cancel`, {}, headers).expect(202)
    ).body;
  } finally {
    await stopNative(api.child);
  }
}

const describing = (status: Status) =>
  temporalRpc((method) => {
    if (method !== 'DescribeWorkflowExecution') return {};
    return status === 'NOT_FOUND'
      ? { code: 5 }
      : { body: { workflowExecutionInfo: { status: status === 'RUNNING' ? 1 : 5 } } };
  });

/** Advance the next observation in this isolated test DB, then execute the normal Rust pass. */
export async function makeOutcomeDue(db: TestDatabase, runId: string) {
  await db.su.query(
    "UPDATE run_outcome_checks SET next_check_at=now(),claimed_until=null WHERE run_id=$1 AND state IN ('unknown','watching') AND last_checked_at IS NOT NULL AND (next_check_at>now() OR claimed_until>now())",
    [runId],
  );
}
export async function checkOutcome(db: TestDatabase, runId: string, status?: Status) {
  await makeOutcomeDue(db, runId);
  const mock = status && status !== 'UNREACHABLE' ? await describing(status) : undefined;
  try {
    const address = mock?.address ?? (status === 'UNREACHABLE' ? '127.0.0.1:1' : undefined);
    const pass = await runNativeJob(
      db.runtimeUrl,
      ['reconcile-run-outcomes', '0'],
      address ? { TEMPORAL_ADDRESS: address } : {},
    );
    return ['recovered', 'running', 'unknown'].find((v) => pass[v]! > 0) ?? 'skipped';
  } finally {
    await mock?.close();
  }
}
