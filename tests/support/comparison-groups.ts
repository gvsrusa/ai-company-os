import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  ComparisonGroup,
  ComparisonGroupList,
  ComparisonGroupPreview,
  InvitationCreated,
  Task,
  type ComparisonAttempt,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from './native-api.js';
import { createTestDatabase, type TestDatabase } from './db.js';
import { createTenant, type ApiClient } from './api.js';
import { seedPortfolio, type Portfolio } from './catalog.js';

/**
 * Cowork 18 test world (ADR-0246), made through the public API with real Keycloak tokens:
 *
 * - alice (owner), dave (member, reviewer of the compared tasks), bob (member, not a reviewer)
 *   and carol (auditor) in one tenant. ada and rex are AI employees with workspace tools on the
 *   scripted route; the repository has a verified connection, so the selected result can be
 *   published through the ordinary start-from-files path.
 * - `task` and `other` are ready tasks with that repository (reviewer dave).
 *
 * The API runs against a Temporal queue nobody polls, so attempts stay queued until the test
 * records what a worker would: a prepared workspace, file writes (artifact + TOOL_SUCCEEDED),
 * the terminal event and run state (`finish`), and model spend reservations (`spend`). The
 * fences are called as the API and worker call them, as `app_runtime` in the tenant's scope.
 */
export interface ComparisonWorld {
  db: TestDatabase;
  api: RustTestApi;
  alice: ApiClient;
  bob: ApiClient;
  carol: ApiClient;
  dave: ApiClient;
  p: Portfolio;
  tenant: string;
  h: Record<string, string>;
  ids: Record<string, string>;
  task: string;
  other: string;
  q: <T extends Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>;
  readyTask: (title: string) => Promise<string>;
  attemptsBody: (over?: { capA?: number; capB?: number; agentB?: string }) => {
    attempts: { agentId: string; capMicros: number }[];
  };
  preview: (who: ApiClient, task: string, body?: unknown) => Promise<ComparisonGroupPreview>;
  create: (
    who: ApiClient,
    task: string,
    body: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  /** Preview, then create with the previewed brief pin. */
  start: (
    task: string,
    over?: { capA?: number; capB?: number; clientRequestId?: string; who?: ApiClient },
  ) => ReturnType<ApiClient['post']>;
  group: (who: ApiClient, id: string) => Promise<ComparisonGroup>;
  list: (who: ApiClient, task: string) => Promise<ComparisonGroupList>;
  evidence: (
    who: ApiClient,
    g: ComparisonGroup,
    a: ComparisonAttempt,
  ) => ReturnType<ApiClient['get']>;
  select: (
    who: ApiClient,
    g: ComparisonGroup,
    a: ComparisonAttempt,
    over?: Record<string, unknown> & { revision?: number },
  ) => ReturnType<ApiClient['post']>;
  stop: (
    who: ApiClient,
    g: ComparisonGroup,
    over?: { revision?: number; reason?: string },
  ) => ReturnType<ApiClient['post']>;
  /** What a worker records for an attempt: base, writes and its end. */
  finish: (
    run: string,
    writes: [string, string][],
    end?: { state?: 'succeeded' | 'failed'; terminal?: string },
  ) => Promise<void>;
  spend: (run: string, state: 'settled' | 'held' | 'ambiguous', micros: number) => Promise<void>;
  /** A function as `app_runtime` calls it in the tenant's scope: null when it passes. */
  asRuntime: (sql: string, values: unknown[], user?: string) => Promise<string | null>;
  publish: (
    who: ApiClient,
    task: string,
    pin: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  sha: (text: string) => string;
  close: () => Promise<void>;
}

const BASE = 'a'.repeat(40);

export async function comparisonWorld(slug: string): Promise<ComparisonWorld> {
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
        allowedTools: ['workspace_read', 'workspace_write', 'workspace_list'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 10,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 600,
        maxCostMicros: 2_000_000,
      },
      ifm(0),
    )
    .expect(200);
  // A verified repository behind an active connection: a coding run needs it.
  const connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        {
          displayName: 'GitHub',
          credentialRef: `env:T_${tenant.replace(/-/g, '').toUpperCase()}_CMP_TOKEN`,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/shop' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [connection],
  );
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [ids.repo, connection],
  );
  const employee = async (s: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: s,
            name: s,
            roleTitle: 'Engineer',
            instructions: 'Change the repository as asked.',
            allowedTools: ['workspace_read', 'workspace_write', 'workspace_list'],
            modelRoutes: ['test:scripted'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  ids.ada = await employee('ada');
  ids.rex = await employee('rex');
  const readyTask = async (title: string) => {
    const t = Task.parse(
      (
        await alice
          .post(
            `/v1/projects/${p.commerceProject}/tasks`,
            {
              title,
              description: 'Round the totals to cents.',
              acceptanceCriteria: ['Totals are rounded', 'Tests pass'],
              repositoryId: ids.repo,
              reviewerUserId: ids.dave,
            },
            h,
          )
          .expect(201)
      ).body,
    );
    await alice
      .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
      .expect(200);
    return t.id;
  };
  const task = await readyTask('Round totals');
  const other = await readyTask('Format receipts');
  const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
  const attemptsBody = (over: { capA?: number; capB?: number; agentB?: string } = {}) => ({
    attempts: [
      { agentId: ids.ada!, capMicros: over.capA ?? 300_000 },
      { agentId: over.agentB ?? ids.rex!, capMicros: over.capB ?? 400_000 },
    ],
  });
  const preview = async (who: ApiClient, t: string, body: unknown = attemptsBody()) =>
    ComparisonGroupPreview.parse(
      (await who.post(`/v1/tasks/${t}/comparison-groups/preview`, body, h).expect(200)).body,
    );
  const create = (who: ApiClient, t: string, body: Record<string, unknown>) =>
    who.post(`/v1/tasks/${t}/comparison-groups`, body, h);
  const asRuntime = async (sql: string, values: unknown[], user = ids.alice!) => {
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`,
        [tenant, user],
      );
      await c.query(sql, values);
      return null;
    } catch (e) {
      return (e as Error).message;
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  };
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
    ids,
    task,
    other,
    q,
    readyTask,
    attemptsBody,
    preview,
    create,
    start: async (t, over = {}) => {
      const who = over.who ?? alice;
      const body = attemptsBody(over);
      const pv = await preview(who, t, body);
      return create(who, t, {
        clientRequestId: over.clientRequestId ?? `cmp-${randomUUID()}`,
        briefRevision: pv.brief.revision,
        briefDigest: pv.brief.digest,
        ...body,
      });
    },
    group: async (who, id) =>
      ComparisonGroup.parse((await who.get(`/v1/comparison-groups/${id}`, h).expect(200)).body),
    list: async (who, t) =>
      ComparisonGroupList.parse(
        (await who.get(`/v1/tasks/${t}/comparison-groups`, h).expect(200)).body,
      ),
    evidence: (who, g, a) => who.get(`/v1/comparison-groups/${g.id}/attempts/${a.id}/evidence`, h),
    select: (who, g, a, over = {}) => {
      const { revision, ...rest } = over;
      return who.post(
        `/v1/comparison-groups/${g.id}/selection`,
        {
          clientRequestId: `sel-${randomUUID()}`,
          attemptId: a.id,
          terminalSeq: a.output.terminal?.seq ?? 0,
          outputDigest: a.output.manifestDigest ?? `sha256:${'0'.repeat(64)}`,
          ...rest,
        },
        { ...h, 'If-Match': `"${revision ?? g.revision}"` },
      );
    },
    stop: (who, g, over = {}) =>
      who.post(`/v1/comparison-groups/${g.id}/stop`, over.reason ? { reason: over.reason } : {}, {
        ...h,
        'If-Match': `"${over.revision ?? g.revision}"`,
      }),
    finish: async (run, writes, end = {}) => {
      const company = p.company;
      const ev = (seq: number, type: string, payload: unknown) =>
        q(
          `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
          [tenant, company, run, seq, type, JSON.stringify(payload)],
        );
      await ev(2, 'WORKSPACE_PREPARED', { baseSha: BASE, defaultBranch: 'main', files: 3 });
      let seq = 3;
      for (const [path, content] of writes) {
        const bytes = Buffer.from(content, 'utf8');
        const [a] = await q<{ id: string }>(
          `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
           VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
          [tenant, company, sha(content), bytes.length, bytes, run],
        );
        await ev(seq, 'TOOL_SUCCEEDED', {
          tool: 'workspace_write',
          path,
          artifactId: a!.id,
          sha256: sha(content),
        });
        seq += 2;
      }
      await ev(seq, end.terminal ?? 'RUN_COMPLETED', { reason: 'done' });
      const state = end.state ?? 'succeeded';
      await q(
        `UPDATE agent_runs SET state = $2, ended_at = now(),
                outcome = CASE WHEN $2 = 'succeeded' THEN 'completed_unverified' END,
                failure_reason = CASE WHEN $2 = 'succeeded' THEN NULL ELSE 'stopped' END
          WHERE id = $1`,
        [run, state],
      );
    },
    spend: async (run, state, micros) => {
      const month = new Date().toISOString().slice(0, 7) + '-01';
      await q(
        `INSERT INTO project_spend_months (tenant_id, company_id, project_id, month, held_micros, calls)
         VALUES ($1,$2,$3,$4::date,0,0) ON CONFLICT DO NOTHING`,
        [tenant, p.company, p.commerceProject, month],
      );
      await q(
        `INSERT INTO model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
           agent_run_id, attempt_key, step, attempt, route, prompt_per_1k_micros, completion_per_1k_micros,
           reserved_micros, state, settled_micros, resolved_at)
         VALUES ($1,$2,$3,$4::date,'task_run',$5,$5,$6,'1',1,'test:scripted',0,0,$7,$8,
                 CASE WHEN $8 = 'settled' THEN $7::bigint END, CASE WHEN $8 <> 'held' THEN now() END)`,
        [tenant, p.company, p.commerceProject, month, run, `${run}:${randomUUID()}`, micros, state],
      );
    },
    asRuntime,
    publish: (who, t, pin) =>
      who.post(
        `/v1/tasks/${t}/runs`,
        { agentId: ids.ada, startFrom: pin },
        { ...h, 'Idempotency-Key': randomUUID() },
      ),
    sha,
    close: async () => {
      await api?.close();
      await db?.drop();
    },
  };
}
