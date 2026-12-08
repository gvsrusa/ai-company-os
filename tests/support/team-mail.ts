import { createHash, randomUUID } from 'node:crypto';
import {
  AgentRun,
  InvitationCreated,
  Objective,
  Project,
  Task,
  TeamMailMailbox,
  TeamMailMessage,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from './native-api.js';
import { createTestDatabase, type TestDatabase } from './db.js';
import { createTenant, type ApiClient } from './api.js';
import { seedPortfolio, type Portfolio } from './catalog.js';
import { appliedPlan } from './team-board.js';

/**
 * Cowork 17a test world (ADR-0230): one applied plan whose assignments are steered by different
 * people, made through the public API with real Keycloak tokens. What only a worker produces is
 * arranged directly: a run's artifact and the TOOL_SUCCEEDED event that recorded the write.
 *
 * - `schema` (sender): reviewer alice (owner), held by ada; one run with a written file.
 * - `api` and `feed`: both held by ada (the same employee); api reviewed by dave (member), feed
 *   by bob (member) — siblings with separate mailboxes.
 * - `closed`: cancelled; `orphan`: held by nobody (both reviewed by dave).
 * - carol is an auditor who reads the board but steers nothing.
 */
export interface TeamMailWorld {
  db: TestDatabase;
  api: RustTestApi;
  alice: ApiClient;
  bob: ApiClient;
  carol: ApiClient;
  dave: ApiClient;
  p: Portfolio;
  tenant: string;
  h: Record<string, string>;
  objective: string;
  draftId: string;
  tasks: Record<string, string>;
  ids: Record<string, string>;
  /** The schema run's written file: artifact id, run, event seq, path, digest, bytes. */
  file: { artifact: string; run: string; seq: number; path: string; digest: string; text: string };
  q: <T extends Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>;
  url: string;
  send: (who: ApiClient, body: Record<string, unknown>) => ReturnType<ApiClient['post']>;
  mailbox: (who: ApiClient, assignment?: string) => Promise<TeamMailMailbox>;
  message: (who: ApiClient, id: string) => Promise<TeamMailMessage>;
  close: () => Promise<void>;
}

export async function teamMailWorld(slug: string): Promise<TeamMailWorld> {
  const db = await createTestDatabase();
  const api = await startRustApi(db, { taskQueue: `${slug}-idle-${randomUUID()}` });
  const alice = await api.as('alice@alpha.test');
  const bob = await api.as('bob@beta.test');
  const carol = await api.as('carol@alpha.test');
  const dave = await api.as('dave@alpha.test');
  const tenant = await createTenant(alice, slug);
  const h = { 'X-Tenant-Id': tenant };
  const ids: Record<string, string> = {};
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
    [bob, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [name, who] of Object.entries({ alice, bob, carol, dave }))
    ids[name] = (await who.get('/v1/me').expect(200)).body.id as string;
  const p = await seedPortfolio(alice, tenant);
  const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
    (await db.su.query(text, values)).rows as T[];
  const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      ifm(0),
    )
    .expect(200);
  const employee = async (s: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: s,
            name: s,
            roleTitle: 'Engineer',
            instructions: 'Do the task.',
            allowedTools: ['task_details'],
            modelRoutes: ['test:scripted'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  ids.ada = await employee('ada');
  ids.rex = await employee('rex');
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/shop' },
        h,
      )
      .expect(201)
  ).body.id as string;
  const objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship the API' }, h)
        .expect(201)
    ).body,
  ).id;
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(`/v1/projects/${p.commerceProject}`, { objectiveId: objective }, ifm(commerce.version))
    .expect(200);
  const plan = await appliedPlan(db, alice, h, {
    tenant,
    company: p.company,
    objective,
    project: p.commerceProject,
    planner: ids.ada,
    by: ids.alice,
    tasks: [
      { key: 'schema', title: 'Design the schema' },
      { key: 'api', title: 'Build the API' },
      { key: 'feed', title: 'Consume the feed' },
      { key: 'closed', title: 'Dropped work' },
      { key: 'orphan', title: 'Unheld work' },
    ],
  });
  const tasks = plan.tasks;
  const task = async (id: string) =>
    Task.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body.task);
  for (const [key, reviewer] of [
    ['schema', ids.alice],
    ['api', ids.dave],
    ['feed', ids.bob],
    ['closed', ids.dave],
    ['orphan', ids.dave],
  ] as const)
    await alice
      .patch(
        `/v1/tasks/${tasks[key]}`,
        { reviewerUserId: reviewer },
        ifm((await task(tasks[key]!)).version),
      )
      .expect(200);
  for (const key of ['api', 'feed', 'closed'])
    await q(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [tasks[key], ids.ada]);
  await alice
    .post(
      `/v1/tasks/${tasks.closed}/transitions`,
      { to: 'cancelled', reason: 'Dropped' },
      ifm((await task(tasks.closed!)).version),
    )
    .expect(200);
  // The schema assignment's run, queued through the API on a queue nobody polls.
  const schema = tasks.schema!;
  await alice
    .patch(`/v1/tasks/${schema}`, { repositoryId: ids.repo }, ifm((await task(schema)).version))
    .expect(200);
  await alice
    .post(
      `/v1/tasks/${schema}/transitions`,
      { to: 'ready', reason: 'go' },
      ifm((await task(schema)).version),
    )
    .expect(200);
  const run = AgentRun.parse(
    (
      await alice
        .post(
          `/v1/tasks/${schema}/runs`,
          { agentId: ids.ada },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  );
  // The worker's write, arranged as it records it: the artifact and its TOOL_SUCCEEDED event.
  const text = 'CREATE TABLE orders (id uuid PRIMARY KEY);\n';
  const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
  const artifact = (
    await q<{ id: string }>(
      `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
       VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
      [tenant, p.company, digest, Buffer.byteLength(text), Buffer.from(text), run.id],
    )
  )[0]!.id;
  const path = 'db/schema-private.sql';
  const seq = 1000;
  await q(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     VALUES ($1,$2,$3,$4,'TOOL_SUCCEEDED',$5)`,
    [
      tenant,
      p.company,
      run.id,
      seq,
      JSON.stringify({ tool: 'workspace_write', path, sha256: digest, artifactId: artifact }),
    ],
  );
  const url = `/v1/objectives/${objective}/team-mail`;
  return {
    db,
    api,
    alice,
    bob,
    carol,
    dave,
    p,
    tenant,
    h,
    objective,
    draftId: plan.draftId,
    tasks,
    ids,
    file: { artifact, run: run.id, seq, path, digest, text },
    q,
    url,
    send: (who, body) => who.post(url, { draftId: plan.draftId, ...body }, h),
    mailbox: async (who, assignment) =>
      TeamMailMailbox.parse(
        (await who.get(`${url}${assignment ? `?assignment=${assignment}` : ''}`, h).expect(200))
          .body,
      ),
    message: async (who, id) =>
      TeamMailMessage.parse((await who.get(`/v1/team-mail/${id}`, h).expect(200)).body),
    close: async () => {
      await api?.close();
      await db?.drop();
    },
  };
}
