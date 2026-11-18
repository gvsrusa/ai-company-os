import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';
import { pgUrl } from '../support/env.js';

/**
 * 0011_knowledge constraints (KNW-001..009): authority rules as CHECKs (whoever writes), scope in
 * the same company, immutable content and terminal lifecycle, restricted visibility by role, and
 * the run-bound worker reading its company's non-restricted items only, never writing.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const ids: Record<string, string> = {};
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;

interface Item {
  kind?: string;
  author_type?: string;
  author_id?: string;
  source_type?: string;
  source_uri?: string | null;
  classification?: string;
  scope_type?: string;
  scope_id?: string;
  title?: string;
  body?: string;
  company_id?: string;
}
const insert = (client: pg.Client, i: Item, s: Seeded = a) =>
  client.query<{ id: string }>(
    `INSERT INTO knowledge_items (tenant_id, company_id, scope_type, scope_id, kind, title, body,
       source_type, source_uri, classification, author_type, author_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [
      s.tenantId,
      i.company_id ?? s.companyId,
      i.scope_type ?? 'company',
      i.scope_id ?? i.company_id ?? s.companyId,
      i.kind ?? 'summary',
      i.title ?? 'Orders API pagination',
      i.body ?? 'The orders API pages with a cursor.',
      i.source_type ?? 'human',
      i.source_uri === undefined ? null : i.source_uri,
      i.classification ?? 'internal',
      i.author_type ?? 'human',
      i.author_id ?? s.userId,
    ],
  );
const item = async (i: Item, s: Seeded = a) => (await insert(db.su, i, s)).rows[0]!.id;

async function asWorker<T>(
  ctx: { tenantId: string; runId: string },
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenantId]);
    await c.query(`SELECT set_config('app.run_id', $1, true)`, [ctx.runId]);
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
  ids.project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'one','One')`,
    [a.tenantId, a.companyId],
  );
  ids.bProject = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'other','O')`,
    [b.tenantId, b.companyId],
  );
  ids.agent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, allowed_tools, model_routes, created_by)
     VALUES ($1,$2,'scribe','Scribe','Writer','Write',$3,ARRAY['knowledge_search'],ARRAY['ollama:qwen3:4b'],$4)`,
    [a.tenantId, a.companyId, `sha256:${'a'.repeat(64)}`, a.userId],
  );
  ids.task = await one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, state, created_by) VALUES ($1,$2,$3,'T','running',$4)`,
    [a.tenantId, a.companyId, ids.project, a.userId],
  );
  ids.run = await one(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by)
     VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','qwen3:4b','ollama-chat@1','wf-knowledge','{}',ARRAY['knowledge_search'],$7)`,
    [
      a.tenantId,
      a.companyId,
      ids.project,
      ids.task,
      ids.agent,
      `sha256:${'a'.repeat(64)}`,
      a.userId,
    ],
  );
  ids.otherCompany = await one(
    `INSERT INTO companies (tenant_id, slug, name) VALUES ($1,'second-co','Second')`,
    [a.tenantId],
  );
});
afterAll(async () => db.drop());

describe('authority rules (KNW-008) hold for every writer', () => {
  it('an agent can record only summaries and inferences', async () => {
    const agent = (kind: string) =>
      sqlState(
        insert(db.su, {
          kind,
          author_type: 'agent',
          author_id: ids.agent,
          source_type: 'repository',
          source_uri: 'https://example.test/repo',
        }),
      );
    expect(await agent('fact')).toBe('23514');
    expect(await agent('decision')).toBe('23514');
    expect(await agent('summary')).toBeUndefined();
    expect(await agent('inference')).toBeUndefined();
  });
  it('a decision needs a person', async () => {
    expect(await sqlState(insert(db.su, { kind: 'decision', author_type: 'service' }))).toBe(
      '23514',
    );
    expect(await sqlState(insert(db.su, { kind: 'decision', author_type: 'human' }))).toBe(
      undefined,
    );
  });
  it('a fact needs a source URI or an authoritative source type', async () => {
    expect(await sqlState(insert(db.su, { kind: 'fact', source_type: 'human' }))).toBe('23514');
    expect(await sqlState(insert(db.su, { kind: 'fact', source_type: 'run_output' }))).toBe(
      '23514',
    );
    expect(await sqlState(insert(db.su, { kind: 'fact', source_type: 'api_spec' }))).toBe(
      undefined,
    );
    expect(
      await sqlState(
        insert(db.su, { kind: 'fact', source_type: 'human', source_uri: 'https://wiki.test/p' }),
      ),
    ).toBeUndefined();
  });
  it('bounds the body at 50 KB and keeps the scope inside the company', async () => {
    expect(await sqlState(insert(db.su, { body: 'x'.repeat(51_200) }))).toBeUndefined();
    expect(await sqlState(insert(db.su, { body: 'é'.repeat(25_601) }))).toBe('23514');
    expect(
      await sqlState(insert(db.su, { scope_type: 'project', scope_id: ids.project })),
    ).toBeUndefined();
    expect(await sqlState(insert(db.su, { scope_type: 'project', scope_id: ids.bProject }))).toBe(
      '23503',
    );
    expect(await sqlState(insert(db.su, { scope_type: 'agent', scope_id: ids.project }))).toBe(
      '23503',
    );
    // The scope trigger refuses it first; the CHECK backs it up.
    expect(await sqlState(insert(db.su, { scope_type: 'company', scope_id: ids.project }))).toBe(
      '23503',
    );
  });
});

describe('lifecycle', () => {
  it('content is immutable; only the lifecycle moves and terminal states are closed', async () => {
    const id = await item({});
    const upd = (set: string, params: unknown[] = []) =>
      sqlState(db.su.query(`UPDATE knowledge_items SET ${set} WHERE id = $1`, [id, ...params]));
    expect(await upd(`body = 'changed'`)).toBe('23514');
    expect(await upd(`status = 'stale'`)).toBeUndefined();
    expect(await upd(`status = 'current'`)).toBeUndefined();
    expect(await upd(`status = 'superseded'`)).toBe('23514'); // needs superseded_by
    expect(await upd(`status = 'invalidated'`)).toBe('23514'); // needs reason, by, at
    expect(
      await upd(
        `status = 'invalidated', invalidation_reason = 'wrong', invalidated_by = $2, invalidated_at = now()`,
        [a.userId],
      ),
    ).toBeUndefined();
    expect(await upd(`status = 'current', invalidation_reason = NULL`)).toBe('23514');
    const v = await db.su.query(`SELECT version FROM knowledge_items WHERE id = $1`, [id]);
    expect(v.rows[0].version).toBe(4);
  });
  it('supersedes only with a successor in the same company', async () => {
    const old = await item({});
    const next = await item({});
    const foreign = await item({}, b);
    const upd = (succ: string) =>
      sqlState(
        db.su.query(
          `UPDATE knowledge_items SET status = 'superseded', superseded_by = $2 WHERE id = $1`,
          [old, succ],
        ),
      );
    expect(await upd(foreign)).toBe('23503');
    expect(await upd(old)).toBe('23514');
    expect(await upd(next)).toBeUndefined();
  });
});

describe('visibility and privileges', () => {
  it('restricted items are visible to owners and admins only', async () => {
    const restricted = await item({ classification: 'restricted', title: 'Salary bands' });
    const member = await one(
      `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('iss','k-member','M')`,
      [],
    );
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1,$2,'member','active')`,
      [a.tenantId, member],
    );
    const sees = (userId: string) =>
      asRuntime(
        db.runtimeUrl,
        { userId, tenantId: a.tenantId },
        async (c) =>
          (await c.query(`SELECT id FROM knowledge_items WHERE id = $1`, [restricted])).rowCount,
      );
    expect(await sees(a.userId)).toBe(1);
    expect(await sees(member)).toBe(0);
    // A member cannot write a restricted item either.
    expect(
      await asRuntime(db.runtimeUrl, { userId: member, tenantId: a.tenantId }, (c) =>
        sqlState(insert(c, { classification: 'restricted', author_id: member })),
      ),
    ).toBe('42501');
    // Another tenant sees nothing.
    expect(
      await asRuntime(
        db.runtimeUrl,
        { userId: b.userId, tenantId: b.tenantId },
        async (c) =>
          (await c.query(`SELECT id FROM knowledge_items WHERE tenant_id = $1`, [a.tenantId]))
            .rowCount,
      ),
    ).toBe(0);
  });
  it('the runtime changes only lifecycle columns', async () => {
    const id = await item({});
    const as = <T>(fn: (c: pg.Client) => Promise<T>) =>
      asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, fn);
    for (const set of [
      `body = 'x'`,
      `kind = 'fact'`,
      `author_type = 'agent'`,
      `classification = 'public'`,
    ])
      expect(
        await as((c) => sqlState(c.query(`UPDATE knowledge_items SET ${set} WHERE id = $1`, [id]))),
      ).toBe('42501');
    expect(
      await as((c) => sqlState(c.query(`DELETE FROM knowledge_items WHERE id = $1`, [id]))),
    ).toBe('42501');
    expect(
      await as(
        async (c) =>
          (await c.query(`UPDATE knowledge_items SET status = 'stale' WHERE id = $1`, [id]))
            .rowCount,
      ),
    ).toBe(1);
  });
  it('the worker reads its run company’s non-restricted items and writes nothing', async () => {
    const visible = await item({ classification: 'confidential', title: 'Visible' });
    const restricted = await item({ classification: 'restricted', title: 'Hidden' });
    const otherCompany = await item({ company_id: ids.otherCompany, title: 'Other company' });
    const ctx = { tenantId: a.tenantId, runId: ids.run! };
    const seen = await asWorker(ctx, async (c) =>
      (await c.query<{ id: string }>(`SELECT id FROM knowledge_items`)).rows.map((r) => r.id),
    );
    expect(seen).toContain(visible);
    expect(seen).not.toContain(restricted);
    expect(seen).not.toContain(otherCompany);
    expect(
      await asWorker(ctx, (c) =>
        sqlState(insert(c, { kind: 'summary', author_type: 'agent', author_id: ids.agent })),
      ),
    ).toBe('42501');
    expect(
      await asWorker(ctx, (c) =>
        sqlState(c.query(`UPDATE knowledge_items SET status = 'stale' WHERE id = $1`, [visible])),
      ),
    ).toBe('42501');
    // A run id from another tenant reads nothing.
    expect(
      await asWorker(
        { tenantId: b.tenantId, runId: ids.run! },
        async (c) => (await c.query(`SELECT id FROM knowledge_items`)).rowCount,
      ),
    ).toBe(0);
  });
  it('ranks title matches above body matches', async () => {
    await item({ title: 'Refund policy', body: 'Customers get their money back within 30 days.' });
    await item({ title: 'Billing notes', body: 'A refund is issued by finance.' });
    const r = await db.su.query<{ title: string }>(
      `SELECT title FROM knowledge_items, websearch_to_tsquery('english', 'refund') q
        WHERE search @@ q ORDER BY ts_rank_cd(search, q) DESC`,
    );
    expect(r.rows.map((x) => x.title)).toEqual(['Refund policy', 'Billing notes']);
  });
});
