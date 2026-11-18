import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0022_design_systems constraints (DES-002, DES-005, DES-006/008; ADR-0040): design roles are
 * assigned by owners/admins only and required of concept authors and approvers in the database,
 * design system versions are immutable and well-formed, one adoption per project, and an
 * implementation review is decided once, by another person holding the authority to do so.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let member: string;
let director: string;
const s: Record<string, string> = {};
const sha = (c: string) => `sha256:${c.repeat(64)}`;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (q: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(q, params)).rows[0]!.id;

async function addUser(tenant: string, role: string, name: string) {
  const id = await one(
    `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos', $1, $1) RETURNING id`,
    [name],
  );
  await db.su.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1,$2,$3)`, [
    tenant,
    id,
    role,
  ]);
  return id;
}
const rt = <T>(user: string, fn: Parameters<typeof asRuntime<T>>[2]) =>
  asRuntime(db.runtimeUrl, { userId: user, tenantId: a.tenantId }, fn);

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'design-a');
  b = await seedTenant(db.su, 'design-b');
  member = await addUser(a.tenantId, 'member', 'design-member');
  director = await addUser(a.tenantId, 'member', 'design-director');
  await db.su.query(
    `INSERT INTO member_roles (tenant_id, user_id, role, assigned_by) VALUES ($1,$2,'creative_director',$3)`,
    [a.tenantId, director, a.userId],
  );
  s.project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'insights','Insights') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  s.brief = await one(
    `INSERT INTO design_briefs (tenant_id, company_id, project_id, title, problem, audience, journeys, acceptance_criteria, created_by)
     VALUES ($1,$2,$3,'B','p','a','["j"]','["c"]',$4) RETURNING id`,
    [a.tenantId, a.companyId, s.project, a.userId],
  );
  s.artifact = await one(
    `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes)
     VALUES ($1,$2,'prototype','text/html; charset=utf-8',$3,1,'\\x41') RETURNING id`,
    [a.tenantId, a.companyId, sha('a')],
  );
  s.agent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by, design_role)
     VALUES ($1,$2,'designer','D','Designer','x',$3,ARRAY['test:scripted'],$4,'product_designer') RETURNING id`,
    [a.tenantId, a.companyId, sha('a'), a.userId],
  );
  s.plainAgent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'coder','C','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
    [a.tenantId, a.companyId, sha('a'), a.userId],
  );
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const concept = (authorType: string, author: string) =>
  db.su.query(
    `INSERT INTO design_concepts (tenant_id, company_id, brief_id, title, rationale, prototype_artifact_id, author_type, author_id)
     VALUES ($1,$2,$3,'C','r',$4,$5,$6) RETURNING id`,
    [a.tenantId, a.companyId, s.brief, s.artifact, authorType, author],
  );

describe('design roles (DES-002)', () => {
  it('agents hold one of three design roles', async () => {
    expect(
      await sqlState(
        db.su.query(`UPDATE agents SET design_role = 'art_director' WHERE id = $1`, [s.agent]),
      ),
    ).toBe('23514');
  });

  it('only owners and admins assign member roles, as themselves; one row per role', async () => {
    const ins = (by: string, assignedBy = by) =>
      rt(by, (c) =>
        c.query(
          `INSERT INTO member_roles (tenant_id, user_id, role, assigned_by) VALUES ($1,$2,'product_designer',$3)`,
          [a.tenantId, member, assignedBy],
        ),
      );
    expect(await sqlState(ins(member))).toBe('42501');
    expect(await sqlState(ins(a.userId, member))).toBe('42501');
    expect(await sqlState(ins(a.userId))).toBeUndefined();
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO member_roles (tenant_id, user_id, role, assigned_by) VALUES ($1,$2,'creative_director',$2)`,
          [a.tenantId, director],
        ),
      ),
    ).toBe('23505');
    // A person who is not a member of the tenant cannot hold a role there.
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO member_roles (tenant_id, user_id, role, assigned_by) VALUES ($1,$2,'product_designer',$2)`,
          [a.tenantId, b.userId],
        ),
      ),
    ).toBe('23503');
    // Members cannot remove roles; other tenants cannot see them.
    const del = await rt(member, (c) =>
      c.query(`DELETE FROM member_roles WHERE user_id = $1`, [director]),
    );
    expect(del.rowCount).toBe(0);
    const seen = await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, (c) =>
      c.query(`SELECT 1 FROM member_roles`),
    );
    expect(seen.rowCount).toBe(0);
  });

  it('a concept author holds a design role (human or agent)', async () => {
    expect(await sqlState(concept('human', a.userId))).toBe('42501');
    expect(await sqlState(concept('agent', s.plainAgent))).toBe('42501');
    s.agentConcept = (await concept('agent', s.agent)).rows[0].id;
    s.directorConcept = (await concept('human', director)).rows[0].id;
  });

  it('an approval is recorded by an owner/admin or creative director who is not an author', async () => {
    const approve = (by: string, conceptId: string, reviewer = by) =>
      rt(by, (c) =>
        c.query(
          `INSERT INTO design_reviews (tenant_id, company_id, brief_id, concept_id, reviewer_id, decision, notes)
           VALUES ($1,$2,$3,$4,$5,'approved','ok')`,
          [a.tenantId, a.companyId, s.brief, conceptId, reviewer],
        ),
      );
    expect(await sqlState(approve(member, s.agentConcept))).toBe('42501'); // no role
    expect(await sqlState(approve(director, s.directorConcept))).toBe('42501'); // own concept
    expect(await sqlState(approve(a.userId, s.agentConcept))).toBe('42501'); // wrote the brief
    expect(await sqlState(approve(director, s.agentConcept, member))).toBe('42501'); // not as self
    expect(await sqlState(approve(director, s.agentConcept))).toBeUndefined();
  });
});

describe('design systems (DES-005)', () => {
  it('versions are well-formed and immutable; one adoption per project', async () => {
    s.system = await one(
      `INSERT INTO design_systems (tenant_id, company_id, name, created_by) VALUES ($1,$2,'UI',$3) RETURNING id`,
      [a.tenantId, a.companyId, a.userId],
    );
    const version = (semver: string, digest = sha('b'), tokens = '{"c":{}}') =>
      db.su.query(
        `INSERT INTO design_system_versions (tenant_id, company_id, design_system_id, semver, tokens, components, digest, published_by)
         VALUES ($1,$2,$3,$4,$5,'[]',$6,$7) RETURNING id`,
        [a.tenantId, a.companyId, s.system, semver, tokens, digest, a.userId],
      );
    expect(await sqlState(version('1.0'))).toBe('23514');
    expect(await sqlState(version('01.0.0'))).toBe('23514');
    expect(await sqlState(version('1.0.0', 'md5:x'))).toBe('23514');
    expect(await sqlState(version('1.0.0', sha('b'), '[]'))).toBe('23514');
    s.version = (await version('1.0.0')).rows[0].id;
    expect(await sqlState(version('1.0.0'))).toBe('23505');
    expect(
      await sqlState(
        db.su.query(`UPDATE design_system_versions SET digest = $2 WHERE id = $1`, [
          s.version,
          sha('c'),
        ]),
      ),
    ).toBe('42501');
    expect(
      await sqlState(db.su.query(`DELETE FROM design_system_versions WHERE id = $1`, [s.version])),
    ).toBe('42501');
    const adopt = () =>
      db.su.query(
        `INSERT INTO project_design_systems (tenant_id, company_id, project_id, design_system_version_id, adopted_by)
         VALUES ($1,$2,$3,$4,$5)`,
        [a.tenantId, a.companyId, s.project, s.version, a.userId],
      );
    await adopt();
    expect(await sqlState(adopt())).toBe('23505');
    // The runtime may change the adopted version, not the project.
    expect(
      await sqlState(
        rt(a.userId, (c) =>
          c.query(
            `UPDATE project_design_systems SET project_id = gen_random_uuid() WHERE project_id = $1`,
            [s.project],
          ),
        ),
      ),
    ).toBe('42501');
    // Another tenant cannot reference this tenant's version.
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO design_briefs (tenant_id, company_id, project_id, title, problem, audience, journeys, acceptance_criteria, created_by, design_system_version_id)
           VALUES ($1,$2,$3,'B','p','a','["j"]','["c"]',$4,$5)`,
          [b.tenantId, b.companyId, s.project, b.userId, s.version],
        ),
      ),
    ).toBe('23503');
    expect(
      await sqlState(
        db.su.query(`UPDATE design_briefs SET deviation_threshold = 1.5 WHERE id = $1`, [s.brief]),
      ),
    ).toBe('23514');
  });
});

describe('implementation reviews (DES-006/008)', () => {
  beforeAll(async () => {
    const product = await one(
      `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'insights','Insights') RETURNING id`,
      [a.tenantId, a.companyId],
    );
    const app = await one(
      `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'insights-web','Web') RETURNING id`,
      [a.tenantId, a.companyId, product, s.project],
    );
    const repo = await one(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'github','acme','web','manual','https://github.com/acme/web',$4) RETURNING id`,
      [a.tenantId, a.companyId, app, a.userId],
    );
    s.task = await one(
      `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by, design_brief_id) VALUES ($1,$2,$3,'T',$4,$5) RETURNING id`,
      [a.tenantId, a.companyId, s.project, a.userId, s.brief],
    );
    const run = await one(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x','wf-design','{}','{}',$7,'succeeded','completed_unverified',now()) RETURNING id`,
      [a.tenantId, a.companyId, s.project, s.task, s.plainAgent, sha('a'), a.userId],
    );
    s.pr = await one(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,1,'https://github.com/acme/web/pull/1','b',$6,'main',$6,'open',now()) RETURNING id`,
      [a.tenantId, a.companyId, repo, s.task, run, 'a'.repeat(40)],
    );
  });

  const review = (status: string, extra: Record<string, unknown> = {}) => {
    const v = {
      deviation_score: 0.4,
      new_blocking_a11y: 0,
      failure_reason: null,
      ...extra,
    };
    return db.su.query(
      `INSERT INTO design_impl_reviews (tenant_id, company_id, brief_id, concept_id, pull_request_id, html_artifact_id, status, deviation_score, threshold, new_blocking_a11y, failure_reason, renderer, requested_by, head_sha)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0.15,$9,$10,'r',$11,$12) RETURNING id`,
      [
        a.tenantId,
        a.companyId,
        s.brief,
        s.agentConcept,
        s.pr,
        s.artifact,
        status,
        v.deviation_score,
        v.new_blocking_a11y,
        v.failure_reason,
        director,
        (extra.head_sha as string | undefined) ?? 'a'.repeat(40),
      ],
    );
  };

  it('keeps the outcome shapes consistent', async () => {
    expect(await sqlState(review('render_failed'))).toBe('23514');
    expect(
      await sqlState(
        review('render_failed', {
          deviation_score: null,
          new_blocking_a11y: null,
          failure_reason: 'x',
        }),
      ),
    ).toBeUndefined();
    expect(await sqlState(review('passed', { deviation_score: 1.2 }))).toBe('23514');
    expect(await sqlState(review('deviation_approved'))).toBe('23514');
  });

  it('a re-review is decided once, by an authorised person other than the requester', async () => {
    const id = (await review('re_review_required')).rows[0].id as string;
    const decide = (by: string, status = 'deviation_approved', decidedBy = by) =>
      rt(by, (c) =>
        c.query(
          `UPDATE design_impl_reviews SET status = $2, decided_by = $3, decision_notes = 'ok', decided_at = now() WHERE id = $1`,
          [id, status, decidedBy],
        ),
      );
    expect(await sqlState(decide(director))).toBe('23514'); // the requester
    expect(await sqlState(decide(member))).toBe('42501'); // no creative director role
    expect(await sqlState(decide(b.userId))).toBeUndefined(); // other tenant: no row visible
    expect(await sqlState(decide(a.userId, 'passed'))).toBe('23514');
    expect(await sqlState(decide(a.userId, 'deviation_approved', member))).toBe('42501');
    expect(
      await sqlState(
        rt(a.userId, (c) =>
          c.query(`UPDATE design_impl_reviews SET threshold = 1 WHERE id = $1`, [id]),
        ),
      ),
    ).toBe('42501');
    expect((await decide(a.userId)).rowCount).toBe(1);
    // Members without the role cannot decide; the runtime cannot delete.
    const id2 = (await review('re_review_required')).rows[0].id as string;
    const third = await addUser(a.tenantId, 'member', 'design-third');
    expect(
      await sqlState(
        rt(third, (c) =>
          c.query(
            `UPDATE design_impl_reviews SET status = 'deviation_approved', decided_by = $2, decision_notes = 'ok', decided_at = now() WHERE id = $1`,
            [id2, third],
          ),
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlState(
        rt(director, (c) => c.query(`DELETE FROM design_impl_reviews WHERE id = $1`, [id2])),
      ),
    ).toBe('42501');
    // Decided once: the decision is final (asRuntime rolls back, so decide and retry together).
    expect(
      await sqlState(
        rt(a.userId, async (c) => {
          await c.query(
            `UPDATE design_impl_reviews SET status = 'deviation_approved', decided_by = $2, decision_notes = 'ok', decided_at = now() WHERE id = $1`,
            [id, a.userId],
          );
          return c.query(
            `UPDATE design_impl_reviews SET status = 'deviation_rejected' WHERE id = $1`,
            [id],
          );
        }),
      ),
    ).toBe('23514');
  });
  it('the database refuses task acceptance while the design gate blocks (0023)', async () => {
    expect(await sqlState(review('passed', { head_sha: 'short' }))).toBe('23514');
    for (const st of ['ready', 'running', 'in_review'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [s.task, st]);
    const accept = () => db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [s.task]);
    // Reviews left re_review_required by the previous test block acceptance.
    expect(await sqlState(accept())).toBe('23514');
    // Record the rejection directly; the decision guard needs a caller identity.
    await db.su.query(`ALTER TABLE design_impl_reviews DISABLE TRIGGER design_impl_reviews_guard`);
    await db.su.query(
      `UPDATE design_impl_reviews SET status = 'deviation_rejected', decided_by = $1, decision_notes = 'no', decided_at = now()
        WHERE status = 're_review_required'`,
      [a.userId],
    );
    await db.su.query(`ALTER TABLE design_impl_reviews ENABLE TRIGGER design_impl_reviews_guard`);
    // Rejected at head a…: a later passing review of the same head does not supersede it.
    await review('passed', { deviation_score: 0 });
    expect(await sqlState(accept())).toBe('23514');
    // A passing review of a newer head does.
    await review('passed', { deviation_score: 0, head_sha: 'b'.repeat(40) });
    expect(await sqlState(accept())).toBeUndefined();
  });

  it('capability decisions accept the provider_task_held kind', async () => {
    const check = await db.su.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'capability_decisions_kind_check'`,
    );
    expect(check.rows[0]!.def).toContain('provider_task_held');
  });
});
