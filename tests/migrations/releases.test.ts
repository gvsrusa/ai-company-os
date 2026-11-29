import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0019_releases constraints (LIF-009, OPS-003, KNW-004; ADR-0038): builds (forward-only CI
 * status, finished reported builds), immutable artifacts of succeeded builds, deployments bound
 * to a recorded artifact with the requested → approved → in_progress → succeeded | failed,
 * succeeded → rolled_back state machine, production only with a matching approved
 * deployment.promote request, rollback only by a succeeded rollback deployment, tenant isolation,
 * runtime column grants, gated environments and the new asset relation shapes.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
let app: string;
let otherApp: string;
let repo: string;
let build: string;
let artifact: string;
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

async function addBuild(revision: string, status = 'succeeded', source = 'api') {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO builds (tenant_id, company_id, application_id, repository_id, revision, source, external_id, status, started_at, finished_at, recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),CASE WHEN $8 IN ('succeeded','failed','cancelled') THEN now() END,$9) RETURNING id`,
      [a.tenantId, a.companyId, app, repo, revision, source, randomUUID(), status, a.userId],
    )
  ).rows[0]!.id;
}
async function addArtifact(buildId: string, digest: string, name = 'orders-api') {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO artifacts_built (tenant_id, company_id, build_id, name, digest, kind, created_by)
       VALUES ($1,$2,$3,$4,$5,'container',$6) RETURNING id`,
      [a.tenantId, a.companyId, buildId, name, digest, a.userId],
    )
  ).rows[0]!.id;
}
async function addDeployment(
  env: string,
  revision: string,
  buildId: string,
  artifactId: string,
  digest: string,
  rollsBack: string | null = null,
  restores: string | null = null,
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id, build_id, artifact_id, revision, artifact_digest, rolls_back_deployment_id, restores_deployment_id, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$12,$11) RETURNING id`,
      [
        a.tenantId,
        a.companyId,
        app,
        env,
        repo,
        buildId,
        artifactId,
        revision,
        digest,
        rollsBack,
        a.userId,
        restores,
      ],
    )
  ).rows[0]!.id;
}
const promote = (id: string, approval: string | null = null) =>
  db.su.query(
    `UPDATE deployments SET status = 'approved', promoted_by = $2, provider = 'none', started_at = now(), approval_request_id = $3 WHERE id = $1`,
    [id, a.userId, approval],
  );
const status = (id: string, s: string) =>
  db.su.query(
    `UPDATE deployments SET status = $2, finished_at = CASE WHEN $2 IN ('succeeded','failed','rolled_back') THEN now() END WHERE id = $1`,
    [id, s],
  );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'rel-alpha');
  b = await seedTenant(db.su, 'rel-beta');
  const proj = await db.su.query(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  const prod = await db.su.query(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'prod','Prod') RETURNING id`,
    [a.tenantId, a.companyId],
  );
  const mk = async (slug: string) =>
    (
      await db.su.query(
        `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,$5,'App') RETURNING id`,
        [a.tenantId, a.companyId, prod.rows[0].id, proj.rows[0].id, slug],
      )
    ).rows[0].id as string;
  app = await mk('app-one');
  otherApp = await mk('app-two');
  repo = (
    await db.su.query(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by) VALUES ($1,$2,$3,'local_git','acme','orders','manual','file:///srv/git/acme/orders',$4) RETURNING id`,
      [a.tenantId, a.companyId, app, a.userId],
    )
  ).rows[0].id;
  build = await addBuild(sha('1'));
  artifact = await addArtifact(build, dg('a'));
});
afterAll(async () => db?.drop());

/** The production deployment live now (ADR-0084), as a promotion approval binds it. */
const liveProduction = async () => {
  const r = await db.su.query<{ id: string; revision: string }>(
    `SELECT id, revision FROM deployments WHERE application_id = $1 AND environment = 'production'
       AND status = 'succeeded' ORDER BY finished_at DESC NULLS LAST, created_at DESC, id DESC LIMIT 1`,
    [app],
  );
  const live = r.rows[0];
  return live ? { deploymentId: live.id, revision: live.revision } : null;
};

describe('builds and artifacts', () => {
  it('bind a repository of the same application; reported builds are finished', async () => {
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO builds (tenant_id, company_id, application_id, repository_id, revision, source, status, started_at, finished_at, recorded_by)
           VALUES ($1,$2,$3,$4,$5,'api','succeeded',now(),now(),$6)`,
          [a.tenantId, a.companyId, otherApp, repo, sha('2'), a.userId],
        ),
      ),
    ).toBe('23503');
    expect(await sqlState(addBuild(sha('2'), 'in_progress', 'api'))).toBe('23514');
    expect(await sqlState(addBuild('main'))).toBe('23514');
    // A CI run needs its external id.
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO builds (tenant_id, company_id, application_id, repository_id, revision, source, status, recorded_by)
           VALUES ($1,$2,$3,$4,$5,'github_actions','queued',$6)`,
          [a.tenantId, a.companyId, app, repo, sha('2'), a.userId],
        ),
      ),
    ).toBe('23514');
  });

  it('CI builds move forward only; finished builds are final', async () => {
    const ci = await addBuild(sha('3'), 'in_progress', 'github_actions');
    expect(
      await sqlState(db.su.query(`UPDATE builds SET status = 'queued' WHERE id = $1`, [ci])),
    ).toBe('23514');
    await db.su.query(
      `UPDATE builds SET status = 'failed', conclusion = 'startup_failure', finished_at = now() WHERE id = $1`,
      [ci],
    );
    const v = await db.su.query(`SELECT version FROM builds WHERE id = $1`, [ci]);
    expect(v.rows[0].version).toBe(2);
    expect(
      await sqlState(
        db.su.query(
          `UPDATE builds SET status = 'succeeded', conclusion = 'success' WHERE id = $1`,
          [ci],
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlState(db.su.query(`UPDATE builds SET revision = $2 WHERE id = $1`, [ci, sha('4')])),
    ).toBe('23514');
    expect(await sqlState(db.su.query(`DELETE FROM builds WHERE id = $1`, [ci]))).toBe('42501');
  });

  it('artifacts come only from succeeded builds and are immutable', async () => {
    const failed = await addBuild(sha('5'), 'failed');
    expect(await sqlState(addArtifact(failed, dg('b')))).toBe('23514');
    expect(await sqlState(addArtifact(build, 'sha256:abc', 'x'))).toBe('23514');
    expect(await sqlState(addArtifact(build, dg('c'), 'orders-api'))).toBe('23505');
    expect(
      await sqlState(
        db.su.query(`UPDATE artifacts_built SET digest = $2 WHERE id = $1`, [artifact, dg('d')]),
      ),
    ).toBe('42501');
  });
});

describe('deployments', () => {
  it('bind a recorded artifact of a succeeded build at that revision', async () => {
    expect(await sqlState(addDeployment('staging', sha('1'), build, artifact, dg('f')))).toBe(
      '23514',
    );
    expect(await sqlState(addDeployment('staging', sha('9'), build, artifact, dg('a')))).toBe(
      '23514',
    );
    expect(await sqlState(addDeployment('staging', sha('1'), build, artifact, dg('a')))).toBe(
      undefined,
    );
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id, build_id, artifact_id, revision, artifact_digest, status, requested_by)
           VALUES ($1,$2,$3,'staging',$4,$5,$6,$7,$8,'approved',$9)`,
          [a.tenantId, a.companyId, app, repo, build, artifact, sha('1'), dg('a'), a.userId],
        ),
      ),
    ).toBe('23514');
  });

  it('follow the state machine; finished deployments do not change', async () => {
    const d = await addDeployment('development', sha('1'), build, artifact, dg('a'));
    expect(await sqlState(status(d, 'in_progress'))).toBe('23514');
    await promote(d);
    // One promotion in flight per application and environment.
    const d2 = await addDeployment('development', sha('1'), build, artifact, dg('a'));
    expect(await sqlState(promote(d2))).toBe('23505');
    expect(await sqlState(status(d, 'succeeded'))).toBe('23514');
    await status(d, 'in_progress');
    expect(
      await sqlState(
        db.su.query(`UPDATE deployments SET artifact_digest = $2 WHERE id = $1`, [d, dg('a')]),
      ),
    ).toBeUndefined();
    expect(
      await sqlState(
        db.su.query(`UPDATE deployments SET revision = $2 WHERE id = $1`, [d, sha('2')]),
      ),
    ).toBe('23514');
    await status(d, 'failed');
    expect(
      await sqlState(db.su.query(`UPDATE deployments SET status_detail = 'x' WHERE id = $1`, [d])),
    ).toBe('23514');
    expect(await sqlState(status(d, 'rolled_back'))).toBe('23514');
    expect(await sqlState(db.su.query(`DELETE FROM deployments WHERE id = $1`, [d]))).toBe('42501');
  });

  it('never leave requested in production without a matching approved deployment.promote', async () => {
    const d = await addDeployment('production', sha('1'), build, artifact, dg('a'));
    expect(await sqlState(promote(d))).toBe('23514');
    const req = async (target: Record<string, unknown>, st = 'approved') =>
      (
        await db.su.query<{ id: string }>(
          `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, expires_at, status)
           VALUES ($1,$2,'deployment.promote',$3,$4,'human',$5,'ship',0,1,'admin',now() + interval '1 hour',$6) RETURNING id`,
          [
            a.tenantId,
            a.companyId,
            JSON.stringify(target),
            `sha256:${randomUUID().replace(/-/g, '').padEnd(64, '0')}`,
            a.userId,
            st,
          ],
        )
      ).rows[0]!.id;
    const legacy = {
      deploymentId: d,
      applicationId: app,
      environment: 'production',
      revision: sha('1'),
      artifactDigest: dg('a'),
    };
    const exact = { ...legacy, replaces: await liveProduction() };
    // ADR-0084: a production approval names the release it replaces, and it must be live.
    expect(await sqlState(promote(d, await req(legacy)))).toBe('23514');
    expect(
      await sqlState(
        promote(d, await req({ ...exact, replaces: { deploymentId: d, revision: sha('1') } })),
      ),
    ).toBe('23514');
    expect(await sqlState(promote(d, await req({ ...exact, artifactDigest: dg('e') })))).toBe(
      '23514',
    );
    expect(await sqlState(promote(d, await req({ ...exact, environment: 'staging' })))).toBe(
      '23514',
    );
    expect(await sqlState(promote(d, await req(exact, 'pending')))).toBe('23514');
    const ok = await req(exact);
    expect(await sqlState(promote(d, ok))).toBeUndefined();
    expect(
      await sqlState(
        db.su.query(`UPDATE deployments SET approval_request_id = NULL WHERE id = $1`, [d]),
      ),
    ).toBe('23514');
    await status(d, 'in_progress');
    await status(d, 'failed');
  });

  it('roll back only the live deployment, to a revision deployed there before', async () => {
    const b2 = await addBuild(sha('6'));
    const a2 = await addArtifact(b2, dg('6'));
    const b3 = await addBuild(sha('8'));
    const a3 = await addArtifact(b3, dg('8'));
    const live = async (rev: string, bId: string, aId: string, digest: string, back?: string) => {
      const id = await addDeployment('staging', rev, bId, aId, digest, back ?? null);
      await promote(id);
      await status(id, 'in_progress');
      await status(id, 'succeeded');
      return id;
    };
    const earlier = await live(sha('1'), build, artifact, dg('a'));
    const first = await addDeployment('staging', sha('6'), b2, a2, dg('6'));
    // Not yet succeeded: nothing to roll back.
    expect(
      await sqlState(addDeployment('staging', sha('1'), build, artifact, dg('a'), first)),
    ).toBe('23514');
    await promote(first);
    await status(first, 'in_progress');
    await status(first, 'succeeded');
    expect(await sqlState(status(first, 'rolled_back'))).toBe('23514');
    // Same revision, another environment, a deployment that is no longer live, or a revision
    // never deployed there: all refused.
    expect(await sqlState(addDeployment('staging', sha('6'), b2, a2, dg('6'), first))).toBe(
      '23514',
    );
    expect(
      await sqlState(addDeployment('production', sha('1'), build, artifact, dg('a'), first)),
    ).toBe('23514');
    expect(await sqlState(addDeployment('staging', sha('6'), b2, a2, dg('6'), earlier))).toBe(
      '23514',
    );
    expect(await sqlState(addDeployment('staging', sha('8'), b3, a3, dg('8'), first))).toBe(
      '23514',
    );
    // A rollback names the exact earlier deployment it restores (migration 0065).
    expect(
      await sqlState(addDeployment('staging', sha('1'), build, artifact, dg('a'), first)),
    ).toBe('23514');
    const back = await addDeployment('staging', sha('1'), build, artifact, dg('a'), first, earlier);
    await promote(back);
    await status(back, 'in_progress');
    await status(back, 'succeeded');
    expect(await sqlState(status(first, 'rolled_back'))).toBeUndefined();
  });

  it('take a GitHub outcome only from GitHub, and fail an approved one only when abandoned', async () => {
    const d = await addDeployment('development', sha('1'), build, artifact, dg('a'));
    await db.su.query(
      `UPDATE deployments SET status = 'approved', promoted_by = $2, provider = 'github', started_at = now() WHERE id = $1`,
      [d, a.userId],
    );
    expect(await sqlState(status(d, 'failed'))).toBe('23514');
    await db.su.query(`SELECT set_config('app.deployment_outcome', 'abandon', false)`);
    try {
      expect(await sqlState(status(d, 'failed'))).toBeUndefined();
    } finally {
      await db.su.query(`SELECT set_config('app.deployment_outcome', '', false)`);
    }
    const g = await addDeployment('development', sha('1'), build, artifact, dg('a'));
    await db.su.query(
      `UPDATE deployments SET status = 'approved', promoted_by = $2, provider = 'github', started_at = now() WHERE id = $1`,
      [g, a.userId],
    );
    await db.su.query(
      `UPDATE deployments SET status = 'in_progress', external_id = '7' WHERE id = $1`,
      [g],
    );
    // A person's report is not GitHub's answer.
    expect(await sqlState(status(g, 'succeeded'))).toBe('23514');
    expect(await sqlState(status(g, 'failed'))).toBe('23514');
    await db.su.query(`SELECT set_config('app.deployment_outcome', 'github', false)`);
    try {
      expect(await sqlState(status(g, 'succeeded'))).toBeUndefined();
    } finally {
      await db.su.query(`SELECT set_config('app.deployment_outcome', '', false)`);
    }
  });

  it('refuses production success reported by the person who asked for it', async () => {
    const d = await addDeployment('production', sha('1'), build, artifact, dg('a'));
    const req = (
      await db.su.query<{ id: string }>(
        `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, expires_at, status)
         VALUES ($1,$2,'deployment.promote',$3,$4,'human',$5,'ship',0,1,'admin',now() + interval '1 hour','approved') RETURNING id`,
        [
          a.tenantId,
          a.companyId,
          JSON.stringify({
            deploymentId: d,
            applicationId: app,
            environment: 'production',
            revision: sha('1'),
            artifactDigest: dg('a'),
            replaces: await liveProduction(),
          }),
          `sha256:${'7'.repeat(64)}`,
          a.userId,
        ],
      )
    ).rows[0]!.id;
    await promote(d, req);
    await status(d, 'in_progress');
    const asA = (sqlText: string, params: unknown[]) =>
      asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, (c) =>
        sqlState(c.query(sqlText, params)),
      );
    expect(
      await asA(`UPDATE deployments SET status = 'succeeded', finished_at = now() WHERE id = $1`, [
        d,
      ]),
    ).toBe('23514');
  });

  it('are isolated by tenant and updatable only in their promotion columns', async () => {
    const d = await addDeployment('staging', sha('1'), build, artifact, dg('a'));
    await asRuntime(db.runtimeUrl, { userId: b.userId, tenantId: b.tenantId }, async (c) => {
      for (const t of ['builds', 'artifacts_built', 'deployments'])
        expect((await c.query(`SELECT id FROM ${t}`)).rows, t).toEqual([]);
      expect(
        (await c.query(`UPDATE deployments SET status_detail = 'x' WHERE id = $1`, [d])).rowCount,
      ).toBe(0);
    });
    const asA = (sqlText: string, params: unknown[]) =>
      asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, (c) =>
        sqlState(c.query(sqlText, params)),
      );
    expect(await asA(`SELECT id FROM deployments WHERE id = $1`, [d])).toBeUndefined();
    expect(await asA(`UPDATE deployments SET requested_by = $2 WHERE id = $1`, [d, b.userId])).toBe(
      '42501',
    );
    expect(await asA(`UPDATE builds SET revision = $2 WHERE id = $1`, [build, sha('7')])).toBe(
      '42501',
    );
    // An insert in another person's name is refused by RLS.
    expect(
      await asA(
        `INSERT INTO deployments (tenant_id, company_id, application_id, environment, repository_id, build_id, artifact_id, revision, artifact_digest, requested_by)
         VALUES ($1,$2,$3,'staging',$4,$5,$6,$7,$8,$9)`,
        [a.tenantId, a.companyId, app, repo, build, artifact, sha('1'), dg('a'), b.userId],
      ),
    ).toBe('42501');
    // A promotion names the person in context.
    expect(
      await asA(
        `UPDATE deployments SET status = 'approved', promoted_by = $2, provider = 'none', started_at = now() WHERE id = $1`,
        [d, b.userId],
      ),
    ).toBe('42501');
    expect(
      await asA(
        `UPDATE deployments SET status = 'approved', promoted_by = $2, provider = 'none', started_at = now() WHERE id = $1`,
        [d, a.userId],
      ),
    ).toBeUndefined();
  });
});

describe('gated environments and asset relations', () => {
  it('gate deployment.promote only, always including production', async () => {
    const put = (action: string, envs: string[]) =>
      db.su.query(
        `INSERT INTO approval_policies (tenant_id, company_id, action, required_approvals, approver_role, expires_after_hours, gated_environments, updated_by)
         VALUES ($1,$2,$3,1,'admin',24,$4,$5)
         ON CONFLICT (tenant_id, company_id, action) DO UPDATE SET gated_environments = EXCLUDED.gated_environments`,
        [a.tenantId, a.companyId, action, envs, a.userId],
      );
    expect(await sqlState(put('pull_request.merge', ['production']))).toBe('23514');
    expect(await sqlState(put('deployment.promote', ['staging']))).toBe('23514');
    expect(await sqlState(put('deployment.promote', ['production', 'qa']))).toBe('23514');
    expect(await sqlState(put('deployment.promote', ['staging', 'production']))).toBeUndefined();
    // The database refuses an unapproved promotion to a gated environment too.
    const d = await addDeployment('staging', sha('1'), build, artifact, dg('a'));
    expect(await sqlState(promote(d))).toBe('23514');
    await put('deployment.promote', ['production']);
    expect(await sqlState(promote(d))).toBeUndefined();
  });

  it('relate built artifacts to their application, repository and deployment', async () => {
    const d = await addDeployment('staging', sha('1'), build, artifact, dg('a'));
    const rel = (ft: string, fid: string, r: string, tt: string, tid: string) =>
      db.su.query(
        `INSERT INTO asset_relations (tenant_id, company_id, from_type, from_id, relation, to_type, to_id, origin, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'catalog',$8)`,
        [a.tenantId, a.companyId, ft, fid, r, tt, tid, a.userId],
      );
    expect(
      await sqlState(rel('application', app, 'produces', 'artifact', artifact)),
    ).toBeUndefined();
    expect(
      await sqlState(rel('artifact', artifact, 'built_from', 'repository', repo)),
    ).toBeUndefined();
    expect(
      await sqlState(rel('artifact', artifact, 'deployed_as', 'deployment', d)),
    ).toBeUndefined();
    expect(await sqlState(rel('application', app, 'deployed_as', 'deployment', d))).toBe('23514');
    expect(
      await sqlState(rel('artifact', artifact, 'deployed_as', 'deployment', randomUUID())),
    ).toBe('23503');
  });
});
