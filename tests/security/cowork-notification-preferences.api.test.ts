import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import { pushTestEnv, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';
import {
  actionPath,
  prefsPath,
  pushRig,
  readPrefs,
  type PushRig,
} from '../support/cowork-notifications.js';

/**
 * Cowork 19d (ADR-0247) negatives: a device's Cowork choices, its test and its delivery links
 * belong to the device's owner only. An owner or admin of the organization, another tenant's
 * owner, a suspended member and a malformed or stale request change nothing. Real PostgreSQL
 * (RLS as app_runtime) and Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let push: PushReceiver;
let w: FolderWorld;
let rig: PushRig;
const sub: Record<string, string> = {};
const body = {
  expectedRevision: 0,
  turnComplete: true,
  needsInput: false,
  toolPermission: false,
  routineEvent: false,
};
const rows = async (s: string) =>
  (await db.su.query(`SELECT * FROM push_cowork_preferences WHERE subscription_id = $1`, [s])).rows;

beforeAll(async () => {
  push = await startPushReceiver();
  const env = pushTestEnv();
  db = await createTestDatabase();
  api = await startRustApi(db, { env });
  w = await folderWorld(api, 'cowork-notify-sec');
  rig = pushRig(db, push, env);
  sub.alice = await rig.device(w.alice, w.h, 'sa');
  sub.dave = await rig.device(w.dave, w.h, 'sd');
  sub.carol = await rig.device(w.carol, w.h, 'sc');
}, 240_000);

afterAll(async () => {
  await api?.close();
  await push?.close();
  await db?.drop();
});

describe('Cowork 19d: only the device owner', () => {
  it('an owner of the organization cannot read, change or test another person’s device', async () => {
    expect((await w.alice.get(prefsPath(sub.dave!), w.h)).status).toBe(404);
    expect((await w.alice.put(prefsPath(sub.dave!), body, w.h)).status).toBe(404);
    expect((await w.alice.post(`${prefsPath(sub.dave!)}/test`, {}, w.h)).status).toBe(404);
    expect(await rows(sub.dave!)).toEqual([]);
    expect(push.seen).toEqual([]);
  });

  it('an auditor manages their own device, and only it', async () => {
    await w.carol.put(prefsPath(sub.carol!), body, w.h).expect(200);
    expect((await w.carol.get(prefsPath(sub.alice!), w.h)).status).toBe(404);
    expect((await w.carol.put(prefsPath(sub.alice!), body, w.h)).status).toBe(404);
  });

  it('another tenant cannot reach a device, in its own tenant or this one', async () => {
    expect((await w.bob.get(prefsPath(sub.alice!), w.bh)).status).toBe(404);
    expect((await w.bob.put(prefsPath(sub.alice!), body, w.bh)).status).toBe(404);
    expect([403, 404]).toContain((await w.bob.get(prefsPath(sub.alice!), w.h)).status);
    expect([403, 404]).toContain((await w.bob.put(prefsPath(sub.alice!), body, w.h)).status);
    expect(await rows(sub.alice!)).toEqual([]);
    // The device's owner, under another tenant's header, does not see it either.
    expect([403, 404]).toContain((await w.alice.get(prefsPath(sub.alice!), w.bh)).status);
  });

  it('a suspended member loses their own device choices until reinstated', async () => {
    await w.dave.put(prefsPath(sub.dave!), body, w.h).expect(200);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id =
         (SELECT user_id FROM push_subscriptions WHERE id = $2)`,
      [w.tenant, sub.dave],
    );
    expect([403, 404]).toContain((await w.dave.get(prefsPath(sub.dave!), w.h)).status);
    expect([403, 404]).toContain(
      (await w.dave.put(prefsPath(sub.dave!), { ...body, expectedRevision: 1 }, w.h)).status,
    );
    expect([403, 404]).toContain(
      (await w.dave.post(`${prefsPath(sub.dave!)}/test`, {}, w.h)).status,
    );
    await db.su.query(
      `UPDATE memberships SET state = 'active' WHERE tenant_id = $1 AND user_id =
         (SELECT user_id FROM push_subscriptions WHERE id = $2)`,
      [w.tenant, sub.dave],
    );
    expect(await readPrefs(w.dave, w.h, sub.dave!)).toMatchObject({ turnComplete: true });
  });

  it('a foreign or unknown delivery id never resolves', async () => {
    const delivery = randomUUID();
    await db.su.query(
      `INSERT INTO push_deliveries (id, tenant_id, subscription_id, company_id, kind, record_type,
         record_id, episode, event_id)
       VALUES ($1, $2, $3, $4, 'turn_complete', 'cowork_turn', $5::uuid, 'turn_complete:' || $5::text,
         gen_random_uuid())`,
      [delivery, w.tenant, sub.dave, w.p.company, randomUUID()],
    );
    expect((await w.dave.get(actionPath(sub.dave!, delivery), w.h)).body).toMatchObject({
      state: 'ended',
      path: null,
    });
    expect((await w.alice.get(actionPath(sub.dave!, delivery), w.h)).status).toBe(404);
    expect((await w.alice.get(actionPath(sub.alice!, delivery), w.h)).status).toBe(404);
    expect((await w.dave.get(actionPath(sub.dave!, randomUUID()), w.h)).status).toBe(404);
    expect([403, 404]).toContain((await w.bob.get(actionPath(sub.dave!, delivery), w.h)).status);
  });
});

describe('Cowork 19d: strict and fresh input', () => {
  it('refuses unknown keys, missing or non-boolean classes and a bad revision', async () => {
    for (const bad of [
      { ...body, extra: true },
      { ...body, needsInput: undefined },
      { ...body, needsInput: 'yes' },
      { ...body, expectedRevision: -1 },
      { ...body, expectedRevision: 1.5 },
      { turnComplete: true, needsInput: false, toolPermission: false, routineEvent: false },
    ]) {
      const r = await w.alice.put(prefsPath(sub.alice!), bad, w.h);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.code).toBe('validation_failed');
    }
    expect((await w.alice.post(`${prefsPath(sub.alice!)}/test`, { now: true }, w.h)).status).toBe(
      400,
    );
    expect((await w.alice.get(prefsPath('not-a-uuid'), w.h)).status).toBe(400);
    expect(await rows(sub.alice!)).toEqual([]);
  });

  it('a stale revision changes nothing', async () => {
    await w.alice.put(prefsPath(sub.alice!), body, w.h).expect(200);
    const stale = await w.alice.put(
      prefsPath(sub.alice!),
      { ...body, turnComplete: false, routineEvent: true },
      w.h,
    );
    expect(stale.status).toBe(412);
    expect(stale.headers.etag).toContain('1');
    expect(await readPrefs(w.alice, w.h, sub.alice!)).toMatchObject({
      turnComplete: true,
      routineEvent: false,
      revision: 1,
    });
  });
});
