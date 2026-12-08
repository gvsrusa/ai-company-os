import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkSessionCreated,
  ExecutionPolicy,
  FolderReadLease,
  FolderReadResult,
  Task,
  TurnActions,
  TurnCreated,
  TurnDetail,
  TurnEventPage,
  TurnPreview,
  type TurnCommand,
  type TurnPinInput,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import {
  createPool,
  enrollInstallation,
  folderWorld,
  grantPath,
  installationCalls,
  type FolderWorld,
} from '../support/folder-grants.js';

/**
 * Cowork 14c (ADR-0237) security: who may see, review and confirm a governed turn and read its
 * events. Real PostgreSQL (RLS as app_runtime), Keycloak tokens, Temporal (no worker listens, so
 * dispatched runs stay queued) and a real enrolled installation that lists a granted folder for
 * file pins. The superuser only marks tasks ready and suspends a membership.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let inst: { id: string; token: string };
let agent: string;
const handle = randomUUID();
const ids: Record<string, string> = {};

const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    w.tenant,
    state,
  ]);
const turns = (sid: string) => `/v1/cowork-sessions/${sid}/turns`;
const preview = (who = w.alice, sid = ids.a!, command: TurnCommand, pins?: TurnPinInput[]) =>
  who.post(`${turns(sid)}/preview`, { command, ...(pins ? { pins } : {}) }, w.h);
const reviewed = async (
  who = w.alice,
  sid = ids.a!,
  command: TurnCommand,
  pins?: TurnPinInput[],
) => {
  const r = await preview(who, sid, command, pins);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return TurnPreview.parse(r.body);
};
const confirm = (who: typeof w.alice, sid: string, v: TurnPreview, extra: object = {}) =>
  who.post(
    turns(sid),
    {
      clientSendId: randomUUID(),
      expectedRevision: v.sessionRevision,
      body: 'Go ahead.',
      command: {
        name: 'run',
        taskId: v.effect.scope.taskId,
        agentId: v.effect.scope.agentId,
        ...(v.effect.plan ? { planDraftId: v.effect.plan.planDraftId } : {}),
      },
      pins: v.pins.map(({ rootHandle, manifestId, entryId }) => ({
        rootHandle,
        manifestId,
        entryId,
      })),
      effectDigest: v.effectDigest,
      ...extra,
    },
    w.h,
  );
const readyTask = async (project: string, title: string) => {
  const t = Task.parse(
    (await w.alice.post(`/v1/projects/${project}/tasks`, { title }, w.h).expect(201)).body,
  );
  await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t.id]);
  return t.id;
};
const run = (task: string): TurnCommand => ({ name: 'run', taskId: task, agentId: agent });

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, {
    env: {
      WORKER_POOLS_ENABLED: 'true',
      FOLDER_PREVIEW_DELIVERY: 'api-relay',
      POOL_HEARTBEAT_LIMIT_PER_MIN: '5000',
      POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000',
    },
  });
  w = await folderWorld(api, 'turn-sec');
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
  // Session A (analytics) shared with dave (participant) and carol (auditor, participant).
  ids.a = CoworkSessionCreated.parse(
    (
      await w.alice
        .post(
          `/v1/projects/${w.p.analyticsProject}/cowork-sessions`,
          { title: 'Funnel', clientSessionId: randomUUID() },
          w.h,
        )
        .expect(201)
    ).body,
  ).session.id;
  ids.b = CoworkSessionCreated.parse(
    (
      await w.alice
        .post(
          `/v1/projects/${w.p.commerceProject}/cowork-sessions`,
          { title: 'Exports', clientSessionId: randomUUID() },
          w.h,
        )
        .expect(201)
    ).body,
  ).session.id;
  let rev = 0;
  for (const u of [ids.dave, ids.carol])
    await w.alice
      .put(
        `/v1/cowork-sessions/${ids.a}/participants/${u}`,
        { canManage: false },
        { ...w.h, 'If-Match': `"${rev++}"` },
      )
      .expect(200);
  ids.taskA = await readyTask(w.p.analyticsProject, 'Summarize the funnel');
  ids.taskA2 = await readyTask(w.p.analyticsProject, 'Chart the drop-off');
  ids.taskA3 = await readyTask(w.p.analyticsProject, 'Explain the spike');
  ids.taskB = await readyTask(w.p.commerceProject, 'Rank markets');
  // A real listing of a granted folder, for file pins.
  const pool = await createPool(w, 'folders');
  inst = await enrollInstallation(api, pool.token);
  await installationCalls(api, inst.token, inst.id).register(handle).expect(201);
  await w.alice
    .put(grantPath(w.p.analyticsProject, handle), { access: 'read' }, { ...w.h, 'If-Match': '"0"' })
    .expect(200);
  const m = await w.dave
    .post(`${grantPath(w.p.analyticsProject, handle)}/reads`, { kind: 'manifest' }, w.h)
    .expect(202);
  const lease = FolderReadLease.parse(
    (await installationCalls(api, inst.token, inst.id).lease().expect(200)).body,
  );
  await installationCalls(api, inst.token, inst.id)
    .result(lease.readId, lease.leaseId, {
      directory: '',
      truncated: false,
      entries: [
        { name: 'notes.txt', kind: 'file', sizeBytes: 12 },
        { name: 'docs', kind: 'directory', sizeBytes: null },
      ],
    })
    .expect(204);
  const listing = FolderReadResult.parse(
    (await w.dave.get(`/v1/folder-reads/${m.body.id}`, w.h).expect(200)).body,
  );
  ids.manifest = listing.manifest!.id;
  ids.file = listing.manifest!.entries.find((e) => e.name === 'notes.txt')!.id;
  ids.dir = listing.manifest!.entries.find((e) => e.name === 'docs')!.id;
  // One recorded turn in A, by alice.
  const v = await reviewed(w.alice, ids.a, run(ids.taskA));
  const r = await confirm(w.alice, ids.a, v);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  ids.turn = TurnCreated.parse(r.body).turn.id;
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork 14c: who can see a turn', () => {
  it('refuses anonymous callers and another tenant, revealing nothing', async () => {
    await api.anon.get(`/v1/cowork-sessions/${ids.a}/turn-actions`, w.h).expect(401);
    await api.anon.get(`${turns(ids.a!)}/${ids.turn}`, w.h).expect(401);
    for (const h of [w.bh, w.h]) {
      await w.bob.get(`/v1/cowork-sessions/${ids.a}/turn-actions`, h).expect(404);
      await w.bob.get(turns(ids.a!), h).expect(404);
      await w.bob.get(`${turns(ids.a!)}/${ids.turn}`, h).expect(404);
      await w.bob.get(`${turns(ids.a!)}/${ids.turn}/events`, h).expect(404);
      expect(
        (await w.bob.post(`${turns(ids.a!)}/preview`, { command: run(ids.taskA!) }, h)).status,
      ).toBe(404);
    }
  });

  it('hides a session’s turns from members who are not in it and from other sessions', async () => {
    // dave is in A but not in B (alice's own).
    await w.dave.get(turns(ids.b!), w.h).expect(404);
    await w.dave.get(`/v1/cowork-sessions/${ids.b}/turn-actions`, w.h).expect(404);
    // A's turn under B's address is not found, even for its owner.
    await w.alice.get(`${turns(ids.b!)}/${ids.turn}`, w.h).expect(404);
    await w.alice.get(`${turns(ids.b!)}/${ids.turn}/events`, w.h).expect(404);
    await w.alice.get(`${turns(ids.a!)}/${randomUUID()}`, w.h).expect(404);
    await w.alice.get(`${turns(ids.a!)}/not-a-uuid`, w.h).expect(400);
  });

  it('lets an auditor participant read but never review or start work', async () => {
    const a = TurnActions.parse(
      (await w.carol.get(`/v1/cowork-sessions/${ids.a}/turn-actions`, w.h).expect(200)).body,
    );
    expect(a.actions[0]).toMatchObject({ eligible: false });
    expect(a.actions[0]!.reason).toMatch(/owner, admin or member/);
    expect(a.suggestions).toEqual([]);
    TurnDetail.parse((await w.carol.get(`${turns(ids.a!)}/${ids.turn}`, w.h).expect(200)).body);
    TurnEventPage.parse(
      (await w.carol.get(`${turns(ids.a!)}/${ids.turn}/events`, w.h).expect(200)).body,
    );
    expect((await preview(w.carol, ids.a, run(ids.taskA2!))).status).toBe(403);
    const v = await reviewed(w.alice, ids.a, run(ids.taskA2!));
    const r = await confirm(w.carol, ids.a!, v);
    expect(r.status).toBe(403);
    expect(
      (await db.su.query(`SELECT count(*) n FROM agent_runs WHERE task_id = $1`, [ids.taskA2]))
        .rows[0].n,
    ).toBe('0');
  });

  it('cuts a suspended member off every read and write', async () => {
    await suspend(ids.dave!, 'suspended');
    try {
      for (const path of [
        `/v1/cowork-sessions/${ids.a}/turn-actions`,
        `${turns(ids.a!)}/${ids.turn}`,
        `${turns(ids.a!)}/${ids.turn}/events`,
      ]) {
        const r = await w.dave.get(path, w.h);
        expect([403, 404]).toContain(r.status);
      }
      expect([403, 404]).toContain((await preview(w.dave, ids.a, run(ids.taskA2!))).status);
    } finally {
      await suspend(ids.dave!, 'active');
    }
  });
});

describe('Cowork 14c: what a turn may name', () => {
  it('refuses records outside the session’s project or company, and malformed commands', async () => {
    const other = await preview(w.alice, ids.a, run(ids.taskB!));
    expect(other.status).toBe(400);
    expect(JSON.stringify(other.body)).toContain('command.taskId');
    const foreignAgent = await preview(w.alice, ids.a, {
      name: 'run',
      taskId: ids.taskA2!,
      agentId: randomUUID(),
    });
    expect(foreignAgent.status).toBe(400);
    expect(JSON.stringify(foreignAgent.body)).toContain('command.agentId');
    const plan = await preview(w.alice, ids.a, { ...run(ids.taskA2!), planDraftId: randomUUID() });
    expect(plan.status).toBe(400);
    for (const bad of [
      { command: { name: 'deploy', taskId: ids.taskA2, agentId: agent } },
      { command: run(ids.taskA2!), extra: 1 },
      { command: run(ids.taskA2!), pins: [{ rootHandle: handle, manifestId: 'x', entryId: 'e' }] },
    ])
      expect((await w.alice.post(`${turns(ids.a!)}/preview`, bad, w.h)).status).toBe(400);
  });

  it('pins only a qualified file and refuses a revoked one at the effect', async () => {
    const pin = { rootHandle: handle, manifestId: ids.manifest!, entryId: ids.file! };
    const ok = await reviewed(w.dave, ids.a, run(ids.taskA2!), [pin]);
    expect(ok.pins).toEqual([
      expect.objectContaining({ state: 'qualified', path: 'notes.txt', label: 'Customer docs' }),
    ]);
    expect(ok.startable).toBe(true);
    // A directory and a fabricated entry are never qualified.
    const dir = await reviewed(w.dave, ids.a, run(ids.taskA2!), [
      { ...pin, entryId: ids.dir! },
      { ...pin, entryId: 'not-an-entry' },
    ]);
    expect(dir.pins.map((p) => p.state)).toEqual(['unavailable', 'unavailable']);
    expect(dir.startable).toBe(false);
    // The grant is revoked between review and confirmation.
    await w.alice
      .delete(grantPath(w.p.analyticsProject, handle), { ...w.h, 'If-Match': '"1"' })
      .expect(200);
    const r = await confirm(w.dave, ids.a!, ok);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('session_turn_pin_unavailable');
    const again = await reviewed(w.dave, ids.a, run(ids.taskA2!), [pin]);
    expect(again.pins[0]!.state).toBe('unavailable');
    expect(again.startable).toBe(false);
    const refused = await confirm(w.dave, ids.a!, again);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('session_turn_pin_unavailable');
    expect(
      (await db.su.query(`SELECT count(*) n FROM agent_runs WHERE task_id = $1`, [ids.taskA2]))
        .rows[0].n,
    ).toBe('0');
  });

  it('keeps a reused send ID bound to its actor, body and reviewed effect', async () => {
    const v = await reviewed(w.dave, ids.a, run(ids.taskA3!));
    const send = randomUUID();
    const first = await confirm(w.dave, ids.a!, v, { clientSendId: send });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const created = TurnCreated.parse(first.body);
    // Same send ID, other text: refused. Same send ID from alice: her own (new) send, which is
    // refused as stale (dave's message moved the revision) and starts nothing.
    const reused = await confirm(w.dave, ids.a!, v, { clientSendId: send, body: 'Other' });
    expect(reused.status).toBe(422);
    const hers = await confirm(w.alice, ids.a!, v, { clientSendId: send });
    expect(hers.status).toBe(412);
    expect(
      (await db.su.query(`SELECT count(*) n FROM agent_runs WHERE task_id = $1`, [ids.taskA3]))
        .rows[0].n,
    ).toBe('1');
    ids.daveTurn = created.turn.id;
  });
});

describe('Cowork 14c: stream binding and revocation', () => {
  it('binds a stream cursor to its caller and turn', async () => {
    const mine = TurnEventPage.parse(
      (await w.dave.get(`${turns(ids.a!)}/${ids.turn}/events`, w.h).expect(200)).body,
    );
    expect(mine.cursor).toBeTruthy();
    const q = `?cursor=${encodeURIComponent(mine.cursor!)}`;
    await w.alice.get(`${turns(ids.a!)}/${ids.turn}/events${q}`, w.h).expect(400);
    await w.dave.get(`${turns(ids.a!)}/${ids.daveTurn}/events${q}`, w.h).expect(400);
    await w.dave.get(`${turns(ids.a!)}/${ids.turn}/events${q}`, w.h).expect(200);
    await w.dave.get(`${turns(ids.a!)}/${ids.turn}/events?cursor=forged.tag`, w.h).expect(400);
    await w.dave.get(`${turns(ids.a!)}/${ids.turn}/events?limit=500`, w.h).expect(400);
  });

  it('stops delivery the moment a participant is removed, even with a valid cursor', async () => {
    const page = TurnEventPage.parse(
      (await w.dave.get(`${turns(ids.a!)}/${ids.turn}/events`, w.h).expect(200)).body,
    );
    const v = await reviewed(w.dave, ids.a, run(ids.taskA2!));
    const sharing = (await w.alice.get(`/v1/cowork-sessions/${ids.a}/sharing`, w.h).expect(200))
      .body as { metadataRevision: number };
    await w.alice
      .delete(`/v1/cowork-sessions/${ids.a}/participants/${ids.dave}`, {
        ...w.h,
        'If-Match': `"${sharing.metadataRevision}"`,
      })
      .expect(204);
    await w.dave
      .get(`${turns(ids.a!)}/${ids.turn}/events?cursor=${encodeURIComponent(page.cursor!)}`, w.h)
      .expect(404);
    await w.dave.get(`${turns(ids.a!)}/${ids.turn}`, w.h).expect(404);
    // Revoked between review and confirmation: nothing runs.
    expect((await confirm(w.dave, ids.a!, v)).status).toBe(404);
    expect(
      (await db.su.query(`SELECT count(*) n FROM agent_runs WHERE task_id = $1`, [ids.taskA2]))
        .rows[0].n,
    ).toBe('0');
  });

  it('gives the runtime role no way to write the projection directly', async () => {
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      await expect(
        c.query(
          `INSERT INTO cowork_session_turn_events (tenant_id, session_id, turn_id, sequence,
             source_event_id, kind, payload, occurred_at)
           VALUES ($1, $2, $3, 99, 'run_event:00000000-0000-0000-0000-000000000000', 'text',
                   '{"text":"forged","truncated":false}', now())`,
          [w.tenant, ids.a, ids.turn],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(c.query(`UPDATE cowork_session_turns SET state = 'completed'`)).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        c.query(
          `SELECT public.cowork_session_turn_project_one($1, $2, 'run_event:00000000-0000-0000-0000-000000000000', 1, 'RUN_COMPLETED', '{}', now())`,
          [w.tenant, ids.turn],
        ),
      ).rejects.toThrow(/permission denied/);
      // Without a tenant context the catch-up does nothing.
      const r = await c.query(`SELECT public.cowork_session_turn_sync($1, $2) AS n`, [
        w.tenant,
        ids.turn,
      ]);
      expect(r.rows[0].n).toBeNull();
    } finally {
      await c.end();
    }
  });
});
