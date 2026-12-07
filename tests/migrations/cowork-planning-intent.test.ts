import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateTo } from '@aicos/database';
import { pgUrl } from '../support/env.js';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0198_cowork_planning_intent (ADR-0217): applied to a database that already holds plan drafts.
 * Old drafts keep their semantics (no intent, no basis); a new draft pins both together, bounded;
 * nobody — app_runtime, the run-bound planning worker, not even the owner — changes them later.
 */
let db: TestDatabase;
let a: Seeded;
const ids: Record<string, string> = {};
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;
const BASIS = JSON.stringify({
  objectiveVersion: 1,
  projectVersion: 1,
  agentVersion: 1,
  policyVersion: 0,
  execution: 'platform',
  workerPoolId: null,
  routes: ['ollama:m'],
  limits: { maxTotalTokens: 1000, maxCostMicros: 0, maxDurationSeconds: 60 },
});

const draft = (extra: string, values: unknown[]) =>
  one(
    `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
       objective_description, project_id, project_name, agent_id, agent_version, planner_name,
       planner_instructions, model_routes, limits, planning_run_id, created_by, updated_by${extra ? `, ${extra}` : ''})
     VALUES ($1,$2,$3,1,'Ship order history','',$4,'Commerce',$5,1,'Ada','Plan.','{ollama:m}',
       '{"maxTotalTokens":1000,"maxCostMicros":0,"maxDurationSeconds":60}',gen_random_uuid(),$6,$6
       ${values.map((_, i) => `,$${i + 7}`).join('')})`,
    [a.tenantId, a.companyId, ids.objective, ids.project, ids.agent, a.userId, ...values],
  );

beforeAll(async () => {
  db = await createTestDatabase('0197_agent_run_history_idx');
  a = await seedTenant(db.su, `cpi-${randomUUID().slice(0, 8)}`);
  const t = [a.tenantId, a.companyId];
  ids.objective = await one(
    `INSERT INTO objectives (tenant_id, company_id, title, owner_user_id, created_by) VALUES ($1,$2,'Ship order history',$3,$3)`,
    [...t, a.userId],
  );
  ids.project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name, objective_id) VALUES ($1,$2,'commerce','Commerce',$3)`,
    [...t, ids.objective],
  );
  ids.agent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'ada','Ada','Planner','Plan.',$3,'{ollama:m}',$4)`,
    [...t, `sha256:${'a'.repeat(64)}`, a.userId],
  );
  // A draft from before 0198.
  ids.old = await draft('', []);
  await migrateTo(db.ownerUrl, '0198_cowork_planning_intent');
}, 120_000);
afterAll(async () => {
  await db?.drop();
});

describe('0198_cowork_planning_intent', () => {
  it('keeps drafts from before it as they were: no intent, no basis', async () => {
    const r = await db.su.query(
      `SELECT cowork_intent, preview_basis, status, objective_title FROM plan_drafts WHERE id = $1`,
      [ids.old],
    );
    expect(r.rows[0]).toEqual({
      cowork_intent: null,
      preview_basis: null,
      status: 'draft',
      objective_title: 'Ship order history',
    });
  });

  it('pins an intent with its basis, bounded, never one without the other', async () => {
    ids.cowork = await draft('cowork_intent, preview_basis', ['Summarize orders', BASIS]);
    expect(await sqlState(draft('cowork_intent', ['Only intent']))).toBe('23514');
    expect(await sqlState(draft('preview_basis', [BASIS]))).toBe('23514');
    expect(await sqlState(draft('cowork_intent, preview_basis', ['', BASIS]))).toBe('23514');
    expect(await sqlState(draft('cowork_intent, preview_basis', ['x'.repeat(4001), BASIS]))).toBe(
      '23514',
    );
    expect(await sqlState(draft('cowork_intent, preview_basis', ['ok', '[1]']))).toBe('23514');
    expect(
      await sqlState(draft('cowork_intent, preview_basis', ['é'.repeat(4000), BASIS])),
    ).toBeUndefined();
  });

  it('refuses any change of the pinned intent or basis, even by a superuser', async () => {
    // The superuser bypasses RLS (the owner role is subject to FORCE RLS); the trigger still holds.
    for (const set of [
      `cowork_intent = 'changed'`,
      `preview_basis = '{}'::jsonb`,
      `cowork_intent = NULL, preview_basis = NULL`,
    ])
      expect(
        await sqlState(db.su.query(`UPDATE plan_drafts SET ${set} WHERE id = $1`, [ids.cowork])),
      ).toBe('23514');
    // Pinning an old draft later is a change too.
    expect(
      await sqlState(
        db.su.query(
          `UPDATE plan_drafts SET cowork_intent = 'late', preview_basis = $2::jsonb WHERE id = $1`,
          [ids.old, BASIS],
        ),
      ),
    ).toBe('23514');
    // Other lifecycle updates still work and leave the pin alone.
    await db.su.query(
      `UPDATE plan_drafts SET status = 'generating', dispatch_deadline = now() + interval '1 hour' WHERE id = $1`,
      [ids.cowork],
    );
    const r = await db.su.query(`SELECT cowork_intent FROM plan_drafts WHERE id = $1`, [
      ids.cowork,
    ]);
    expect(r.rows[0]!.cowork_intent).toBe('Summarize orders');
  });

  it('gives app_runtime and the run-bound worker no UPDATE on the pinned columns', async () => {
    const denied = await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, (c) =>
      sqlState(c.query(`UPDATE plan_drafts SET cowork_intent = 'x' WHERE id = $1`, [ids.cowork])),
    );
    expect(denied).toBe('42501');
    const run = (
      await db.su.query<{ planning_run_id: string }>(
        `SELECT planning_run_id FROM plan_drafts WHERE id = $1`,
        [ids.cowork],
      )
    ).rows[0]!.planning_run_id;
    const w = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await w.connect();
    try {
      await w.query('BEGIN');
      await w.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
        [a.tenantId, run],
      );
      // The worker reads its own draft's intent (it is the planner's input)…
      const seen = await w.query(`SELECT cowork_intent FROM plan_drafts`);
      expect(seen.rows).toEqual([{ cowork_intent: 'Summarize orders' }]);
      // …and cannot change it.
      expect(
        await sqlState(w.query(`UPDATE plan_drafts SET cowork_intent = 'x', preview_basis = '{}'`)),
      ).toBe('42501');
    } finally {
      await w.query('ROLLBACK').catch(() => undefined);
      await w.end();
    }
  });
});
