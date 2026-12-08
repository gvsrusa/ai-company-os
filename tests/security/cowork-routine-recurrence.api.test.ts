import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signEnvelope } from '@aicos/agent-runtime';
import {
  Company,
  Project,
  RecurringRoutine,
  RecurringRoutineList,
  type RecurringRoutineTerms,
} from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { pgUrl, TEST_ENVELOPE_KEY } from '../support/env.js';
import { recurrenceWorld, type RecurrenceWorld } from '../support/recurrence.js';

/**
 * Cowork 19b security negatives (ADR-0231 addendum), through real Keycloak principals and RLS as
 * app_runtime: unauthenticated callers, an auditor, a foreign tenant, a suspended member, mixed
 * same-tenant scopes, a member acting on another person's schedule or asking for paid caps,
 * missing/stale preconditions, a forged or foreign run envelope, and direct writes that would
 * bypass the API.
 */
let w: RecurrenceWorld;
let mine: RecurringRoutine; // approved by dave (member)
let theirs: RecurringRoutine; // approved by alice (owner)
let otherProject: string;
const base = () => `/v1/companies/${w.p.company}/recurring-routines`;
const ifm = (r: { version: number }) => ({ ...w.h, 'If-Match': `"${r.version}"` });

beforeAll(async () => {
  w = await recurrenceWorld('routine-recurrence-sec');
  mine = await w.rapprove(w.dave);
  theirs = await w.rapprove(w.alice);
  const otherCompany = Company.parse(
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

describe('Cowork 19b recurring routines: access', () => {
  it('refuses unauthenticated callers', async () => {
    await w.api.anon.get(base(), w.h).expect(401);
    await w.api.anon.post(`${base()}/preview`, w.rterms(), w.h).expect(401);
    await w.api.anon.get(`/v1/recurring-routines/${mine.id}`, w.h).expect(401);
    await w.api.anon.post(`/v1/recurring-routines/${mine.id}/pause`, {}, ifm(mine)).expect(401);
  });

  it('an auditor reads schedules but cannot preview, approve, pause or cancel', async () => {
    const list = RecurringRoutineList.parse((await w.carol.get(base(), w.h).expect(200)).body);
    expect(list.items.map((r) => r.id)).toEqual(expect.arrayContaining([mine.id, theirs.id]));
    const record = await w.rread(w.carol, mine.id);
    expect(record.viewer).toMatchObject({ canPause: false, canCancel: false, canRevise: false });
    await w.carol.post(`${base()}/preview`, w.rterms(), w.h).expect(403);
    await w.carol.post(base(), { ...w.rterms(), previewBasis: mine.previewBasis }, w.h).expect(403);
    await w.carol.post(`/v1/recurring-routines/${mine.id}/pause`, {}, ifm(mine)).expect(403);
    await w.carol.post(`/v1/recurring-routines/${mine.id}/cancel`, {}, ifm(mine)).expect(403);
  });

  it('another tenant sees nothing and acts on nothing', async () => {
    const foreign = await createTenant(w.bob, `recurrence-foreign-${Date.now()}`);
    const fh = { 'X-Tenant-Id': foreign };
    await w.bob.get(base(), fh).expect(404);
    await w.bob.get(`/v1/recurring-routines/${mine.id}`, fh).expect(404);
    await w.bob.post(`${base()}/preview`, w.rterms(), fh).expect(404);
    await w.bob
      .post(`/v1/recurring-routines/${mine.id}/pause`, {}, { ...fh, 'If-Match': '"1"' })
      .expect(404);
    await w.bob.get(base(), w.h).expect(404);
    await w.bob.get(`/v1/recurring-routines/${mine.id}`, w.h).expect(404);
  });

  it('refuses a project of another company, unknown fields and a spoofed sponsor', async () => {
    await w.alice.post(`${base()}/preview`, w.rterms({ projectId: otherProject }), w.h).expect(404);
    const r = await w.alice
      .post(`${base()}/preview`, { ...w.rterms(), sponsorId: w.ids.dave }, w.h)
      .expect(400);
    expect(JSON.stringify(r.body)).toContain('sponsorId');
    await w.alice
      .post(`${base()}/preview`, { ...w.rterms(), cumulativeCapMicros: 100_000_001 }, w.h)
      .expect(400);
  });

  it('a member cannot pause or revise another person’s schedule; the owner can pause theirs', async () => {
    const r = await w.dave
      .post(`/v1/recurring-routines/${theirs.id}/pause`, {}, ifm(theirs))
      .expect(403);
    expect(r.body.code).toBe('routine_cancel_forbidden');
    await w.dave.post(`/v1/recurring-routines/${theirs.id}/cancel`, {}, ifm(theirs)).expect(403);
    await w.alice.post(`/v1/recurring-routines/${mine.id}/pause`, {}, w.h).expect(428);
    const stale = await w.alice
      .post(`/v1/recurring-routines/${mine.id}/pause`, {}, { ...w.h, 'If-Match': '"99"' })
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    mine = RecurringRoutine.parse(
      (await w.alice.post(`/v1/recurring-routines/${mine.id}/pause`, {}, ifm(mine)).expect(200))
        .body,
    );
    expect(mine.authority).toBe('paused');
    const again = await w.dave
      .post(`/v1/recurring-routines/${mine.id}/pause`, {}, ifm(mine))
      .expect(409);
    expect(again.body.code).toBe('routine_authority_conflict');
  });

  it('only an owner approves positive caps', async () => {
    const t = w.rterms({ occurrenceCapMicros: 100_000, cumulativeCapMicros: 500_000 });
    const shown = await w.rpreview(w.dave, t);
    expect(shown.canApprove).toBe(false);
    const r = await w.dave.post(base(), { ...t, previewBasis: shown.basis }, w.h).expect(403);
    expect(r.body.code).toBe('routine_owner_required');
  });

  it('an agent proposal needs its own run envelope and names no project or conversation', async () => {
    const run = await w.queuedRun();
    const other = await w.queuedRun();
    const envelope = (runId: string, tenantId = w.tenant) =>
      signEnvelope(
        { runId, tenantId, exp: Math.floor(Date.now() / 1000) + 600 },
        TEST_ENVELOPE_KEY,
      );
    const proposal: Partial<RecurringRoutineTerms> = w.rterms();
    delete proposal.projectId;
    delete proposal.agentId;
    const post = (token: string | null, body: object) => {
      const req = w.api.anon.post(`/v1/agent-runs/${run}/routine-proposals`);
      return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
    };
    expect((await post(null, proposal)).status).toBe(401);
    expect((await post('not-an-envelope', proposal)).status).toBe(401);
    expect((await post(envelope(other), proposal)).status).toBe(401);
    expect(
      (await post(envelope(run), { ...proposal, projectId: w.p.commerceProject })).status,
    ).toBe(400);
    expect((await post(envelope(run), { ...proposal, sponsorId: w.ids.alice })).status).toBe(400);
    expect(await w.q(`SELECT 1 FROM routines WHERE proposed_by_run_id = $1`, [run])).toEqual([]);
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
      await w.dave.get(`/v1/recurring-routines/${theirs.id}`, w.h).expect(404);
      await w.dave.post(`${base()}/preview`, w.rterms(), w.h).expect(404);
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

describe('Cowork 19b recurring routines: the database refuses what the API would never do', () => {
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

  it('keeps approved revisions and the history immutable', async () => {
    await expect(
      asRuntime(
        w.ids.alice!,
        `UPDATE routine_revisions SET occurrence_cap_micros = 1000000 WHERE routine_id = $1`,
        [theirs.id],
      ),
    ).rejects.toThrow(/permission denied/);
    // The approval columns are written once: an approved revision is out of reach.
    const reapproved = await asRuntime(
      w.ids.alice!,
      `UPDATE routine_revisions SET approved_at = now() WHERE routine_id = $1`,
      [theirs.id],
    );
    expect(reapproved.rowCount).toBe(0);
    await expect(
      asRuntime(w.ids.alice!, `DELETE FROM routine_schedule_events WHERE routine_id = $1`, [
        theirs.id,
      ]),
    ).rejects.toThrow(/permission denied|immutable/);
  });

  it('refuses a revision approved in someone else’s name and history written as the service', async () => {
    await expect(
      asRuntime(
        w.ids.dave!,
        `INSERT INTO routine_revisions (tenant_id, company_id, routine_id, revision, instruction,
            schedule_kind, cron, time_zone, ends_at, created_by, sponsor_id, sponsor_role,
            preview_basis, approved_preview, approved_at)
         VALUES ($1, $2, $3, 9, 'i', 'cron', '0 9 * * *', 'UTC', now() + interval '1 day',
                 $4, $5, 'owner', $6, '{}', now())`,
        [w.tenant, w.p.company, mine.id, w.ids.dave, w.ids.alice, `sha256:${'a'.repeat(64)}`],
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asRuntime(
        w.ids.dave!,
        `INSERT INTO routine_schedule_events (tenant_id, company_id, routine_id, revision, kind,
            actor_type, actor_id, reason_code, skipped_count, skipped_from, skipped_through)
         VALUES ($1, $2, $3, 1, 'skipped_interval', 'service', $4, 'missed', 1, now(), now())`,
        [w.tenant, w.p.company, mine.id, w.ids.dave],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('never moves a schedule cursor backward and lets no person decide an occurrence', async () => {
    await expect(
      asRuntime(
        w.ids.alice!,
        `UPDATE routine_schedules SET cursor_at = cursor_at - interval '1 day' WHERE routine_id = $1`,
        [theirs.id],
      ),
    ).rejects.toThrow(/cursor/);
    await expect(
      asRuntime(
        w.ids.alice!,
        `UPDATE routine_occurrences SET state = 'skipped', reason_code = 'x', reason = 'x',
                decided_at = now(), decided_by = $2 WHERE routine_id = $1`,
        [theirs.id, w.ids.alice],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('nobody probes another person’s conversation through the context check', async () => {
    const probe = await asRuntime(
      w.ids.alice!,
      `SELECT auth.routine_session_revision(gen_random_uuid(), $1, $2) AS revision`,
      [w.p.commerceProject, w.ids.dave],
    );
    expect(probe.rows).toEqual([{ revision: null }]);
  });
});
