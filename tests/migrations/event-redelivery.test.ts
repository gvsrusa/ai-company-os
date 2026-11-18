import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0040_event_redelivery constraints (INT-012, ADR-0048): delivery rounds, the person-only and
 * immutable redelivery requests, the guard (active subscription, directly after a dead-lettered
 * round) and the definer that queues exactly the one event again.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'redeliver-alpha');
  b = await seedTenant(db.su, 'redeliver-beta');
});
afterAll(async () => db?.drop());

async function subscription(s: Seeded) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO event_subscriptions (tenant_id, company_id, name, event_types, target_url, secret_ref, created_by)
       VALUES ($1,$2,'S','{ConnectionCreated}','https://hooks.example.test/a','env:T_X_SECRET',$3) RETURNING id`,
      [s.tenantId, s.companyId, s.userId],
    )
  ).rows[0]!.id;
}
async function publishedEvent(s: Seeded) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload, published_at)
       VALUES ($1,'ConnectionCreated','company',$2,1,'{}', now()) RETURNING id`,
      [s.tenantId, s.companyId],
    )
  ).rows[0]!.id;
}
const delivery = (
  s: Seeded,
  sub: string,
  ev: string,
  round: number,
  attempt: number,
  outcome: string,
) =>
  db.su.query(
    `INSERT INTO event_deliveries (tenant_id, company_id, subscription_id, event_id, event_type, round, attempt, outcome, error, duration_ms)
     VALUES ($1,$2,$3,$4,'ConnectionCreated',$5,$6,$7,$8,1)`,
    [
      s.tenantId,
      s.companyId,
      sub,
      ev,
      round,
      attempt,
      outcome,
      outcome === 'delivered' ? null : 'HTTP 500',
    ],
  );
const request = (c: pg.Client, s: Seeded, sub: string, ev: string, round: number, by = s.userId) =>
  c.query(
    `INSERT INTO event_redeliveries (tenant_id, company_id, subscription_id, event_id, round, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [s.tenantId, s.companyId, sub, ev, round, by],
  );
const asA = <T>(fn: (c: pg.Client) => Promise<T>) =>
  asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  });

describe('event redeliveries', () => {
  it('attempts are unique per round and attempt; a new round restarts the attempt count', async () => {
    const sub = await subscription(a);
    const ev = await publishedEvent(a);
    await delivery(a, sub, ev, 1, 1, 'failed');
    await delivery(a, sub, ev, 2, 1, 'failed');
    expect(await sqlState(delivery(a, sub, ev, 2, 1, 'failed'))).toBe('23505');
    expect(await sqlState(delivery(a, sub, ev, 21, 1, 'failed'))).toBe('23514');
  });

  it('a person starts the next round only after a dead-lettered round; the event is queued again', async () => {
    const sub = await subscription(a);
    const ev = await publishedEvent(a);
    const other = await publishedEvent(a);
    await delivery(a, sub, ev, 1, 1, 'failed');
    // Not dead-lettered yet: refused by the guard.
    expect(await sqlState(asA((c) => request(c, a, sub, ev, 2)))).toBe('23514');
    await delivery(a, sub, ev, 1, 8, 'dead_lettered');
    // Skipping a round, or naming someone else as requester, is refused.
    expect(await sqlState(asA((c) => request(c, a, sub, ev, 3)))).toBe('23514');
    expect(await sqlState(asA((c) => request(c, a, sub, ev, 2, b.userId)))).toBe('42501');
    await asA((c) => request(c, a, sub, ev, 2));
    const queued = await db.su.query<{ id: string; published_at: Date | null; due: boolean }>(
      `SELECT id, published_at, next_attempt_at <= now() AS due FROM outbox_events WHERE id = ANY($1)`,
      [[ev, other]],
    );
    expect(queued.rows.find((r) => r.id === ev)).toMatchObject({ published_at: null, due: true });
    // Only that event: the other one stays published.
    expect(queued.rows.find((r) => r.id === other)!.published_at).toBeInstanceOf(Date);
    // The same round twice, or the next round before this one dead-letters, is refused.
    expect(await sqlState(asA((c) => request(c, a, sub, ev, 2)))).toBe('23505');
    expect(await sqlState(asA((c) => request(c, a, sub, ev, 3)))).toBe('23514');
    expect(
      await sqlState(
        db.su.query(`UPDATE event_redeliveries SET round = 5 WHERE event_id = $1`, [ev]),
      ),
    ).toBe('42501');
  });

  it('refuses revoked subscriptions, the service principal and other tenants', async () => {
    const sub = await subscription(a);
    const ev = await publishedEvent(a);
    await delivery(a, sub, ev, 1, 8, 'dead_lettered');
    // Another tenant cannot name tenant A's rows: the guard sees no such subscription under its
    // RLS (23514) before the policy's own tenant check (42501) would refuse it.
    expect(
      await sqlState(
        asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, (c) =>
          request(c, a, sub, ev, 2, b.userId),
        ),
      ),
    ).toBe('23514');
    const svc = (
      await db.su.query<{ id: string }>(`SELECT auth.service_principal($1) AS id`, [a.tenantId])
    ).rows[0]!.id;
    expect(
      await sqlState(
        asRuntime(db.runtimeUrl, { userId: svc, tenantId: a.tenantId }, (c) =>
          request(c, a, sub, ev, 2, svc),
        ),
      ),
    ).toBe('42501');
    // Members of another tenant see none of A's requests.
    await asA((c) => request(c, a, sub, ev, 2));
    const seen = await asRuntime(
      db.runtimeUrl,
      { userId: b.userId, tenantId: b.tenantId },
      async (c) => (await c.query(`SELECT id FROM event_redeliveries`)).rows,
    );
    expect(seen).toEqual([]);
    const revoked = await subscription(a);
    const ev2 = await publishedEvent(a);
    await delivery(a, revoked, ev2, 1, 8, 'dead_lettered');
    await db.su.query(
      `UPDATE event_subscriptions SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [revoked, a.userId],
    );
    expect(await sqlState(asA((c) => request(c, a, revoked, ev2, 2)))).toBe('23514');
  });

  it('people cannot update the outbox directly', async () => {
    const ev = await publishedEvent(a);
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        (await c.query(`UPDATE outbox_events SET published_at = NULL WHERE id = $1`, [ev]))
          .rowCount,
      ).toBe(0);
    });
  });
});
