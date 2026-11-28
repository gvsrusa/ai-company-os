import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateToLatest } from '@aicos/database';
import { createTestDatabase, seedTenant, type Seeded, type TestDatabase } from '../support/db.js';

/**
 * 0057_ci_check_coverage backfill (ADR-0071): reads recorded before check coverage existed are
 * attributed to the stored head; a list of fewer than 100 runs was complete, a list of exactly
 * 100 may have hidden a second page, so its success becomes incomplete; never-read rows stay
 * unread.
 */
let db: TestDatabase;
let a: Seeded;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;
const checks = (n: number, conclusion = 'success') =>
  JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      name: `job-${i}`,
      status: 'completed',
      conclusion,
      url: null,
    })),
  );

beforeAll(async () => {
  db = await createTestDatabase('0054_planning_vault_credentials');
  a = await seedTenant(db.su, 'alpha');
  const t = [a.tenantId, a.companyId];
  const project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P')`,
    t,
  );
  const task = await one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'T',$4)`,
    [...t, project, a.userId],
  );
  const agent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'dev-agent','A','E','x',$3,ARRAY['ollama:qwen3:4b'],$4)`,
    [...t, digest(9), a.userId],
  );
  const run = await one(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by)
     VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','qwen3:4b','x','wf-ci','{}','{}',$7)`,
    [...t, project, task, agent, digest(9), a.userId],
  );
  const product = await one(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','P')`,
    t,
  );
  const app = await one(
    `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'app','A')`,
    [...t, product, project],
  );
  const repo = await one(
    `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
     VALUES ($1,$2,$3,'github','acme','shop','manual','https://github.com/acme/shop',$4)`,
    [...t, app, a.userId],
  );
  const pr = (n: number, status: string, list: string) =>
    one(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, checks, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'b',$8,'main',$8,'open',$9,$10::jsonb,now())`,
      [
        ...t,
        repo,
        task,
        run,
        n,
        `https://github.com/acme/shop/pull/${n}`,
        sha(String(n)),
        status,
        list,
      ],
    );
  ids.small = await pr(1, 'success', checks(3));
  ids.full = await pr(2, 'success', checks(100));
  ids.fullFailing = await pr(3, 'failure', checks(100, 'failure'));
  ids.unread = await pr(4, 'unknown', '[]');
  await migrateToLatest(db.ownerUrl);
}, 120_000);
afterAll(async () => db.drop());

describe('0057 check coverage backfill', () => {
  const row = async (id: string) =>
    (
      await db.su.query<{
        checks_status: string;
        checks_completeness: string | null;
        checks_head_sha: string | null;
        head_sha: string;
      }>(
        `SELECT checks_status, checks_completeness, checks_head_sha, head_sha FROM pull_requests WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  it('keeps a short list complete and attributes it to the stored head', async () => {
    const r = await row(ids.small!);
    expect(r).toMatchObject({ checks_status: 'success', checks_completeness: 'complete' });
    expect(r.checks_head_sha).toBe(r.head_sha);
  });

  it('demotes a possibly truncated success to incomplete; keeps an observed failure', async () => {
    expect(await row(ids.full!)).toMatchObject({
      checks_status: 'incomplete',
      checks_completeness: 'truncated',
    });
    expect(await row(ids.fullFailing!)).toMatchObject({
      checks_status: 'failure',
      checks_completeness: 'truncated',
    });
  });

  it('leaves a never-read pull request unread', async () => {
    expect(await row(ids.unread!)).toMatchObject({
      checks_status: 'unknown',
      checks_completeness: null,
      checks_head_sha: null,
    });
  });

  it('restores FORCE row level security on pull_requests', async () => {
    const r = await db.su.query<{ f: boolean }>(
      `SELECT relforcerowsecurity AS f FROM pg_class WHERE relname = 'pull_requests'`,
    );
    expect(r.rows[0]!.f).toBe(true);
    const o = await db.su.query<{ f: boolean; e: boolean }>(
      `SELECT relforcerowsecurity AS f, relrowsecurity AS e FROM pg_class WHERE relname = 'ci_check_observations'`,
    );
    expect(o.rows[0]).toEqual({ f: true, e: true });
  });
});
