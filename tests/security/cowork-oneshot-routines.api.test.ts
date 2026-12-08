import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Company, OneShotRoutine, OneShotRoutineList, Project } from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { pgUrl } from '../support/env.js';
import { routineWorld, type RoutineWorld } from '../support/routines.js';

/**
 * Cowork 19a security negatives (ADR-0231), through real Keycloak principals and RLS as
 * app_runtime: unauthenticated callers, an auditor, a foreign tenant, a suspended member,
 * mixed same-tenant scopes, a member acting on another's routine, missing/stale preconditions,
 * a reused idempotency key with another body, and direct writes that would bypass the API.
 */
let w: RoutineWorld;
let mine: OneShotRoutine; // approved by dave (member)
let theirs: OneShotRoutine; // approved by alice (owner)
let otherCompany: string;
let otherProject: string;
const base = () => `/v1/companies/${w.p.company}/routines`;

beforeAll(async () => {
  w = await routineWorld('oneshot-routines-sec');
  mine = await w.approve(w.dave);
  theirs = await w.approve(w.alice);
  otherCompany = Company.parse(
    (
      await w.alice
        .post(`/v1/tenants/${w.tenant}/companies`, { slug: 'other-co', name: 'Other company' })
        .expect(201)
    ).body,
  ).id;
  otherProject = Project.parse(
    (
      await w.alice
        .post(`/v1/companies/${otherCompany}/projects`, { slug: 'other-p', name: 'Other' }, w.h)
        .expect(201)
    ).body,
  ).id;
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 19a routines: access', () => {
  it('refuses unauthenticated callers', async () => {
    await w.api.anon.get(base(), w.h).expect(401);
    await w.api.anon.post(`${base()}/preview`, w.terms(), w.h).expect(401);
    await w.api.anon.get(`/v1/routines/${mine.id}`, w.h).expect(401);
    await w.api.anon
      .post(`/v1/routines/${mine.id}/cancel`, {}, { ...w.h, 'If-Match': '"1"' })
      .expect(401);
  });

  it('an auditor reads routines but cannot preview, approve or cancel', async () => {
    const list = OneShotRoutineList.parse((await w.carol.get(base(), w.h).expect(200)).body);
    expect(list.items.map((r) => r.id)).toEqual(expect.arrayContaining([mine.id, theirs.id]));
    const record = OneShotRoutine.parse(
      (await w.carol.get(`/v1/routines/${mine.id}`, w.h).expect(200)).body,
    );
    expect(record.viewer.canCancel).toBe(false);
    await w.carol.post(`${base()}/preview`, w.terms(), w.h).expect(403);
    await w.carol.post(base(), { ...w.terms(), previewBasis: mine.previewBasis }, w.h).expect(403);
    await w.carol
      .post(`/v1/routines/${mine.id}/cancel`, {}, { ...w.h, 'If-Match': `"${mine.version}"` })
      .expect(403);
  });

  it('another tenant sees nothing and acts on nothing', async () => {
    const foreign = await createTenant(w.bob, `routines-foreign-${Date.now()}`);
    const fh = { 'X-Tenant-Id': foreign };
    await w.bob.get(base(), fh).expect(404);
    await w.bob.get(`/v1/routines/${mine.id}`, fh).expect(404);
    await w.bob.post(`${base()}/preview`, w.terms(), fh).expect(404);
    await w.bob
      .post(`/v1/routines/${mine.id}/cancel`, {}, { ...fh, 'If-Match': `"${mine.version}"` })
      .expect(404);
    // Naming the victim tenant without membership discloses nothing either.
    await w.bob.get(base(), w.h).expect(404);
    await w.bob.get(`/v1/routines/${mine.id}`, w.h).expect(404);
  });

  it('refuses mixed scopes: a project or employee of another company of the same tenant', async () => {
    await w.alice.post(`${base()}/preview`, w.terms({ projectId: otherProject }), w.h).expect(404);
    const elsewhere = (
      await w.alice
        .post(
          `/v1/companies/${otherCompany}/agents`,
          {
            slug: 'elsewhere',
            name: 'Elsewhere',
            roleTitle: 'Analyst',
            instructions: 'x',
            allowedTools: ['task_details'],
            modelRoutes: ['test:scripted'],
          },
          w.h,
        )
        .expect(201)
    ).body.id as string;
    await w.alice.post(`${base()}/preview`, w.terms({ agentId: elsewhere }), w.h).expect(404);
    // The routine is read through its own company only.
    const other = OneShotRoutineList.parse(
      (await w.alice.get(`/v1/companies/${otherCompany}/routines`, w.h).expect(200)).body,
    );
    expect(other.items).toEqual([]);
  });

  it('refuses unknown fields and a spoofed sponsor', async () => {
    const r = await w.alice
      .post(`${base()}/preview`, { ...w.terms(), sponsorId: w.ids.dave }, w.h)
      .expect(400);
    expect(JSON.stringify(r.body)).toContain('sponsorId');
    await w.alice
      .post(`${base()}/preview`, { ...w.terms(), context: { kind: 'continuing' } }, w.h)
      .expect(400);
    await w.alice
      .post(`${base()}/preview`, { ...w.terms(), spendLimitMicros: 1_000_001 }, w.h)
      .expect(400);
  });

  it('a member cannot cancel another person’s routine; an owner can', async () => {
    const r = await w.dave
      .post(`/v1/routines/${theirs.id}/cancel`, {}, { ...w.h, 'If-Match': `"${theirs.version}"` })
      .expect(403);
    expect(r.body.code).toBe('routine_cancel_forbidden');
    await w.alice.post(`/v1/routines/${mine.id}/cancel`, {}, w.h).expect(428);
    const stale = await w.alice
      .post(`/v1/routines/${mine.id}/cancel`, {}, { ...w.h, 'If-Match': '"9"' })
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    const done = OneShotRoutine.parse(
      (
        await w.alice
          .post(`/v1/routines/${mine.id}/cancel`, {}, { ...w.h, 'If-Match': `"${mine.version}"` })
          .expect(200)
      ).body,
    );
    expect(done).toMatchObject({ authority: 'cancelled', cancelledBy: w.ids.alice });
    expect(done.occurrence).toMatchObject({ state: 'cancelled', decidedBy: w.ids.alice });
    const again = await w.alice
      .post(`/v1/routines/${mine.id}/cancel`, {}, { ...w.h, 'If-Match': `"${done.version}"` })
      .expect(409);
    expect(again.body.code).toBe('routine_not_cancellable');
    // A cancelled occurrence never fires.
    await w.shift(mine.id, 4);
    expect(await w.fire()).toMatchObject({ claimed: 0 });
  });

  it('replays an approval under its key, and refuses the key with another body', async () => {
    const t = w.terms({ title: 'Keyed' });
    const shown = await w.preview(w.alice, t);
    const key = { ...w.h, 'Idempotency-Key': 'routine-key-0001' };
    const first = await w.alice.post(base(), { ...t, previewBasis: shown.basis }, key).expect(201);
    const replay = await w.alice.post(base(), { ...t, previewBasis: shown.basis }, key).expect(201);
    expect(replay.body.id).toBe(first.body.id);
    const reused = await w.alice
      .post(base(), { ...t, title: 'Other', previewBasis: shown.basis }, key)
      .expect(422);
    expect(reused.body.code).toBe('idempotency_key_reuse');
    const n = await w.q(`SELECT 1 FROM routines WHERE title = 'Keyed'`);
    expect(n).toHaveLength(1);
  });

  it('a suspended member reads nothing and approves nothing', async () => {
    const version = async () =>
      (
        await w.q<{ version: number }>(
          `SELECT version FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
          [w.tenant, w.ids.dave],
        )
      )[0]!.version;
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await version()}"` },
      )
      .expect(200);
    try {
      await w.dave.get(base(), w.h).expect(404);
      await w.dave.get(`/v1/routines/${theirs.id}`, w.h).expect(404);
      await w.dave.post(`${base()}/preview`, w.terms(), w.h).expect(404);
    } finally {
      await w.alice
        .post(
          `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
          { reason: 'Back' },
          { 'If-Match': `"${await version()}"` },
        )
        .expect(200);
    }
  });
});

describe('Cowork 19a routines: the database refuses what the API would never do', () => {
  /** As app_runtime with one person's tenant context (what a scoped transaction sets). */
  async function asRuntime(user: string, sql: string, values: unknown[] = []) {
    const c = new pg.Client({ connectionString: pgUrl('app_runtime', w.db.name) });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
        [user, w.tenant],
      );
      return await c.query(sql, values);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }

  it('keeps approved terms immutable and lets no person decide an occurrence', async () => {
    await expect(
      asRuntime(w.ids.alice!, `UPDATE routines SET spend_limit_micros = 1000000 WHERE id = $1`, [
        theirs.id,
      ]),
    ).rejects.toThrow(/permission denied|approved terms/);
    await expect(
      asRuntime(
        w.ids.alice!,
        `UPDATE routine_occurrences SET state = 'skipped', reason_code = 'x', reason = 'x',
                decided_at = now(), decided_by = $2 WHERE routine_id = $1`,
        [theirs.id, w.ids.alice],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('refuses a routine approved in someone else’s name or with paid spend by a member', async () => {
    const insert = (user: string, sponsor: string, role: string, spend: number) =>
      asRuntime(
        user,
        `INSERT INTO routines (tenant_id, company_id, project_id, agent_id, title, instruction, local_time,
            time_zone, utc_offset_seconds, due_at, expires_at, spend_limit_micros, preview_basis,
            approved_preview, sponsor_id, sponsor_role)
         VALUES ($1, $2, $3, $4, 't', 'i', now()::timestamp + interval '1 hour', 'UTC', 0,
                 now() + interval '1 hour', now() + interval '2 hours', $7, $8, '{}', $5, $6)`,
        [
          w.tenant,
          w.p.company,
          w.p.commerceProject,
          w.agent,
          sponsor,
          role,
          spend,
          `sha256:${'a'.repeat(64)}`,
        ],
      );
    await expect(insert(w.ids.dave!, w.ids.alice!, 'owner', 0)).rejects.toThrow(
      /row-level security/,
    );
    await expect(insert(w.ids.dave!, w.ids.dave!, 'owner', 0)).rejects.toThrow(
      /row-level security/,
    );
    await expect(insert(w.ids.dave!, w.ids.dave!, 'member', 500_000)).rejects.toThrow(
      /routines_owner_spend/,
    );
    await expect(insert(w.ids.carol!, w.ids.carol!, 'auditor', 0)).rejects.toThrow();
  });
});
