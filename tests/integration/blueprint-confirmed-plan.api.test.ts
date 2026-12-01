import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlueprintPlan, BlueprintVersionSummary, InvitationCreated } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0154: a blueprint is applied exactly as the founder previewed it. The dry run returns a
 * `planDigest` binding tenant, target company, immutable version, policy choice and every
 * planned action with its effective values; the apply recomputes the plan under the same lock
 * and changes nothing unless the digest matches. Real PostgreSQL (RLS) and Keycloak.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeOwner: ApiClient;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let version: string;
let version2: string;

const path = (companyId: string) => `/v1/companies/${companyId}/apply-blueprint`;
const company = async (slug: string) =>
  (await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)).body
    .id as string;
const preview = async (companyId: string, versionId = version, allowWeakerPolicies = false) =>
  BlueprintPlan.parse(
    (
      await alice
        .post(path(companyId), { versionId, dryRun: true, allowWeakerPolicies }, h)
        .expect(200)
    ).body,
  );
const applyWith = (
  companyId: string,
  planDigest: string,
  versionId = version,
  allowWeakerPolicies = false,
  as: ApiClient = nativeOwner,
) => as.post(path(companyId), { versionId, allowWeakerPolicies, planDigest }, h);
const count = async (table: string, companyId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`,
      [companyId],
    )
  ).rows[0]!.n;
const blueprintAudits = async (companyId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events WHERE (resource_id::text = $1 OR event_metadata->>'companyId' = $1) AND (action = 'blueprint.applied' OR event_metadata ? 'blueprintVersionId')`,
      [companyId],
    )
  ).rows[0]!.n;
/** Nothing of the blueprint was written to this company. */
async function untouched(companyId: string, policies = 0) {
  expect(await count('departments', companyId)).toBe(0);
  expect(await count('approval_policies', companyId)).toBe(policies);
  expect(await count('blueprint_applications', companyId)).toBe(0);
  expect(await blueprintAudits(companyId)).toBe(0);
}
const setMergePolicy = (companyId: string, requiredApprovals: number) =>
  alice
    .put(
      `/v1/companies/${companyId}/approval-policies/pull_request.merge`,
      { requiredApprovals, approverRole: 'admin', expiresAfterHours: 72 },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  nativeOwner = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'bp-confirm');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);

  // Source: one department, a stricter merge policy and a weaker http.write policy.
  const src = await company('bp-confirm-src');
  await alice
    .post(`/v1/companies/${src}/departments`, { slug: 'eng', name: 'Engineering' }, h)
    .expect(201);
  await setMergePolicy(src, 2);
  await alice
    .put(
      `/v1/companies/${src}/approval-policies/http.write`,
      { requiredApprovals: 1, approverRole: 'member', expiresAfterHours: 72 },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  const b = (
    await alice.post(`/v1/companies/${src}/blueprints`, { name: 'Starter' }, h).expect(201)
  ).body.id as string;
  const capture = async () =>
    BlueprintVersionSummary.parse(
      (await alice.post(`/v1/companies/${src}/blueprints/${b}/versions`, {}, h).expect(201)).body,
    ).id;
  version = await capture();
  version2 = await capture();
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('confirmed blueprint plans (ADR-0154)', () => {
  it('a dry run returns the bound digest and creates no application record', async () => {
    const t = await company('bp-c-dry');
    const plan = await preview(t);
    expect(plan).toMatchObject({
      dryRun: true,
      allowWeakerPolicies: false,
      created: 2,
      weakens: 1,
      applicationId: null,
      planDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
    // Deterministic: the same inputs give the same digest.
    expect((await preview(t)).planDigest).toBe(plan.planDigest);
    await untouched(t);
    // Applying needs a confirmed digest.
    const r = await alice.post(path(t), { versionId: version }, h).expect(400);
    expect(r.body.code).toBe('validation_failed');
    await untouched(t);
  });

  it('matches validation errors and replays an applied confirmation across servers', async () => {
    const target = await company('bp-c-replay');
    for (const body of [
      { versionId: version },
      { versionId: 'no', dryRun: true, planDigest: 'broken' },
      { dryRun: 'yes', versionId: version },
      { versionId: version, extra: true },
    ]) {
      const [a, b] = await Promise.all([
        alice.post(path(target), body, h).expect(400),
        nativeOwner.post(path(target), body, h).expect(400),
      ]);
      expect(b.body.errors).toEqual(a.body.errors);
    }
    const plan = await preview(target);
    const body = { versionId: version, planDigest: plan.planDigest };
    const headers = { ...h, 'Idempotency-Key': 'apply-confirmed-blueprint' };
    const result = await nativeOwner.post(path(target), body, headers).expect(201);
    const replay = await alice.post(path(target), body, headers).expect(201);
    expect(replay.body).toEqual(result.body);
    expect(await count('blueprint_applications', target)).toBe(1);
  });

  it('the weaker-policy choice is part of the preview: toggling it needs a new preview', async () => {
    const t = await company('bp-c-toggle');
    const excluded = await preview(t);
    expect(excluded.items.find((i) => i.key === 'approval_policy:http.write')?.action).toBe(
      'weakens',
    );
    const r = await applyWith(t, excluded.planDigest, version, true).expect(409);
    expect(r.body.code).toBe('blueprint_plan_changed');
    await untouched(t);
    const included = await preview(t, version, true);
    expect(included.planDigest).not.toBe(excluded.planDigest);
    expect(included.items.find((i) => i.key === 'approval_policy:http.write')?.action).toBe(
      'create',
    );
    // And the reverse: the "included" confirmation does not apply the "left out" plan.
    await applyWith(t, included.planDigest, version, false).expect(409);
    await untouched(t);
    const applied = BlueprintPlan.parse(
      (await applyWith(t, included.planDigest, version, true).expect(201)).body,
    );
    expect(applied).toMatchObject({ created: 3, planDigest: included.planDigest });
    expect(await count('approval_policies', t)).toBe(2);
    expect(await count('blueprint_applications', t)).toBe(1);
  });

  it('an unrelated company edit keeps the confirmation valid', async () => {
    const t = await company('bp-c-unrelated');
    const plan = await preview(t);
    await alice
      .post(`/v1/companies/${t}/departments`, { slug: 'sales', name: 'Sales' }, h)
      .expect(201);
    await alice
      .put(
        `/v1/companies/${t}/approval-policies/data.export`,
        { requiredApprovals: 2, approverRole: 'admin', expiresAfterHours: 24 },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(200);
    expect((await preview(t)).planDigest).toBe(plan.planDigest);
    await applyWith(t, plan.planDigest).expect(201);
    expect(await count('blueprint_applications', t)).toBe(1);
  });

  it('a relevant policy change after the preview refuses the apply; the refreshed plan applies', async () => {
    const t = await company('bp-c-changed');
    const plan = await preview(t);
    await setMergePolicy(t, 3);
    const r = await applyWith(t, plan.planDigest).expect(409);
    expect(r.body.code).toBe('blueprint_plan_changed');
    await untouched(t, 1);
    const fresh = await preview(t);
    expect(fresh.planDigest).not.toBe(plan.planDigest);
    expect(fresh.items.find((i) => i.key === 'approval_policy:pull_request.merge')?.action).toBe(
      'kept',
    );
    const applied = BlueprintPlan.parse((await applyWith(t, fresh.planDigest).expect(201)).body);
    expect(applied).toMatchObject({ created: 1, kept: 1 });
    // The company's own policy was never overwritten.
    expect(
      (
        await db.su.query(
          `SELECT required_approvals FROM approval_policies WHERE company_id = $1 AND action = 'pull_request.merge'`,
          [t],
        )
      ).rows,
    ).toEqual([{ required_approvals: 3 }]);
  });

  it('a policy committed while the apply is writing refuses it atomically', async () => {
    const t = await company('bp-c-race-policy');
    const plan = await preview(t);
    const userId = (await alice.get('/v1/me').expect(200)).body.id as string;
    const held = new pg.Client({ connectionString: db.superUrl });
    await held.connect();
    try {
      await held.query('BEGIN');
      await held.query(
        `INSERT INTO approval_policies (tenant_id, company_id, action, required_approvals, approver_role, expires_after_hours, updated_by)
         VALUES ($1, $2, 'pull_request.merge', 3, 'owner', 24, $3)`,
        [tenant, t, userId],
      );
      const pending = applyWith(t, plan.planDigest).then((r) => r);
      // The apply planned against the committed state and now waits on the uncommitted policy.
      let waited = false;
      for (let n = 0; n < 60; n += 1) {
        const w = await db.su.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%approval_policies%'`,
        );
        if (w.rows[0]!.n > 0) {
          waited = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(waited).toBe(true);
      await held.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('blueprint_plan_changed');
    } finally {
      await held.query('ROLLBACK').catch(() => undefined);
      await held.end();
    }
    // The department written before the collision was rolled back with everything else.
    await untouched(t, 1);
  });

  it('two applies of one confirmed plan: exactly one takes effect', async () => {
    const t = await company('bp-c-race-apply');
    const plan = await preview(t);
    const [a, b] = await Promise.all([
      applyWith(t, plan.planDigest),
      applyWith(t, plan.planDigest, version, false, alice),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a, b].find((r) => r.status === 409)!.body.code).toBe('blueprint_plan_changed');
    expect(await count('blueprint_applications', t)).toBe(1);
    expect(await count('departments', t)).toBe(1);
    expect(await count('approval_policies', t)).toBe(1);
  });

  it('rejects a confirmation made for another company or another version', async () => {
    const a = await company('bp-c-other-a');
    const b = await company('bp-c-other-b');
    const forA = await preview(a);
    // Same content, same plan items: only the binding differs.
    expect((await preview(b)).items).toEqual(forA.items);
    expect((await applyWith(b, forA.planDigest).expect(409)).body.code).toBe(
      'blueprint_plan_changed',
    );
    expect((await applyWith(a, forA.planDigest, version2).expect(409)).body.code).toBe(
      'blueprint_plan_changed',
    );
    await untouched(a);
    await untouched(b);
  });

  it('members cannot apply and another tenant gets 404 (negative)', async () => {
    const t = await company('bp-c-authz');
    const plan = await preview(t);
    await applyWith(t, plan.planDigest, version, false, dave).expect(403);
    await bob
      .post(path(t), { versionId: version, planDigest: plan.planDigest }, { 'X-Tenant-Id': tenant })
      .expect(404);
    await untouched(t);
  });
});
