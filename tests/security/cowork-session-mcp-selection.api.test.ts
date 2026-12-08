import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkSessionCreated,
  ExecutionPolicy,
  SessionMcpSelectionView,
  Task,
  TurnCreated,
  TurnPreview,
  type SessionMcpSelectionView as View,
} from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';

/**
 * Cowork 07d (ADR-0224 addendum) security: who may read and narrow a session's MCP tools and end
 * its configuration, and what the database itself refuses. Real PostgreSQL (RLS as app_runtime
 * and aicos_worker), real Keycloak tokens. alice owns the sessions; dave is a member
 * (participant, then manager); carol is an auditor; bob belongs to another tenant. The superuser
 * only marks a task ready, suspends a membership and asserts immutability.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let agent: string;
const ids: Record<string, string> = {};

const sel = (sid: string, a = agent) => `/v1/cowork-sessions/${sid}/mcp-selection/${a}`;
const cleanup = (sid: string) => `/v1/cowork-sessions/${sid}/mcp-cleanup`;
const read = async (who: FolderWorld['alice'], sid: string) =>
  SessionMcpSelectionView.parse((await who.get(sel(sid), w.h).expect(200)).body);
const narrow = (who: FolderWorld['alice'], v: View, tools: string[] = [], h = w.h) =>
  who.put(
    sel(v.sessionId),
    { mode: 'explicit', tools, basis: v.basis },
    { ...h, 'If-Match': `"${v.version}"` },
  );
const session = async (title: string) =>
  CoworkSessionCreated.parse(
    (
      await w.alice
        .post(
          `/v1/projects/${w.p.commerceProject}/cowork-sessions`,
          { title, clientSessionId: randomUUID() },
          w.h,
        )
        .expect(201)
    ).body,
  ).session.id;
const share = (sid: string, user: string, canManage: boolean, version: number) =>
  w.alice
    .put(
      `/v1/cowork-sessions/${sid}/participants/${user}`,
      { canManage },
      { ...w.h, 'If-Match': `"${version}"` },
    )
    .expect(200);
const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    w.tenant,
    state,
  ]);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  w = await folderWorld(api, 'session-mcp-sec');
  for (const [k, who] of [
    ['alice', w.alice],
    ['dave', w.dave],
    ['carol', w.carol],
  ] as const)
    ids[k] = (await who.get('/v1/me').expect(200)).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await w.alice.get(`/v1/companies/${w.p.company}/execution-policy`, w.h).expect(200)).body,
  );
  await w.alice
    .put(
      `/v1/companies/${w.p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...w.h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  agent = (
    await w.alice
      .post(
        `/v1/companies/${w.p.company}/agents`,
        {
          slug: 'ada',
          name: 'Ada',
          roleTitle: 'Engineer',
          instructions: 'Work.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        w.h,
      )
      .expect(201)
  ).body.id as string;
  ids.s = await session('Shared research');
  ids.t = await session('Private research');
  await share(ids.s, ids.dave!, false, 0);
  await share(ids.s, ids.carol!, true, 1);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork 07d security: reading', () => {
  it('requires a role on the session in the caller’s tenant', async () => {
    // Another tenant: not found under its own tenant or ours (nothing is disclosed).
    expect((await w.bob.get(sel(ids.s!), w.bh)).status).toBe(404);
    expect((await w.bob.get(sel(ids.s!), w.h)).status).toBe(404);
    expect((await w.bob.get(cleanup(ids.s!), w.bh)).status).toBe(404);
    // Same tenant, no role on the session: it does not exist for dave.
    expect((await w.dave.get(sel(ids.t!), w.h)).status).toBe(404);
    expect((await w.dave.get(cleanup(ids.t!), w.h)).status).toBe(404);
    // Participant and auditor-manager can read.
    expect((await read(w.dave, ids.s!)).role).toBe('participant');
    const c = await read(w.carol, ids.s!);
    expect(c.role).toBe('manager');
    expect(c.canEdit).toBe(false);
    // An employee of no company of this session (or none at all) is not found.
    expect((await w.alice.get(sel(ids.s!, randomUUID()), w.h)).status).toBe(404);
    expect((await w.alice.get(sel(ids.s!, 'not-a-uuid'), w.h)).status).toBe(400);
  });

  it('a suspended member reads nothing', async () => {
    await suspend(ids.dave!, 'suspended');
    try {
      expect([403, 404]).toContain((await w.dave.get(sel(ids.s!), w.h)).status);
      expect([403, 404]).toContain((await w.dave.post(cleanup(ids.s!), {}, w.h)).status);
    } finally {
      await suspend(ids.dave!, 'active');
    }
  });
});

describe('Cowork 07d security: changing and ending', () => {
  it('only an owner or a manager with run authority narrows', async () => {
    const v = await read(w.dave, ids.s!);
    expect(v.canEdit).toBe(false);
    expect((await narrow(w.dave, v)).status).toBe(403);
    // carol manages the session but an auditor has no run authority.
    expect((await narrow(w.carol, await read(w.carol, ids.s!))).status).toBe(403);
    expect((await w.carol.post(cleanup(ids.s!), {}, w.h)).status).toBe(403);
    expect((await w.dave.post(cleanup(ids.s!), {}, w.h)).status).toBe(403);
    // Another tenant cannot write at all.
    expect((await narrow(w.bob, v, [], w.bh)).status).toBe(404);
    expect((await narrow(w.bob, v, [], w.h)).status).toBe(404);
    expect((await read(w.alice, ids.s!)).selection.revision).toBe(0);
  });

  it('a manager narrows; removal between review and effect refuses', async () => {
    const s = (await w.alice.get(`/v1/cowork-sessions/${ids.s}/sharing`, w.h).expect(200)).body as {
      metadataRevision: number;
    };
    await share(ids.s!, ids.dave!, true, s.metadataRevision);
    const v = await read(w.dave, ids.s!);
    expect(v.canEdit).toBe(true);
    const r = await narrow(w.dave, v);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(SessionMcpSelectionView.parse(r.body).selection.updatedBy).toBe(ids.dave);
    // dave reviews again, then loses the session before confirming.
    const again = await read(w.dave, ids.s!);
    const m = (await w.alice.get(`/v1/cowork-sessions/${ids.s}/sharing`, w.h).expect(200)).body as {
      metadataRevision: number;
    };
    await w.alice
      .delete(`/v1/cowork-sessions/${ids.s}/participants/${ids.dave}`, {
        ...w.h,
        'If-Match': `"${m.metadataRevision}"`,
      })
      .expect((res) => expect([200, 204]).toContain(res.status));
    expect((await narrow(w.dave, again, [])).status).toBe(404);
    expect((await read(w.alice, ids.s!)).selection.revision).toBe(1);
  });

  it('refuses unknown fields, caller-supplied identity and a missing precondition', async () => {
    const v = await read(w.alice, ids.t!);
    const extra = await w.alice.put(
      sel(ids.t!),
      { mode: 'explicit', tools: [], basis: v.basis, tenantId: w.tenant },
      { ...w.h, 'If-Match': '"0"' },
    );
    expect(extra.status).toBe(400);
    const none = await w.alice.put(
      sel(ids.t!),
      { mode: 'explicit', tools: [], basis: v.basis },
      w.h,
    );
    expect(none.status).toBe(428);
    expect((await w.alice.post(cleanup(ids.t!), { endedBy: ids.dave }, w.h)).status).toBe(400);
  });
});

describe('Cowork 07d security: the database', () => {
  it('RLS refuses writes without a managing role and hides other tenants', async () => {
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.dave, tenantId: w.tenant }, (c) =>
        c.query(
          `INSERT INTO cowork_session_mcp_selections
             (tenant_id, company_id, session_id, agent_id, mode, tools, revision, generation,
              selection_digest, basis, updated_by)
           VALUES ($1,$2,$3,$4,'explicit','{}',1,1,$5,'{}',$6)`,
          [w.tenant, w.p.company, ids.t, agent, `sha256:${'0'.repeat(64)}`, ids.dave],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    // alice in a tenant she does not act for sees nothing.
    const other = await asRuntime(
      db.runtimeUrl,
      { userId: ids.alice, tenantId: randomUUID() },
      (c) => c.query(`SELECT 1 FROM cowork_session_mcp_selections`),
    );
    expect(other.rowCount).toBe(0);
    // No grant lets the runtime rewrite an end or what a receipt configured.
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: w.tenant }, (c) =>
        c.query(`UPDATE cowork_session_mcp_ends SET ended_by = ended_by`),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: w.tenant }, (c) =>
        c.query(`UPDATE cowork_session_mcp_backend_receipts SET configuration = '{}'`),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('a fenced receipt is immutable and the end is final', async () => {
    const v = await read(w.alice, ids.t!);
    await narrow(w.alice, v, []).expect(200);
    await w.alice.post(cleanup(ids.t!), {}, w.h).expect(201);
    await expect(
      db.su.query(
        `UPDATE cowork_session_mcp_backend_receipts SET fenced_at = NULL WHERE session_id = $1`,
        [ids.t],
      ),
    ).rejects.toThrow(/immutable once fenced/);
    await expect(
      db.su.query(`UPDATE cowork_session_mcp_ends SET ended_at = now() WHERE session_id = $1`, [
        ids.t,
      ]),
    ).rejects.toThrow(/append-only/);
    // The runtime cannot slip a selection in after the end, even as the owner.
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: w.tenant }, (c) =>
        c.query(
          `UPDATE cowork_session_mcp_selections SET revision = revision + 1,
                  generation = generation + 1, updated_by = $2 WHERE session_id = $1`,
          [ids.t, ids.alice],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('the execution worker sees only the session of its own run’s turn', async () => {
    const t = Task.parse(
      (
        await w.alice
          .post(`/v1/projects/${w.p.commerceProject}/tasks`, { title: 'Read it' }, w.h)
          .expect(201)
      ).body,
    );
    await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t.id]);
    const sid = await session('Worker scope');
    const command = { name: 'run', taskId: t.id, agentId: agent };
    const pv = TurnPreview.parse(
      (await w.alice.post(`/v1/cowork-sessions/${sid}/turns/preview`, { command }, w.h).expect(200))
        .body,
    );
    const turn = TurnCreated.parse(
      (
        await w.alice
          .post(
            `/v1/cowork-sessions/${sid}/turns`,
            {
              clientSendId: randomUUID(),
              expectedRevision: pv.sessionRevision,
              body: 'Go',
              command,
              effectDigest: pv.effectDigest,
            },
            w.h,
          )
          .expect(201)
      ).body,
    ).turn;
    const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.tenant_id',$1,true),set_config('app.run_id',$2,true),
                set_config('app.spend_ledger','1',true)`,
        [w.tenant, turn.runId],
      );
      // Sessions s and t hold selections; this run's session holds none.
      expect((await c.query(`SELECT session_id FROM cowork_session_mcp_selections`)).rowCount).toBe(
        0,
      );
      expect((await c.query(`SELECT 1 FROM cowork_session_mcp_ends`)).rowCount).toBe(0);
      expect((await c.query(`SELECT session_id::text s FROM cowork_session_turns`)).rows).toEqual([
        { s: sid },
      ]);
      await expect(
        c.query(
          `INSERT INTO cowork_session_mcp_ends (tenant_id, company_id, session_id, ended_by)
                 VALUES ($1,$2,$3,$4)`,
          [w.tenant, w.p.company, sid, ids.alice],
        ),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  });
});
