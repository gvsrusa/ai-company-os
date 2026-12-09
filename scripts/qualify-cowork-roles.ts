/**
 * With local PostgreSQL, Keycloak, Temporal and qwen3:4b in Ollama:
 * pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/qualify-cowork-roles.ts [--out receipt.json]
 * Uses the same AICOS_*_BIN overrides as the native integration fixtures.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  Agent,
  AgentRun,
  Blueprint,
  BlueprintVersion,
  BlueprintVersionSummary,
  FolderReadResult,
  FolderRootList,
  Me,
  RunBrief,
  Task,
  TaskDetail,
  TaskFolderPin,
} from '@aicos/contracts';
import { migrateToLatest } from '@aicos/database';
import { createTestDatabase, type TestDatabase } from '../tests/support/db.js';
import { pgUrl, TEST_ENVELOPE_KEY } from '../tests/support/env.js';
import {
  createPool,
  folderWorld,
  grantPath,
  type FolderWorld,
} from '../tests/support/folder-grants.js';
import { startRustApi, stopNative } from '../tests/support/native-api.js';
import { startNativeWorkflows } from '../tests/support/native-workflows.js';
import { revisionOf, sha } from '../tests/support/role-qualification.js';

const route = 'ollama:qwen3:4b';
const ollamaUrl = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const ifMatch = (w: FolderWorld, version: number) => ({ ...w.h, 'If-Match': `"${version}"` });

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 60_000) {
  const deadline = Date.now() + ms;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${what}`);
}

async function pinnedPlan(w: FolderWorld, cleanup: AsyncDisposableStack, taskId: string) {
  const tmp = await mkdtemp(join(tmpdir(), 'qualify-cowork-'));
  cleanup.defer(() => rm(tmp, { recursive: true, force: true }));
  const root = join(tmp, 'plan');
  await mkdir(root);
  const file = join(root, 'plan.md');
  const milestone = `AUDIT-${randomUUID().slice(0, 8)}`;
  const plan = `# Launch plan\nNext milestone: ${milestone}. Reconcile the inventory.\n`;
  await writeFile(file, plan);
  const handle = randomUUID();
  const roots = join(tmp, 'roots.json');
  await writeFile(
    roots,
    JSON.stringify([{ handle, label: 'Qualification plan', path: root, generation: 1 }]),
  );
  const pool = await createPool(w, 'Plan reader');
  const child = spawn(
    process.env.AICOS_PRIVATE_WORKER_BIN ?? resolve('target/debug/aicos-private-worker'),
    [],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: tmp,
        NODE_ENV: 'test',
        WORKER_HEALTH_PORT: String(20000 + Math.floor(Math.random() * 20000)),
        PRIVATE_POOL_TOKEN: pool.token,
        PRIVATE_POOL_STATE_DIR: join(tmp, 'state'),
        PRIVATE_POOL_FOLDER_ROOTS: roots,
        AICOS_API_URL: w.api.server,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  cleanup.defer(() => stopNative(child));
  await once(child, 'spawn');
  await until('plan folder registration', async () => {
    assert(child.exitCode === null && child.signalCode === null, 'private worker exited');
    const list = await w.alice.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(200);
    return FolderRootList.parse(list.body).items.find((item) => item.rootHandle === handle);
  });
  const grant = grantPath(w.p.analyticsProject, handle);
  await w.alice.put(grant, { access: 'read' }, ifMatch(w, 0)).expect(200);
  async function read(body: object) {
    const queued = await w.dave.post(`${grant}/reads`, body, w.h).expect(202);
    const result = await until(`folder read ${queued.body.id}`, async () => {
      const r = await w.dave.get(`/v1/folder-reads/${queued.body.id}`, w.h).expect(200);
      const result = FolderReadResult.parse(r.body);
      return ['pending', 'offline'].includes(result.disposition) ? undefined : result;
    });
    return { status: queued.status, ...result };
  }
  const listing = await read({ kind: 'manifest' });
  assert.equal(listing.disposition, 'ready');
  const entry = listing.manifest?.entries.find((e) => e.name === 'plan.md');
  assert(listing.manifest && entry);
  const fromListing = { kind: 'preview', manifestId: listing.manifest.id, entryId: entry.id };
  const preview = await read(fromListing);
  assert.equal(preview.disposition, 'ready');
  assert.equal(preview.preview?.text, plan);
  assert.equal(preview.preview.digest, sha(plan));
  const created = await w.dave
    .post(
      `/v1/tasks/${taskId}/folder-pins`,
      {
        readId: preview.id,
        entryId: entry.id,
        digest: preview.preview.digest,
      },
      { ...w.h, 'Idempotency-Key': randomUUID() },
    )
    .expect(201);
  const pin = TaskFolderPin.parse(created.body);
  assert.equal(pin.taskId, taskId);
  assert.equal(pin.digest, sha(plan));
  await writeFile(file, '# Revised launch plan\nCancel the inventory audit.\n');
  const changed = await read(fromListing);
  assert.equal(changed.disposition, 'changed');
  assert.equal(changed.preview, null);
  const pinned = await read({ kind: 'pinned', pinId: pin.id });
  assert.equal(pinned.disposition, 'ready');
  assert.equal(pinned.preview?.text, plan);
  assert.equal(sha(pinned.preview.text), pin.digest);
  assert.equal(pinned.preview.digest, pin.digest);
  return {
    description: `Resume this retained plan. Name its next milestone and action.\n${pin.name} (${pin.digest})\n${pinned.preview.text}`,
    milestone,
    evidence: {
      poolId: pool.id,
      pinStatus: created.status,
      pin,
      listing,
      preview,
      changed,
      pinned,
    },
  };
}

async function createAgent(w: FolderWorld, slug: string, instructions: string, modelRoute = route) {
  const res = await w.alice
    .post(
      `/v1/companies/${w.p.company}/agents`,
      {
        slug,
        name: slug,
        roleTitle: slug,
        instructions,
        modelRoute,
        allowedTools: ['task_details'],
      },
      w.h,
    )
    .expect(201);
  return Agent.parse(res.body);
}

async function denyRoute(w: FolderWorld, db: TestDatabase, taskId: string) {
  const deniedRoute = 'ollama:unlisted';
  const agent = await createAgent(w, 'unlisted', 'Complete the task.', deniedRoute);
  const refused = await w.alice
    .post(`/v1/tasks/${taskId}/runs`, { agentId: agent.id }, w.h)
    .expect(409);
  assert.equal(
    refused.body.detail,
    `Model route ${deniedRoute} is not allowed by the company execution policy.`,
  );
  const { rows } = await db.su.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM agent_runs WHERE task_id = $1',
    [taskId],
  );
  assert.equal(rows[0]?.count, 0);
  return {
    taskId,
    agentId: agent.id,
    route: deniedRoute,
    status: refused.status,
    problem: refused.body,
    runsStarted: rows[0].count,
  };
}

async function qualify(
  w: FolderWorld,
  db: TestDatabase,
  role: 'cowork' | 'planning-with-files',
  blueprint: string,
  reviewer: string,
  cleanup: AsyncDisposableStack,
) {
  const planning = role === 'planning-with-files';
  const instructions = planning
    ? 'You are Planning with Files. Resume the supplied pinned plan. Preserve its milestone identifier and action.'
    : 'You are Cowork. Complete the governed task and report the result against its acceptance criteria.';
  const agent = await createAgent(w, role, instructions);
  const captured = await w.alice
    .post(`/v1/companies/${w.p.company}/blueprints/${blueprint}/versions`, {}, w.h)
    .expect(201);
  const summary = BlueprintVersionSummary.parse(captured.body);
  const version = BlueprintVersion.parse(
    (await w.alice.get(`/v1/blueprint-versions/${summary.id}`, w.h).expect(200)).body,
  );
  const template = version.content.agents.find((a) => a.key === `agent:${role}`);
  assert(template);
  assert.equal(template.instructions, instructions);
  assert.deepEqual(template.modelRoutes, [route]);
  const rulesDigest = sha(template.instructions);
  assert.equal(agent.instructionsDigest, rulesDigest);
  const revision = revisionOf(role, { roleKey: template.key, rules: template.instructions });
  const criterion = planning
    ? 'Name the next milestone identifier and its inventory action.'
    : 'Reply with only the combined unit count as a numeral.';
  const task = Task.parse(
    (
      await w.alice
        .post(
          `/v1/projects/${w.p.analyticsProject}/tasks`,
          {
            title: planning ? 'Resume the inventory plan' : 'Reconcile the delivery',
            description: planning
              ? 'Resume the pinned plan.'
              : 'Two shipments contain 17 and 25 units. Report the total.',
            acceptanceCriteria: [criterion],
            reviewerUserId: reviewer,
          },
          w.h,
        )
        .expect(201)
    ).body,
  );
  const path = `/v1/tasks/${task.id}`;
  const source = planning ? await pinnedPlan(w, cleanup, task.id) : undefined;
  const brief = source
    ? Task.parse(
        (
          await w.alice
            .patch(path, { description: source.description }, ifMatch(w, task.version))
            .expect(200)
        ).body,
      )
    : task;
  await w.alice
    .post(
      `${path}/transitions`,
      { to: 'ready', reason: 'Brief ready for qualification.' },
      ifMatch(w, brief.version),
    )
    .expect(200);
  const denial = planning ? undefined : await denyRoute(w, db, task.id);
  const started = await w.alice.post(`${path}/runs`, { agentId: agent.id }, w.h).expect(202);
  const queued = AgentRun.parse(started.body);
  const snapshot = RunBrief.parse(
    (await w.dave.get(`/v1/agent-runs/${queued.id}/brief`, w.h).expect(200)).body,
  );
  assert(snapshot.captured && snapshot.brief);
  assert.equal(snapshot.brief.description, brief.description);
  assert.deepEqual(snapshot.brief.acceptanceCriteria, [criterion]);
  const run = await until(
    `run ${queued.id}`,
    async () => {
      const r = AgentRun.parse(
        (await w.dave.get(`/v1/agent-runs/${queued.id}`, w.h).expect(200)).body,
      );
      return ['queued', 'running'].includes(r.state) ? undefined : r;
    },
    360_000,
  );
  assert.equal(run.state, 'succeeded', run.failureReason ?? run.state);
  assert.equal(run.agentId, agent.id);
  assert.equal(run.taskId, task.id);
  assert.equal(run.instructionsDigest, rulesDigest);
  assert.equal(run.modelProvider, 'ollama');
  assert.equal(run.adapterId, 'ollama-chat@1');
  assert.equal(`${run.modelProvider}:${run.modelId}`, route);
  assert(run.usage.promptTokens > 0 && run.usage.completionTokens > 0);
  const steps = (
    await db.su.query<{
      seq: number;
      payload: {
        route: string;
        promptTokens: number;
        completionTokens: number;
        usageReported?: boolean;
      };
    }>(
      "SELECT seq, payload FROM run_events WHERE run_id = $1 AND type = 'MODEL_COMPLETED' ORDER BY seq",
      [run.id],
    )
  ).rows;
  assert(
    steps.length > 0 &&
      steps.every(({ payload }) => payload.route === route && payload.usageReported !== false),
  );
  assert(steps.some(({ payload }) => payload.promptTokens > 0 && payload.completionTokens > 0));
  const { rows: slots } = await db.su.query(
    `SELECT r.id, r.state AS request_state, s.state, s.settled_at FROM admission_requests r
     JOIN admission_reservations s ON s.request_id = r.id WHERE r.run_id = $1 AND s.resource_kind = 'slot'`,
    [run.id],
  );
  assert.equal(slots.length, 1);
  assert.equal(slots[0]?.request_state, 'settled');
  assert.equal(slots[0]?.state, 'settled');
  assert(slots[0]?.settled_at);
  const output = run.output;
  assert(output);
  if (source) {
    assert(output.includes(source.milestone), 'Output omitted the pinned milestone');
    assert.match(output, /reconcil\w*\b.*?\binventory|inventory.*?reconcil/i);
  } else {
    assert.equal(output.trim(), '42');
  }
  const outputDigest = sha(output);
  const detail = async () => TaskDetail.parse((await w.dave.get(path, w.h).expect(200)).body);
  const review = await detail();
  assert.equal(review.reviewBasis, 'named_reviewer');
  assert.notEqual(reviewer, run.initiatedBy);
  const decision = await w.dave
    .post(
      `${path}/transitions`,
      {
        to: 'accepted',
        reviewedRunId: run.id,
        reason: `Checked "${criterion}" against recorded output ${outputDigest}.`,
      },
      ifMatch(w, review.task.version),
    )
    .expect(200);
  const accepted = await detail();
  assert.equal(accepted.task.state, 'accepted');
  assert.equal(accepted.acceptance?.acceptedBy, reviewer);
  assert.equal(accepted.acceptance.reviewedRunId, run.id);
  return {
    role,
    roleKey: template.key,
    revision,
    rulesDigest,
    outputDigest,
    blueprintVersion: summary,
    agentId: agent.id,
    task: accepted.task,
    briefCapturedAt: snapshot.capturedAt,
    runStartStatus: started.status,
    run,
    steps,
    slots,
    reviewStatus: decision.status,
    acceptance: accepted.acceptance,
    denial,
    folder: source?.evidence,
  };
}

async function exercise() {
  const cleanup = new AsyncDisposableStack();
  try {
    const db = await createTestDatabase('none');
    cleanup.defer(() => db.drop());
    await migrateToLatest(db.ownerUrl);
    const taskQueue = `qualify-cowork-${randomUUID()}`;
    const api = await startRustApi(db, {
      taskQueue,
      env: {
        TEMPORAL_NAMESPACE: 'aicos',
        TEMPORAL_LEDGER_TASK_QUEUE: `${taskQueue}-ledger-v1`,
        WORKER_POOLS_ENABLED: 'true',
        FOLDER_PREVIEW_DELIVERY: 'api-relay',
        ADMISSION_CAPACITY: '4',
        ADMISSION_HEADROOM: '1',
      },
    });
    cleanup.defer(api.close);
    cleanup.defer(
      await startNativeWorkflows(taskQueue, undefined, undefined, {
        workerDatabaseUrl: pgUrl('aicos_worker', db.name),
        envelopeKey: TEST_ENVELOPE_KEY,
        modelTransport: { ollamaUrl, allowLoopbackEndpoints: true },
      }),
    );
    const w = await folderWorld(api, 'qualify-cowork');
    const reviewer = Me.parse((await w.dave.get('/v1/me').expect(200)).body).id;
    const company = `/v1/companies/${w.p.company}`;
    await w.alice
      .put(
        `${company}/execution-policy`,
        {
          allowedTools: ['task_details'],
          allowedModelRoutes: [route],
          maxSteps: 4,
          maxToolCalls: 3,
          maxTotalTokens: 32000,
          maxDurationSeconds: 300,
          routing: 'ordered',
        },
        ifMatch(w, 0),
      )
      .expect(200);
    const blueprint = Blueprint.parse(
      (await w.alice.post(`${company}/blueprints`, { name: 'Role qualification' }, w.h).expect(201))
        .body,
    );
    const cowork = await qualify(w, db, 'cowork', blueprint.id, reviewer, cleanup);
    const planning = await qualify(w, db, 'planning-with-files', blueprint.id, reviewer, cleanup);
    const { rows } = await db.su.query<{ leaked: number }>(
      "SELECT count(*)::int AS leaked FROM admission_reservations WHERE resource_kind = 'slot' AND state <> 'settled'",
    );
    assert.equal(rows[0]?.leaked, 0);
    assert(cowork.denial && planning.folder);
    return {
      recordedAt: new Date().toISOString(),
      tenantId: w.tenant,
      companyId: w.p.company,
      operations: {
        'providers:model.qualified-route': {
          route,
          callRunIds: [cowork.run.id, planning.run.id],
          denial: cowork.denial,
          leakedSlots: rows[0].leaked,
        },
        'tools:governed-task': {
          taskId: cowork.task.id,
          transitionId: cowork.acceptance.transitionId,
        },
        'tools:pinned-file-plan': { taskId: planning.task.id, pinId: planning.folder.pin.id },
      },
      roles: [cowork, planning],
    };
  } finally {
    await cleanup.disposeAsync();
  }
}

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const receipt = JSON.stringify(await exercise(), null, 2) + '\n';
if (values.out !== undefined) await writeFile(values.out, receipt);
process.stdout.write(receipt);
