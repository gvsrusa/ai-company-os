import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateToLatest } from '@aicos/database';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0009_work constraints (ORG-002, ORG-003, WORK-002): hierarchy and reporting cycles, terminal
 * retirement, objective transitions, same-company links, reviewer-only acceptance in the
 * database, and the provenance backfill when upgrading from 0008.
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
const task = (title: string, company = a) =>
  one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,$4,$5)`,
    [
      company.tenantId,
      company.companyId,
      company === a ? ids.project : ids.bProject,
      title,
      company.userId,
    ],
  );

beforeAll(async () => {
  // Arrange pre-0009 work (a capability request and a change proposal with migration tasks),
  // then upgrade, so the backfill runs against real rows.
  db = await createTestDatabase('0008_operations');
  a = await seedTenant(db.su, 'alpha');
  b = await seedTenant(db.su, 'beta');
  const t = [a.tenantId, a.companyId];
  ids.project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'provider','P')`,
    t,
  );
  ids.consumerProject = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'consumer','C')`,
    t,
  );
  ids.bProject = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'other','O')`,
    [b.tenantId, b.companyId],
  );
  ids.product = await one(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','P')`,
    t,
  );
  for (const [k, proj] of [
    ['providerApp', ids.project],
    ['consumerApp', ids.consumerProject],
  ] as const)
    ids[k] = await one(
      `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,$5,$5)`,
      [...t, ids.product, proj, k.toLowerCase()],
    );
  ids.providerTask = await task('Provide orders feed');
  ids.migrationTask = await task('Migrate consumer');
  ids.plainTask = await task('Plain work');
  ids.request = await one(
    `INSERT INTO capability_requests (tenant_id, company_id, requester_project_id, consumer_application_id, provider_application_id,
       provider_project_id, title, requested_outcome, acceptance_criteria, gap_evidence, target_environment, data_classification,
       priority, state, provider_task_id, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,'Orders feed','feed','["works"]','none','staging','internal',2,'accepted',$7,$8)`,
    [
      ...t,
      ids.consumerProject,
      ids.consumerApp,
      ids.providerApp,
      ids.project,
      ids.providerTask,
      a.userId,
    ],
  );
  ids.iface = await one(
    `INSERT INTO interfaces (tenant_id, company_id, application_id, slug, name) VALUES ($1,$2,$3,'orders','Orders')`,
    [...t, ids.providerApp],
  );
  ids.v1 = await one(
    `INSERT INTO interface_versions (tenant_id, company_id, application_id, interface_id, semantic_version, contract_digest, contract, operations, environments, published_by)
     VALUES ($1,$2,$3,$4,'1.0.0',$5,'{}','[]',ARRAY['staging'],$6)`,
    [...t, ids.providerApp, ids.iface, digest(1), a.userId],
  );
  ids.artifact = await one(
    `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes)
     VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,2,'{}'::bytea)`,
    [...t, digest(2)],
  );
  ids.proposal = await one(
    `INSERT INTO change_proposals (tenant_id, company_id, interface_id, application_id, baseline_version_id, candidate_semantic_version,
       candidate_digest, candidate_contract_artifact_id, compatibility, findings, rules_version, known_consumers, coverage_note,
       required_checks, proposed_by)
     VALUES ($1,$2,$3,$4,$5,'2.0.0',$6,$7,'breaking','[]','r1',$8,'note','[]',$9)`,
    [
      ...t,
      ids.iface,
      ids.providerApp,
      ids.v1,
      digest(3),
      ids.artifact,
      JSON.stringify([{ migrationTaskId: ids.migrationTask }, { migrationTaskId: null }]),
      a.userId,
    ],
  );
  await migrateToLatest(db.ownerUrl);
});
afterAll(async () => db.drop());

describe('0009 upgrade backfill (WORK-002)', () => {
  it('records the source of work created by earlier flows', async () => {
    const r = await db.su.query<{ id: string; source: string; source_ref: string | null }>(
      `SELECT id, source, source_ref FROM tasks WHERE id = ANY($1)`,
      [[ids.providerTask, ids.migrationTask, ids.plainTask]],
    );
    const by = Object.fromEntries(r.rows.map((x) => [x.id, x]));
    expect(by[ids.providerTask!]).toMatchObject({
      source: 'capability_request',
      source_ref: ids.request,
    });
    expect(by[ids.migrationTask!]).toMatchObject({
      source: 'change_proposal',
      source_ref: ids.proposal,
    });
    expect(by[ids.plainTask!]).toMatchObject({ source: 'human', source_ref: null });
  });

  it('restores FORCE row level security on every table it touched', async () => {
    const r = await db.su.query<{ relname: string; relforcerowsecurity: boolean }>(
      `SELECT relname, relforcerowsecurity FROM pg_class
        WHERE relname IN ('departments','agents','projects','tasks','capability_requests','change_proposals','memberships','objectives')`,
    );
    expect(r.rows).toHaveLength(8);
    expect(r.rows.every((x) => x.relforcerowsecurity)).toBe(true);
  });
});

describe('0009 constraints', () => {
  it('department hierarchy: same company, no self-parent, no cycle', async () => {
    const dept = (slug: string, parent: string | null, s = a) =>
      one(
        `INSERT INTO departments (tenant_id, company_id, slug, name, parent_department_id) VALUES ($1,$2,$3,$3,$4)`,
        [s.tenantId, s.companyId, slug, parent],
      );
    const root = await dept('root', null);
    const child = await dept('child', root);
    const grand = await dept('grand', child);
    expect(
      await sqlState(
        db.su.query(`UPDATE departments SET parent_department_id = $1 WHERE id = $2`, [
          grand,
          root,
        ]),
      ),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(`UPDATE departments SET parent_department_id = id WHERE id = $1`, [root]),
      ),
    ).toBe('23514');
    const foreign = await dept('foreign', null, b);
    expect(
      await sqlState(
        db.su.query(`UPDATE departments SET parent_department_id = $1 WHERE id = $2`, [
          foreign,
          root,
        ]),
      ),
    ).toBe('23503');
    // Manager must hold a membership in the same tenant.
    expect(
      await sqlState(
        db.su.query(`UPDATE departments SET manager_user_id = $1 WHERE id = $2`, [b.userId, root]),
      ),
    ).toBe('23503');
    const v = await db.su.query(
      `UPDATE departments SET manager_user_id = $1 WHERE id = $2 RETURNING version`,
      [a.userId, root],
    );
    expect(v.rows[0].version).toBe(2);
  });

  it('agents: acyclic reporting line in one company; retirement is terminal', async () => {
    const agent = (slug: string) =>
      one(
        `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
         VALUES ($1,$2,$3,$3,'r','i',$4,ARRAY['ollama:qwen3:4b'],$5)`,
        [a.tenantId, a.companyId, slug, digest(9), a.userId],
      );
    const lead = await agent('lead');
    const dev = await agent('dev');
    await db.su.query(`UPDATE agents SET reports_to_agent_id = $1 WHERE id = $2`, [lead, dev]);
    expect(
      await sqlState(
        db.su.query(`UPDATE agents SET reports_to_agent_id = $1 WHERE id = $2`, [dev, lead]),
      ),
    ).toBe('23514');
    await db.su.query(`UPDATE agents SET status = 'retired' WHERE id = $1`, [lead]);
    expect(
      await sqlState(db.su.query(`UPDATE agents SET status = 'active' WHERE id = $1`, [lead])),
    ).toBe('23514');
  });

  it('objectives: legal status moves only; projects link within the company', async () => {
    const o = await one(
      `INSERT INTO objectives (tenant_id, company_id, title, owner_user_id, created_by) VALUES ($1,$2,'Grow',$3,$3)`,
      [a.tenantId, a.companyId, a.userId],
    );
    expect(
      await sqlState(db.su.query(`UPDATE objectives SET status = 'achieved' WHERE id = $1`, [o])),
    ).toBe('23514');
    await db.su.query(`UPDATE objectives SET status = 'active' WHERE id = $1`, [o]);
    await db.su.query(`UPDATE objectives SET status = 'achieved' WHERE id = $1`, [o]);
    expect(
      await sqlState(db.su.query(`UPDATE objectives SET status = 'active' WHERE id = $1`, [o])),
    ).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO objectives (tenant_id, company_id, title, owner_user_id, created_by) VALUES ($1,$2,'x',$3,$3)`,
          [a.tenantId, a.companyId, b.userId],
        ),
      ),
    ).toBe('23503');
    expect(
      await sqlState(
        db.su.query(`UPDATE projects SET objective_id = $1 WHERE id = $2`, [o, ids.bProject]),
      ),
    ).toBe('23503');
    await db.su.query(`UPDATE projects SET objective_id = $1 WHERE id = $2`, [o, ids.project]);
  });

  it('tasks: reviewer is a member; only the reviewer accepts, even below the API', async () => {
    const t = await task('Needs review');
    expect(
      await sqlState(
        db.su.query(`UPDATE tasks SET reviewer_user_id = $1 WHERE id = $2`, [b.userId, t]),
      ),
    ).toBe('23503');
    expect(
      await sqlState(db.su.query(`UPDATE tasks SET source = 'email' WHERE id = $1`, [t])),
    ).toBe('23514');
    // A second member of tenant A who is not the reviewer.
    const other = (
      await db.su.query<{ id: string }>(
        `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos','sub-other-reviewer','Other') RETURNING id`,
      )
    ).rows[0]!.id;
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1,$2,'member')`,
      [a.tenantId, other],
    );
    await db.su.query(`UPDATE tasks SET reviewer_user_id = $1 WHERE id = $2`, [a.userId, t]);
    for (const s of ['ready', 'running', 'in_review'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [t, s]);
    const accept = (userId: string) =>
      asRuntime(db.runtimeUrl, { userId, tenantId: a.tenantId }, (c) =>
        c.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [t]),
      );
    expect(await sqlState(accept(other))).toBe('42501');
    expect(await sqlState(accept(a.userId))).toBeUndefined();
  });

  it('the runtime may delete generic dependencies but never another tenant’s', async () => {
    const x = await task('x');
    const y = await task('y');
    const z = await task('z', b);
    await db.su.query(
      `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason) VALUES ($1,$2,$3,$4,'r')`,
      [a.tenantId, a.companyId, x, y],
    );
    const del = (tenant: Seeded) =>
      asRuntime(
        db.runtimeUrl,
        { userId: tenant.userId, tenantId: tenant.tenantId },
        async (c) =>
          (await c.query(`DELETE FROM task_dependencies WHERE task_id = $1`, [x])).rowCount,
      );
    expect(await del(b)).toBe(0);
    expect(await del(a)).toBe(1);
    expect(z).toBeTruthy();
  });
});
