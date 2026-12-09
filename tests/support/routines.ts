import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  InvitationCreated,
  OneShotRoutine,
  OneShotRoutinePreview,
  type OneShotRoutineTerms,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from './db.js';
import { runNativeJob, startRustApi, type RustTestApi } from './native-api.js';
import { createTenant, type ApiClient } from './api.js';
import { seedPortfolio, type Portfolio } from './catalog.js';

/**
 * Cowork 19a test world (ADR-0231): one company with an execution policy, one employee on the
 * scripted route and four real Keycloak principals: alice (owner), dave (member), carol
 * (auditor) and bob (owner of another tenant). No worker listens on the task queue, so a fired
 * run stays queued or admitted. The scheduler is the real `aicos-api fire-routines` job.
 *
 * Time is arranged, not waited for: `shift` moves a routine's creation, due instant and expiry
 * (and its occurrence's due instant) back by the same amount, bypassing only the immutability
 * triggers (session_replication_role = replica); every CHECK still holds.
 */
export interface RoutineWorld {
  db: TestDatabase;
  api: RustTestApi;
  alice: ApiClient;
  dave: ApiClient;
  carol: ApiClient;
  bob: ApiClient;
  tenant: string;
  h: Record<string, string>;
  p: Portfolio;
  agent: string;
  ids: Record<string, string>;
  taskQueue: string;
  q: <T extends Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>;
  arrange: (sql: string, values?: unknown[]) => Promise<void>;
  terms: (over?: Partial<OneShotRoutineTerms>) => OneShotRoutineTerms;
  preview: (who: ApiClient, over?: Partial<OneShotRoutineTerms>) => Promise<OneShotRoutinePreview>;
  approve: (
    who: ApiClient,
    over?: Partial<OneShotRoutineTerms>,
    headers?: Record<string, string>,
  ) => Promise<OneShotRoutine>;
  read: (who: ApiClient, id: string) => Promise<OneShotRoutine>;
  shift: (routine: string, minutes: number) => Promise<void>;
  fire: (env?: Record<string, string>) => Promise<Record<string, number>>;
  close: () => Promise<void>;
}

/** `YYYY-MM-DDTHH:MM` of a UTC instant (the wall clock in zone UTC). */
export const utcMinute = (d: Date) => d.toISOString().slice(0, 16);

export async function routineWorld(slug: string): Promise<RoutineWorld> {
  const db = await createTestDatabase();
  const taskQueue = `${slug}-idle-${randomUUID()}`;
  const api = await startRustApi(db, { taskQueue });
  const alice = await api.as('alice@alpha.test');
  const dave = await api.as('dave@alpha.test');
  const carol = await api.as('carol@alpha.test');
  const bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, slug);
  const h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  const ids: Record<string, string> = {};
  for (const [name, who] of Object.entries({ alice, dave, carol, bob }))
    ids[name] = (await who.get('/v1/me').expect(200)).body.id as string;
  const p = await seedPortfolio(alice, tenant);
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
        maxCostMicros: 2_000_000,
      },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  const agent = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'digest',
          name: 'Digest writer',
          roleTitle: 'Analyst',
          instructions: 'Write the digest.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
    (await db.su.query(text, values)).rows as T[];
  const arrangeTransaction = async (update: (client: pg.Client) => Promise<void>) => {
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await update(c);
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      await c.end();
    }
  };
  const arrange = (sql: string, values: unknown[] = []) =>
    arrangeTransaction(async (c) => {
      await c.query(sql, values);
    });
  const terms = (over: Partial<OneShotRoutineTerms> = {}): OneShotRoutineTerms => {
    const due = new Date(Date.now() + 3 * 60_000);
    return {
      projectId: p.commerceProject,
      agentId: agent,
      title: 'Morning digest',
      instruction: 'Summarize what changed in the commerce project since yesterday.',
      localTime: utcMinute(due),
      timeZone: 'UTC',
      expiresAt: new Date(due.getTime() + 60 * 60_000).toISOString(),
      ...over,
    };
  };
  const base = `/v1/companies/${p.company}/routines`;
  const preview = async (who: ApiClient, over: Partial<OneShotRoutineTerms> = {}) =>
    OneShotRoutinePreview.parse(
      (await who.post(`${base}/preview`, terms(over), h).expect(200)).body,
    );
  const approve = async (
    who: ApiClient,
    over: Partial<OneShotRoutineTerms> = {},
    headers: Record<string, string> = {},
  ) => {
    const t = terms(over);
    const shown = OneShotRoutinePreview.parse(
      (await who.post(`${base}/preview`, t, h).expect(200)).body,
    );
    const res = await who.post(base, { ...t, previewBasis: shown.basis }, { ...h, ...headers });
    if (res.status !== 201) throw new Error(`approve: ${res.status} ${JSON.stringify(res.body)}`);
    return OneShotRoutine.parse(res.body);
  };
  const read = async (who: ApiClient, id: string) =>
    OneShotRoutine.parse((await who.get(`/v1/routines/${id}`, h).expect(200)).body);
  const shift = (routine: string, minutes: number) =>
    arrangeTransaction(async (c) => {
      const values = [routine, minutes];
      await c.query(
        `UPDATE routines SET created_at = created_at - make_interval(mins => $2),
                due_at = due_at - make_interval(mins => $2),
                expires_at = expires_at - make_interval(mins => $2)
          WHERE id = $1`,
        values,
      );
      await c.query(
        `UPDATE routine_revisions SET anchor_at = anchor_at - make_interval(mins => $2),
                created_at = created_at - make_interval(mins => $2)
          WHERE routine_id = $1`,
        values,
      );
      await c.query(
        `UPDATE routine_schedules SET cursor_at = cursor_at - make_interval(mins => $2)
          WHERE routine_id = $1`,
        values,
      );
      // Vacate each due instant before moving another occurrence into it.
      const order = minutes >= 0 ? 'ASC' : 'DESC';
      const occurrences = await c.query<{ id: string }>(
        `SELECT id FROM routine_occurrences WHERE routine_id = $1 ORDER BY due_at ${order}, id FOR UPDATE`,
        [routine],
      );
      for (const { id } of occurrences.rows) {
        await c.query(
          `UPDATE routine_occurrences SET due_at = due_at - make_interval(mins => $2),
                  created_at = created_at - make_interval(mins => $2)
            WHERE id = $1`,
          [id, minutes],
        );
      }
    });
  /** One scheduler pass; a pass that could not decide an occurrence fails the test. */
  const fire = async (env: Record<string, string> = {}) => {
    const report = (await runNativeJob(db.runtimeUrl, 'fire-routines', {
      TEMPORAL_TASK_QUEUE: taskQueue,
      NODE_ENV: 'test',
      ...env,
    })) as Record<string, unknown>;
    if (report.failed) throw new Error(`fire-routines: ${JSON.stringify(report.failures)}`);
    return report as Record<string, number>;
  };
  return {
    db,
    api,
    alice,
    dave,
    carol,
    bob,
    tenant,
    h,
    p,
    agent,
    ids,
    taskQueue,
    q,
    arrange,
    terms,
    preview,
    approve,
    read,
    shift,
    fire,
    close: async () => {
      await api.close();
      await db.drop();
    },
  };
}
