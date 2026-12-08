import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TurnEventPage, TurnUsage } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import {
  readUsage,
  readyTask,
  reserve,
  startTurn,
  usagePath,
  usageWorld,
  type UsageWorld,
} from '../support/session-usage.js';

/**
 * Cowork 08c security: who may read a turn's observed context and cost. Real PostgreSQL (RLS as
 * app_runtime), Keycloak tokens and Temporal with no worker (dispatched runs stay queued). The
 * superuser writes ledger rows for two runs in two sessions and suspends a membership.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let u: UsageWorld;
const t: Record<string, { turn: string; run: string }> = {};
const at = () => new Date(Date.now() - 5000).toISOString();

const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    w.tenant,
    state,
  ]);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  w = await folderWorld(api, 'usage-sec');
  u = await usageWorld(w);
  const a = await readyTask(w, db, w.p.analyticsProject, 'Summarize the funnel');
  const b = await readyTask(w, db, w.p.commerceProject, 'Rank markets');
  t.a = await startTurn(w.alice, w.h, u.ids.a!, a, u.agent);
  t.b = await startTurn(w.alice, w.h, u.ids.b!, b, u.agent);
  for (const [k, micros] of [
    ['a', 11],
    ['b', 999_999],
  ] as const)
    await reserve(db, t[k]!.run, {
      step: 4,
      route: 'test:scripted',
      state: 'settled',
      key: '4:1:1',
      reserved: micros,
      rates: [1, 1],
      tokens: [10, 1],
      settled: micros,
      createdAt: at(),
    });
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork 08c: who can read a turn’s usage', () => {
  it('refuses anonymous callers and another tenant, revealing nothing', async () => {
    await api.anon.get(usagePath(u.ids.a!, t.a!.turn), w.h).expect(401);
    for (const h of [w.bh, w.h]) {
      const r = await w.bob.get(usagePath(u.ids.a!, t.a!.turn), h);
      expect([403, 404]).toContain(r.status);
      expect(JSON.stringify(r.body)).not.toContain('999999');
    }
  });

  it('shows participants (auditor included) only their own run, never a foreign one', async () => {
    for (const who of [w.alice, w.dave, w.carol]) {
      const v = await readUsage(who, w.h, u.ids.a!, t.a!.turn);
      expect(v.runId).toBe(t.a!.run);
      expect(v.totals).toMatchObject({ settledMicros: 11 });
      expect(v.totals!.attempts.all).toBe(1);
    }
    // A run of another session and project never appears, even to its owner under A.
    const b = await readUsage(w.alice, w.h, u.ids.b!, t.b!.turn);
    expect(b.totals!.settledMicros).toBe(999_999);
  });

  it('hides another session’s turn from a same-tenant person without access, and mismatched ids', async () => {
    // dave and carol are not in B (alice's own, another project).
    await w.dave.get(usagePath(u.ids.b!, t.b!.turn), w.h).expect(404);
    await w.carol.get(usagePath(u.ids.b!, t.b!.turn), w.h).expect(404);
    // A's turn under B's address (and B's under A's) is not found, even for the owner.
    await w.alice.get(usagePath(u.ids.b!, t.a!.turn), w.h).expect(404);
    await w.alice.get(usagePath(u.ids.a!, t.b!.turn), w.h).expect(404);
    await w.alice.get(usagePath(u.ids.a!, t.a!.run), w.h).expect(404);
    await w.alice.get(usagePath(u.ids.a!, 'not-a-uuid'), w.h).expect(400);
    await w.alice.get(`${usagePath(u.ids.a!, t.a!.turn)}?cursor=x`, w.h).expect(400);
  });

  it('cuts a suspended member off', async () => {
    await suspend(u.ids.dave!, 'suspended');
    try {
      const r = await w.dave.get(usagePath(u.ids.a!, t.a!.turn), w.h);
      expect([403, 404]).toContain(r.status);
    } finally {
      await suspend(u.ids.dave!, 'active');
    }
  });

  it('reauthorizes every reconnect: a removed viewer with an old cursor gets nothing', async () => {
    const page = TurnEventPage.parse(
      (
        await w.dave
          .get(`/v1/cowork-sessions/${u.ids.a}/turns/${t.a!.turn}/events`, w.h)
          .expect(200)
      ).body,
    );
    const before = await readUsage(w.dave, w.h, u.ids.a!, t.a!.turn);
    expect(page.usageWatermark).toBe(before.watermark);
    const sharing = (await w.alice.get(`/v1/cowork-sessions/${u.ids.a}/sharing`, w.h).expect(200))
      .body as { metadataRevision: number };
    await w.alice
      .delete(`/v1/cowork-sessions/${u.ids.a}/participants/${u.ids.dave}`, {
        ...w.h,
        'If-Match': `"${sharing.metadataRevision}"`,
      })
      .expect(204);
    await w.dave
      .get(
        `/v1/cowork-sessions/${u.ids.a}/turns/${t.a!.turn}/events?cursor=${encodeURIComponent(page.cursor!)}`,
        w.h,
      )
      .expect(404);
    const r = await w.dave.get(usagePath(u.ids.a!, t.a!.turn), w.h);
    expect(r.status).toBe(404);
    expect(() => TurnUsage.parse(r.body)).toThrow();
    // carol, still a participant, keeps reading the same snapshot.
    expect((await readUsage(w.carol, w.h, u.ids.a!, t.a!.turn)).watermark).toBe(before.watermark);
  });

  it('gives the runtime role no way to write the ledger it reads', async () => {
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      await expect(
        c.query(`UPDATE model_spend_reservations SET settled_micros = 0 WHERE run_id = $1`, [
          t.a!.run,
        ]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        c.query(`DELETE FROM model_key_run_attempts WHERE run_id = $1`, [t.a!.run]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });
});
