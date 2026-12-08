import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { migrateToLatest } from '@aicos/database';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0243_notification_preferences (ADR-0247): an upgrade keeps every existing subscription, its
 * kinds, pause and delivery history; no browser gains a Cowork class; the new table is keyed to
 * the subscription's tenant and owner under ENABLE+FORCE RLS; the delivery constraints admit the
 * four classes only with their own record type and episode shape.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let other: string;
const sub = randomUUID();
const otherSub = randomUUID();
const legacy = randomUUID();
const P256 = 'B' + 'A'.repeat(86);
const AUTH = 'A'.repeat(22);

const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const refused = async (c: pg.Client, sql: string, values: unknown[]) => {
  await c.query('SAVEPOINT s');
  const r = await code(c.query(sql, values));
  await c.query('ROLLBACK TO SAVEPOINT s');
  return r;
};

beforeAll(async () => {
  db = await createTestDatabase('0242_routine_presets');
  a = await seedTenant(db.su, `np-a-${randomUUID().slice(0, 8)}`);
  b = await seedTenant(db.su, `np-b-${randomUUID().slice(0, 8)}`);
  other = (
    await db.su.query<{ id: string }>(
      `INSERT INTO users (oidc_issuer, oidc_subject, display_name)
       VALUES ('http://localhost:8080/realms/aicos', $1, 'Other') RETURNING id`,
      [`np-other-${randomUUID()}`],
    )
  ).rows[0]!.id;
  await db.su.query(
    `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1, $2, 'admin', 'active')`,
    [a.tenantId, other],
  );
  // A browser as earlier migrations left it: kinds, a name, a pause and one sent delivery.
  await db.su.query(
    `INSERT INTO push_subscriptions (id, tenant_id, user_id, endpoint, p256dh, auth, kinds, label,
       paused_until)
     VALUES ($1, $2, $3, 'https://push.example.test/legacy', $4, $5, '{approval,task_review}',
       'Work laptop', now() + interval '1 hour')`,
    [sub, a.tenantId, a.userId, P256, AUTH],
  );
  await db.su.query(
    `INSERT INTO push_subscriptions (id, tenant_id, user_id, endpoint, p256dh, auth, kinds)
     VALUES ($1, $2, $3, 'https://push.example.test/other', $4, $5, '{approval}')`,
    [otherSub, a.tenantId, other, P256, AUTH],
  );
  await db.su.query(
    `INSERT INTO push_deliveries (id, tenant_id, subscription_id, company_id, kind, record_type,
       record_id, episode, event_id, status, attempts, finished_at)
     VALUES ($1, $2, $3, $4, 'approval', 'approval_request', gen_random_uuid(),
       'approval_request:x', gen_random_uuid(), 'sent', 1, now())`,
    [legacy, a.tenantId, sub, a.companyId],
  );
  await migrateToLatest(db.ownerUrl);
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

const asA = <T>(fn: (c: pg.Client) => Promise<T>) =>
  asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, fn);
const asOther = <T>(fn: (c: pg.Client) => Promise<T>) =>
  asRuntime(db.runtimeUrl, { userId: other, tenantId: a.tenantId }, fn);

describe('0243 notification preferences', () => {
  it('keeps subscriptions, kinds, pauses and history; no browser gains a class', async () => {
    const s = await db.su.query(
      `SELECT kinds, label, paused_until IS NOT NULL AS paused FROM push_subscriptions WHERE id = $1`,
      [sub],
    );
    expect(s.rows[0]).toEqual({
      kinds: ['approval', 'task_review'],
      label: 'Work laptop',
      paused: true,
    });
    const d = await db.su.query(`SELECT status, attempts FROM push_deliveries WHERE id = $1`, [
      legacy,
    ]);
    expect(d.rows[0]).toEqual({ status: 'sent', attempts: 1 });
    expect(
      (await db.su.query(`SELECT count(*)::int n FROM push_cowork_preferences`)).rows[0],
    ).toEqual({
      n: 0,
    });
    const enabled = await asA((c) =>
      c.query<{ k: string; on: boolean }>(
        `SELECT k, push_kind_enabled(k, s.kinds, s.tenant_id, s.id) AS on
           FROM push_subscriptions s,
                unnest(ARRAY['approval','task_review','failed_run','turn_complete','needs_input',
                             'tool_permission','routine_event']) k
          WHERE s.id = $1 ORDER BY k`,
        [sub],
      ),
    );
    expect(Object.fromEntries(enabled.rows.map((r) => [r.k, r.on]))).toEqual({
      approval: true,
      task_review: true,
      failed_run: false,
      turn_complete: false,
      needs_input: false,
      tool_permission: false,
      routine_event: false,
    });
  });

  it('is under ENABLE and FORCE row-level security', async () => {
    const r = await db.su.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'push_cowork_preferences'`,
    );
    expect(r.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it('lets only the owner write their own device; the revision moves with a class', async () => {
    await asA(async (c) => {
      await c.query(
        `INSERT INTO push_cowork_preferences (tenant_id, subscription_id, user_id, turn_complete, revision)
         VALUES ($1, $2, $3, true, 1)`,
        [a.tenantId, sub, a.userId],
      );
      await c.query(
        `UPDATE push_cowork_preferences SET needs_input = true WHERE subscription_id = $1`,
        [sub],
      );
      await c.query(
        `UPDATE push_cowork_preferences SET test_at = now(), test_outcome = 'accepted' WHERE subscription_id = $1`,
        [sub],
      );
      const r = await c.query(
        `SELECT revision FROM push_cowork_preferences WHERE subscription_id = $1`,
        [sub],
      );
      expect(r.rows[0]).toEqual({ revision: 2 });
      // Another person's device, under the caller's own name or the device owner's.
      expect(
        await refused(
          c,
          `INSERT INTO push_cowork_preferences (tenant_id, subscription_id, user_id) VALUES ($1, $2, $3)`,
          [a.tenantId, otherSub, a.userId],
        ),
      ).toBe('23503');
      expect(
        await refused(
          c,
          `INSERT INTO push_cowork_preferences (tenant_id, subscription_id, user_id) VALUES ($1, $2, $3)`,
          [a.tenantId, otherSub, other],
        ),
      ).toBe('42501');
      // A revision cannot be forged on insert, nor scope changed on update.
      expect(
        await refused(
          c,
          `UPDATE push_cowork_preferences SET revision = 9 WHERE subscription_id = $1`,
          [sub],
        ),
      ).toBe('42501');
    });
    // Another member (an admin) neither sees nor changes it.
    await asOther(async (c) => {
      const r = await c.query(`SELECT 1 FROM push_cowork_preferences WHERE subscription_id = $1`, [
        sub,
      ]);
      expect(r.rows).toEqual([]);
      const u = await c.query(
        `UPDATE push_cowork_preferences SET turn_complete = false WHERE subscription_id = $1`,
        [sub],
      );
      expect(u.rowCount).toBe(0);
    });
    // Another tenant's context sees nothing.
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      const r = await c.query(`SELECT 1 FROM push_cowork_preferences`);
      expect(r.rows).toEqual([]);
    });
    // The preference goes with its browser.
    await db.su.query(`DELETE FROM push_subscriptions WHERE id = $1`, [sub]);
    const left = await db.su.query(
      `SELECT 1 FROM push_cowork_preferences WHERE subscription_id = $1`,
      [sub],
    );
    expect(left.rows).toEqual([]);
  });

  it('admits the four classes only with their own record type and episode', async () => {
    const insert = (kind: string, type: string, record: string, episode: string) =>
      code(
        db.su.query(
          `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type,
             record_id, episode, event_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, gen_random_uuid())`,
          [a.tenantId, otherSub, a.companyId, kind, type, record, episode],
        ),
      );
    const id = randomUUID();
    expect(await insert('turn_complete', 'cowork_turn', id, `turn_complete:${id}`)).toBeUndefined();
    expect(await insert('needs_input', 'cowork_decision', id, `needs_input:${id}`)).toBeUndefined();
    expect(
      await insert('tool_permission', 'cowork_decision', id, `tool_permission:${id}`),
    ).toBeUndefined();
    expect(
      await insert('routine_event', 'routine_occurrence', id, `routine_event:${id}:fired`),
    ).toBeUndefined();
    expect(await insert('turn_complete', 'task', randomUUID(), 'turn_complete:x')).toBe('23514');
    expect(await insert('needs_input', 'cowork_decision', id, `tool_permission:${id}`)).toBe(
      '23514',
    );
    expect(
      await insert('routine_event', 'routine_occurrence', id, `routine_event:${id}:scheduled`),
    ).toBe('23514');
    expect(await insert('approval', 'cowork_turn', id, `approval:${id}`)).toBe('23514');
  });
});
