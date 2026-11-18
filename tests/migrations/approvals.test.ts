import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_APPROVAL_POLICY, DEFAULT_POLICY_VERSION } from '@aicos/domain';
import { pgUrl } from '../support/env.js';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0013_approvals constraints (ORG-005, OPS-003, NFR-002): action names, the immutable request
 * and its guarded lifecycle, one open request per target, append-only decisions with separation
 * of duties enforced in the database, the runtime grants, and the run-bound worker insert.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const ids: Record<string, string> = {};
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;
const request = (
  s: Seeded,
  d: number,
  extra: { by?: string; type?: string; run?: string | null; action?: string } = {},
) =>
  db.su.query<{ id: string }>(
    `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at)
     VALUES ($1,$2,$3,'{"pullRequestId":"x"}',$4,$5,$6,$7,'ready',0,1,'admin',now() + interval '1 day') RETURNING id`,
    [
      s.tenantId,
      s.companyId,
      extra.action ?? 'pull_request.merge',
      digest(d),
      extra.type ?? 'human',
      extra.by ?? s.userId,
      extra.run ?? null,
    ],
  );
/** aicos_worker connection bound to one run (as withRunTx does); always rolled back. */
async function asWorker<T>(runId: string, tenantId: string, fn: (c: pg.Client) => Promise<T>) {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
      [tenantId, runId],
    );
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  const t = [a.tenantId, a.companyId];
  ids.other = await one(
    `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos','approver-2','Second')`,
    [],
  );
  await db.su.query(
    `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1,$2,'admin','active')`,
    [a.tenantId, ids.other],
  );
  ids.project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P')`,
    t,
  );
  ids.task = await one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'T',$4)`,
    [...t, ids.project, a.userId],
  );
  ids.agent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'dev-agent','A','E','x',$3,ARRAY['ollama:qwen3:4b'],$4)`,
    [...t, digest(9), a.userId],
  );
  // The run was started by the tenant owner (a.userId).
  ids.run = await one(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by)
     VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','qwen3:4b','x','wf-approvals','{}','{}',$7)`,
    [...t, ids.project, ids.task, ids.agent, digest(9), a.userId],
  );
});
afterAll(async () => db.drop());

describe('approval requests', () => {
  it('mirrors the in-code default policy in SQL when no policy row exists', async () => {
    const r = await db.su.query(`SELECT * FROM approval_policy_now($1, $2, 'no_policy.for_this')`, [
      a.tenantId,
      a.companyId,
    ]);
    expect(r.rows[0]).toEqual({
      version: DEFAULT_POLICY_VERSION,
      required_approvals: DEFAULT_APPROVAL_POLICY.requiredApprovals,
      approver_role: DEFAULT_APPROVAL_POLICY.approverRole,
      expires_after_hours: DEFAULT_APPROVAL_POLICY.expiresAfterHours,
    });
  });

  it('checks action names, the agent run link and the policy snapshot', async () => {
    expect(await sqlState(request(a, 1, { action: 'Merge-PR' }))).toBe('23514');
    expect(await sqlState(request(a, 1, { type: 'agent', by: ids.agent! }))).toBe('23514');
    expect(await sqlState(request(a, 1, { run: ids.run! }))).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO approval_policies (tenant_id, company_id, action, required_approvals, approver_role, expires_after_hours, updated_by)
           VALUES ($1,$2,'pull_request.merge',4,'admin',24,$3)`,
          [a.tenantId, a.companyId, a.userId],
        ),
      ),
    ).toBe('23514');
  });

  it('keeps the request immutable and its lifecycle guarded', async () => {
    const id = (await request(a, 2)).rows[0]!.id;
    expect(
      await sqlState(db.su.query(`UPDATE approval_requests SET target = '{}' WHERE id = $1`, [id])),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `UPDATE approval_requests SET status = 'executed', executed_by = $2, executed_at = now(), execution_result = '{}' WHERE id = $1`,
          [id, a.userId],
        ),
      ),
    ).toBe('23514');
    // The policy snapshot moves only to the company's current policy, back to pending.
    expect(
      await sqlState(
        db.su.query(`UPDATE approval_requests SET required_approvals = 2 WHERE id = $1`, [id]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `UPDATE approval_requests SET required_approvals = 2, policy_version = 1 WHERE id = $1`,
          [id],
        ),
      ),
    ).toBe('23514'); // no such policy exists
    await db.su.query(
      `INSERT INTO approval_policies (tenant_id, company_id, action, required_approvals, approver_role, expires_after_hours, updated_by)
       VALUES ($1,$2,'pull_request.merge',2,'admin',24,$3)`,
      [a.tenantId, a.companyId, a.userId],
    );
    await db.su.query(`UPDATE approval_requests SET expires_at = now() WHERE id = $1`, [id]);
    const rebased = await db.su.query(
      `UPDATE approval_requests SET required_approvals = 2, policy_version = 1 WHERE id = $1
       RETURNING expires_at > now() + interval '23 hours' AND expires_at <= now() + interval '24 hours' AS reset`,
      [id],
    );
    expect(rebased.rows[0].reset).toBe(true); // re-baselining restarts the expiry
    // The expiry only moves earlier otherwise, and never past created_at + 720 hours.
    expect(
      await sqlState(
        db.su.query(
          `UPDATE approval_requests SET expires_at = expires_at + interval '1 hour' WHERE id = $1`,
          [id],
        ),
      ),
    ).toBe('23514');
    await db.su.query(`SET session_replication_role = replica`);
    const capped = await sqlState(
      db.su.query(
        `UPDATE approval_requests SET expires_at = created_at + interval '721 hours' WHERE id = $1`,
        [id],
      ),
    );
    await db.su.query(`SET session_replication_role = DEFAULT`);
    expect(capped).toBe('23514');
    // One open request per action and target; a closed one frees the target.
    expect(await sqlState(request(a, 2))).toBe('23505');
    await db.su.query(`UPDATE approval_requests SET status = 'rejected' WHERE id = $1`, [id]);
    expect(
      await sqlState(
        db.su.query(`UPDATE approval_requests SET status = 'pending' WHERE id = $1`, [id]),
      ),
    ).toBe('23514');
    expect((await request(a, 2)).rows).toHaveLength(1);
  });

  it('enforces separation of duties and append-only decisions in the database', async () => {
    const own = (await request(a, 3)).rows[0]!.id;
    const decide = (req: string, actor: string, v = 0) =>
      db.su.query(
        `INSERT INTO approval_decisions (tenant_id, company_id, request_id, actor_id, decision, reason, policy_version)
         VALUES ($1,$2,$3,$4,'approved','ok',$5) RETURNING id`,
        [a.tenantId, a.companyId, req, actor, v],
      );
    expect(await sqlState(decide(own, a.userId))).toBe('42501');
    const fromAgent = (await request(a, 4, { type: 'agent', by: ids.agent!, run: ids.run! }))
      .rows[0]!.id;
    // The owner started the run that asked: they may not decide it either.
    expect(await sqlState(decide(fromAgent, a.userId))).toBe('42501');
    const d = (await decide(fromAgent, ids.other!)).rows[0]!.id;
    expect(await sqlState(decide(fromAgent, ids.other!))).toBe('23505');
    expect((await decide(fromAgent, ids.other!, 1)).rows).toHaveLength(1); // a new policy version
    expect(
      await sqlState(db.su.query(`UPDATE approval_decisions SET reason = 'x' WHERE id = $1`, [d])),
    ).toBe('42501');
    expect(await sqlState(db.su.query(`DELETE FROM approval_decisions WHERE id = $1`, [d]))).toBe(
      '42501',
    );
  });

  it('grants the runtime only lifecycle columns, within its tenant', async () => {
    const id = (await request(a, 5)).rows[0]!.id;
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await sqlState(c.query(`UPDATE approval_requests SET reason = 'x' WHERE id = $1`, [id])),
      ).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await sqlState(
          c.query(`UPDATE approval_requests SET expires_at = now() + interval '9 days'`),
        ),
      ).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(c.query(`DELETE FROM approval_requests WHERE id = $1`, [id]))).toBe(
        '42501',
      );
    });
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      expect((await c.query(`SELECT 1 FROM approval_requests`)).rowCount).toBe(0);
      expect((await c.query(`SELECT 1 FROM approval_decisions`)).rowCount).toBe(0);
    });
    // A non-member with a forged tenant context sees nothing.
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT 1 FROM approval_requests`)).rowCount).toBe(0);
    });
  });

  it('lets the worker insert only a pending request for its own run, as its agent', async () => {
    const insert = (c: pg.Client, d: number, over: Partial<Record<string, string>> = {}) =>
      c.query(
        `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at, status)
         VALUES ($1,$2,'pull_request.merge','{}',$3,'agent',$4,$5,'ready',0,1,'admin',now() + interval '1 day',$6) RETURNING id`,
        [
          a.tenantId,
          over.company ?? a.companyId,
          digest(d),
          over.agent ?? ids.agent,
          ids.run,
          over.status ?? 'pending',
        ],
      );
    await asWorker(ids.run!, a.tenantId, async (c) => {
      const mine = (await insert(c, 10)).rows[0]!.id;
      // Its own run's requests only: this one and the one arranged above for the same run.
      const seen = await c.query<{ id: string; run_id: string }>(
        `SELECT id, run_id FROM approval_requests`,
      );
      expect(seen.rows.map((x) => x.id)).toContain(mine);
      expect(seen.rows.every((x) => x.run_id === ids.run)).toBe(true);
      expect(seen.rowCount).toBe(2);
      // Only lapsed open requests are updatable, and only to expired.
      expect((await c.query(`UPDATE approval_requests SET status = 'approved'`)).rowCount).toBe(0);
      expect(await sqlState(c.query(`UPDATE approval_requests SET reason = 'x'`))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(insert(c, 11, { status: 'approved' }))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(insert(c, 12, { agent: a.userId }))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(await sqlState(insert(c, 13, { company: b.companyId }))).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(
        await sqlState(
          c.query(
            `INSERT INTO approval_decisions (tenant_id, company_id, request_id, actor_id, decision, reason, policy_version)
             SELECT tenant_id, company_id, id, $1, 'approved', 'x', 0 FROM approval_requests LIMIT 1`,
            [ids.agent],
          ),
        ),
      ).toBe('42501');
    });
    // Besides its own run's requests, the worker sees only lapsed merge requests for pull
    // requests of its own task (to close them, 0015); none exist here, so nothing people raised.
    await asWorker(ids.run!, a.tenantId, async (c) => {
      const r = await c.query<{ requested_by_type: string }>(
        `SELECT requested_by_type FROM approval_requests`,
      );
      expect(r.rows.every((x) => x.requested_by_type === 'agent')).toBe(true);
    });
  });

  it('derives the snapshot and expiry in the database; a forged worker insert gets the policy', async () => {
    // The company policy (set above): 2 approvals, admin, 24 hours, version 1.
    await asWorker(ids.run!, a.tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at, created_at)
         VALUES ($1,$2,'pull_request.merge','{}',$3,'agent',$4,$5,'forged',9,1,'member',now() + interval '1000 days', now() + interval '999 days')
         RETURNING policy_version, required_approvals, approver_role,
                   expires_at <= now() + interval '24 hours' AS within_policy, created_at <= now() AS honest_created`,
        [a.tenantId, a.companyId, digest(20), ids.agent, ids.run],
      );
      expect(r.rows[0]).toEqual({
        policy_version: 1,
        required_approvals: 2,
        approver_role: 'admin',
        within_policy: true,
        honest_created: true,
      });
    });
    // Without a policy row the in-code default applies (version 0, 1 admin, 72 hours).
    await asWorker(ids.run!, a.tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at)
         VALUES ($1,$2,'data.export','{}',$3,'agent',$4,$5,'forged',5,1,'member',now() + interval '1000 days')
         RETURNING policy_version, required_approvals, approver_role,
                   expires_at > now() + interval '71 hours' AND expires_at <= now() + interval '72 hours' AS default_expiry`,
        [a.tenantId, a.companyId, digest(21), ids.agent, ids.run],
      );
      expect(r.rows[0]).toEqual({
        policy_version: 0,
        required_approvals: 1,
        approver_role: 'admin',
        default_expiry: true,
      });
    });
  });

  it("lets the worker close only lapsed open merge requests for its own task's pull requests", async () => {
    const t = [a.tenantId, a.companyId];
    const product = await one(
      `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','P')`,
      t,
    );
    const app = await one(
      `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'app','A')`,
      [...t, product, ids.project],
    );
    const repo = await one(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'github','acme','shop','manual','https://github.com/acme/shop',$4)`,
      [...t, app, a.userId],
    );
    const pr = await one(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,7,'https://github.com/acme/shop/pull/7','b',$6,'main',$6,'open',now())`,
      [...t, repo, ids.task, ids.run, 'a'.repeat(40)],
    );
    const forPr = (d: number, prId: string) =>
      db.su.query<{ id: string }>(
        `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, expires_at)
         VALUES ($1,$2,'pull_request.merge',jsonb_build_object('pullRequestId',$3::text),$4,'human',$5,'ready',0,1,'admin',now() + interval '1 day') RETURNING id`,
        [a.tenantId, a.companyId, prId, digest(d), a.userId],
      );
    // A person raised these; the first two target the run's task pull request.
    const lapsed = (await forPr(30, pr)).rows[0]!.id;
    const live = (await forPr(31, pr)).rows[0]!.id;
    const elsewhere = (await forPr(32, randomUUID())).rows[0]!.id;
    await db.su.query(
      `UPDATE approval_requests SET expires_at = now() - interval '1 minute' WHERE id = ANY($1)`,
      [[lapsed, elsewhere]],
    );
    await asWorker(ids.run!, a.tenantId, async (c) => {
      expect(
        await sqlState(
          c.query(`UPDATE approval_requests SET status = 'approved' WHERE id = $1`, [lapsed]),
        ),
      ).toBe('42501');
    });
    await asWorker(ids.run!, a.tenantId, async (c) => {
      // Visible: only the lapsed request for its own task's pull request, nothing live.
      const seen = await c.query<{ id: string }>(
        `SELECT id FROM approval_requests WHERE requested_by_type = 'human'`,
      );
      expect(seen.rows.map((r) => r.id)).toEqual([lapsed]);
      expect(
        (await c.query(`UPDATE approval_requests SET status = 'expired' WHERE id = $1`, [live]))
          .rowCount,
      ).toBe(0);
      expect(
        (
          await c.query(`UPDATE approval_requests SET status = 'expired' WHERE id = $1`, [
            elsewhere,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (await c.query(`UPDATE approval_requests SET status = 'expired' WHERE id = $1`, [lapsed]))
          .rowCount,
      ).toBe(1);
    });
  });
});
