import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RecurringRoutine } from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { pgUrl } from '../support/env.js';
import { presetWorld, type PresetWorld } from '../support/routine-presets.js';

/**
 * Cowork 19c security negatives (ADR-0231 addendum 2), through real Keycloak principals and RLS
 * as app_runtime: another tenant, an auditor, a member running someone else's routine, a
 * suspended member, a conversation the caller cannot read, history of another conversation, a
 * session named in the body, an invalid cursor, and direct writes that would bypass the API.
 */
let w: PresetWorld;
let mine: string; // alice's conversation
let theirs: string; // dave's conversation (alice is not a participant)
let routine: RecurringRoutine; // alice's routine on `mine`
const drafts = (s: string) => `/v1/cowork-sessions/${s}/routine-drafts`;

beforeAll(async () => {
  w = await presetWorld('routine-presets-sec');
  mine = await w.conversation(w.ids.alice!);
  theirs = await w.conversation(w.ids.dave!);
  routine = await w.dapprove(w.alice, mine);
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 19c: access', () => {
  it('refuses unauthenticated callers', async () => {
    await w.api.anon.get(`/v1/companies/${w.p.company}/routine-presets`, w.h).expect(401);
    await w.api.anon.post(`${drafts(mine)}/preview`, w.dterms(), w.h).expect(401);
    await w.api.anon.get(`/v1/cowork-sessions/${mine}/routines`, w.h).expect(401);
    await w.api.anon.post(`/v1/recurring-routines/${routine.id}/run-now`, {}, w.h).expect(401);
  });

  it('another tenant sees nothing and runs nothing', async () => {
    const foreign = await createTenant(w.bob, `presets-foreign-${Date.now()}`);
    for (const h of [{ 'X-Tenant-Id': foreign }, w.h]) {
      await w.bob.get(`/v1/companies/${w.p.company}/routine-presets`, h).expect(404);
      await w.bob.post(`${drafts(mine)}/preview`, w.dterms(), h).expect(404);
      await w.bob.get(`/v1/cowork-sessions/${mine}/routines`, h).expect(404);
      await w.bob.get(`/v1/recurring-routines/${routine.id}/occurrences`, h).expect(404);
      await w.bob
        .post(
          `/v1/recurring-routines/${routine.id}/run-now`,
          { revision: routine.revision },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(404);
    }
  });

  it('an auditor reads the ledger but cannot draft or run now', async () => {
    await w.ledger(w.carol, routine.id);
    await w.carol.post(`${drafts(mine)}/preview`, w.dterms(), w.h).expect(403);
    await w.runNow(w.carol, routine.id, routine.revision).expect(403);
  });

  it('a member cannot run another person’s routine', async () => {
    const r = await w.runNow(w.dave, routine.id, routine.revision).expect(403);
    expect(r.body.code).toBe('routine_run_now_forbidden');
    expect(
      await w.q(`SELECT 1 FROM routine_occurrences WHERE routine_id = $1 AND origin = 'manual'`, [
        routine.id,
      ]),
    ).toEqual([]);
  });

  it('a conversation the caller cannot read is not found', async () => {
    await w.alice.post(`${drafts(theirs)}/preview`, w.dterms(), w.h).expect(404);
    await w.alice.get(`/v1/cowork-sessions/${theirs}/routines`, w.h).expect(404);
    await w.alice.get(`/v1/cowork-sessions/${randomUUID()}/routines`, w.h).expect(404);
  });

  it('history must come from this conversation; the body names no session or project', async () => {
    const foreign = await w.say(theirs, 1, w.ids.dave!, 'Private plan for next quarter.');
    const t = w.dterms({ history: { messages: [{ messageId: foreign, redactions: [] }] } });
    await w.alice.post(`${drafts(mine)}/preview`, t, w.h).expect(400);
    await w.alice
      .post(
        `${drafts(mine)}/preview`,
        { ...w.dterms(), context: { kind: 'continuing', sessionId: theirs, boundary: 'latest' } },
        w.h,
      )
      .expect(400);
    await w.alice
      .post(`${drafts(mine)}/preview`, { ...w.dterms(), projectId: w.p.commerceProject }, w.h)
      .expect(400);
  });

  it('approval needs an Idempotency-Key and only an owner approves paid caps', async () => {
    const t = w.dterms();
    const shown = await w.dpreview(w.alice, mine, t);
    await w.alice.post(drafts(mine), { ...t, previewBasis: shown.basis }, w.h).expect(400);
    const dave = await w.conversation(w.ids.dave!);
    const paid = w.dterms({ occurrenceCapMicros: 100_000, cumulativeCapMicros: 500_000 });
    const pv = await w.dpreview(w.dave, dave, paid);
    expect(pv.canApprove).toBe(false);
    const r = await w.dave
      .post(
        drafts(dave),
        { ...paid, previewBasis: pv.basis },
        { ...w.h, 'Idempotency-Key': randomUUID() },
      )
      .expect(403);
    expect(r.body.code).toBe('routine_owner_required');
  });

  it('refuses an invalid cursor and limit', async () => {
    await w.alice
      .get(`/v1/recurring-routines/${routine.id}/occurrences?before=not-a-uuid`, w.h)
      .expect(400);
    await w.alice.get(`/v1/recurring-routines/${routine.id}/occurrences?limit=51`, w.h).expect(400);
  });

  it('a suspended member reads nothing and runs nothing', async () => {
    const own = await w.conversation(w.ids.dave!);
    const daves = await w.dapprove(w.dave, own);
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
      await w.dave.get(`/v1/cowork-sessions/${own}/routines`, w.h).expect(404);
      await w.runNow(w.dave, daves.id, daves.revision).expect(404);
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

describe('Cowork 19c: the database refuses what the API would never do', () => {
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

  it('keeps a routine’s provenance immutable', async () => {
    await expect(
      asRuntime(w.ids.alice!, `UPDATE routines SET source_kind = 'history' WHERE id = $1`, [
        routine.id,
      ]),
    ).rejects.toThrow(/permission denied|keeps where it came from/);
  });

  it('lets no person insert a manual occurrence directly', async () => {
    await expect(
      asRuntime(
        w.ids.alice!,
        `INSERT INTO routine_occurrences (tenant_id, company_id, routine_id, routine_revision,
            due_at, origin, request_key, request_digest, requested_by, state,
            decided_by, decided_at, reason_code, reason)
         VALUES ($1, $2, $3, $4, now(), 'manual', 'forged-key-1',
                 $5, $6, 'denied', $6, now(), 'x', 'x')`,
        [
          w.tenant,
          w.p.company,
          routine.id,
          routine.revision,
          `sha256:${'a'.repeat(64)}`,
          w.ids.alice,
        ],
      ),
    ).rejects.toThrow(/row-level security|permission denied/);
  });

  it('refuses a routine attached to a conversation the person cannot read', async () => {
    await expect(
      asRuntime(w.ids.alice!, `UPDATE routines SET session_id = $2 WHERE id = $1`, [
        routine.id,
        theirs,
      ]),
    ).rejects.toThrow(/permission denied|keeps where it came from/);
  });
});
