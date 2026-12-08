import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type pg from 'pg';
import {
  BlueprintVersionSummary,
  InvitationCreated,
  MemberList,
  RoleHirePreview,
  RoleHireReceipt,
} from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * Cowork 05 — who may preview and hire a role, and what a basis binds (ADR-0218). Real
 * PostgreSQL (RLS) and real Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant, no membership in alice's
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
type Preview = z.infer<typeof RoleHirePreview>;

const previewPath = (company: string, version = ids.version, key = 'agent:reviewer') =>
  `/v1/companies/${company}/role-hire-preview?versionId=${version}&roleKey=${encodeURIComponent(key)}`;
const hirePath = (company: string) => `/v1/companies/${company}/role-hires`;
const preview = async (company: string, who = alice) =>
  RoleHirePreview.parse((await who.get(previewPath(company), h).expect(200)).body);
const bodyOf = (p: Preview, basis: unknown = p.basis) => ({
  versionId: p.versionId,
  roleKey: p.role.key,
  confirmOmitted: p.dependencies.filter((d) => d.state === 'omitted').map((d) => d.kind),
  basis,
});
const hire = (company: string, body: object, who = alice, key = randomUUID(), headers = h) =>
  who.post(hirePath(company), body, { ...headers, 'Idempotency-Key': key });
const company = async (slug: string) =>
  (await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)).body
    .id as string;
const agents = async (companyId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agents WHERE company_id = $1`,
      [companyId],
    )
  ).rows[0]!.n;
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'role-hire-sec');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;

  const src = await company('rhs-source');
  await alice
    .post(
      `/v1/companies/${src}/agents`,
      {
        slug: 'reviewer',
        name: 'Reviewer',
        roleTitle: 'Independent reviewer',
        instructions: 'Read the task and its criteria, then write a review note.',
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    )
    .expect(201);
  const b = (await alice.post(`/v1/companies/${src}/blueprints`, { name: 'Roles' }, h).expect(201))
    .body.id as string;
  ids.version = BlueprintVersionSummary.parse(
    (await alice.post(`/v1/companies/${src}/blueprints/${b}/versions`, {}, h).expect(201)).body,
  ).id;
  ids.dest = await company('rhs-dest');
  ids.other = await company('rhs-other');

  // Bob's tenant, with its own company and blueprint version.
  ids.bobTenant = await createTenant(bob, 'role-hire-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = (
    await bob.post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'bco', name: 'B' }).expect(201)
  ).body.id;
  await bob
    .post(
      `/v1/companies/${ids.bobCompany}/agents`,
      {
        slug: 'reviewer',
        name: 'Bob reviewer',
        roleTitle: 'Reviewer',
        instructions: 'Bob tenant only.',
        allowedTools: [],
        modelRoute: 'ollama:qwen3:4b',
      },
      bh,
    )
    .expect(201);
  const bb = (
    await bob.post(`/v1/companies/${ids.bobCompany}/blueprints`, { name: 'B' }, bh).expect(201)
  ).body.id as string;
  ids.bobVersion = BlueprintVersionSummary.parse(
    (
      await bob
        .post(`/v1/companies/${ids.bobCompany}/blueprints/${bb}/versions`, {}, bh)
        .expect(201)
    ).body,
  ).id;
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork 05 role hire authorization and isolation', () => {
  it('requires a token and a membership; other tenants see nothing', async () => {
    await api.anon.get(previewPath(ids.dest!), h).expect(401);
    await api.anon.post(hirePath(ids.dest!)).set(h).send({}).expect(401);
    // Bob is not a member of alice's tenant.
    for (const company of [ids.dest!, randomUUID()]) {
      expect((await bob.get(previewPath(company), h).expect(404)).body.code).toBe('not_found');
      await hire(company, {}, bob).expect(404);
    }
    // In his own tenant, alice's company and version do not exist.
    await bob.get(previewPath(ids.dest!), bh).expect(404);
    // A foreign source version is not visible, even to preview against one's own company.
    await alice.get(previewPath(ids.dest!, ids.bobVersion), h).expect(404);
    await bob.get(previewPath(ids.bobCompany!, ids.version), bh).expect(404);
    // Alice cannot reach bob's company through either tenant.
    await alice.get(previewPath(ids.bobCompany!), h).expect(404);
    await alice.get(previewPath(ids.bobCompany!), bh).expect(404);
  });

  it('lets every member role preview; only owners and admins hire', async () => {
    const owner = await preview(ids.dest!);
    expect(owner.canHire).toBe(true);
    const auditor = await preview(ids.dest!, dave);
    expect(auditor.canHire).toBe(false);
    expect(auditor.dependencies).toEqual(owner.dependencies);
    // The auditor's own signed basis does not let it hire.
    const r = await hire(ids.dest!, bodyOf(auditor), dave).expect(403);
    expect(r.body.code).toBe('forbidden');
    expect(await agents(ids.dest!)).toBe(0);
  });

  it('refuses a forged, borrowed or re-targeted basis', async () => {
    const p = await preview(ids.dest!);
    const before = await agents(ids.dest!);
    // Edited fields under the original token.
    for (const forged of [
      { ...p.basis!, policyVersion: 7 },
      { ...p.basis!, managerId: randomUUID() },
      { ...p.basis!, token: p.basis!.token.slice(0, -2) + 'xx' },
    ]) {
      const r = await hire(ids.dest!, bodyOf(p, forged)).expect(412);
      expect(r.body.code).toBe('precondition_failed');
    }
    // Issued to alice, submitted by another admin.
    await hire(ids.dest!, bodyOf(p), carol).expect(412);
    // Issued for one company, submitted against another (both readable to alice).
    await hire(ids.other!, bodyOf(p)).expect(412);
    // Issued for one role/version, submitted with another in the body.
    await hire(ids.dest!, { ...bodyOf(p), roleKey: 'agent:other' }).expect(412);
    expect(await agents(ids.dest!)).toBe(before);
    expect(await agents(ids.other!)).toBe(0);
    // A company id that is not a company of this tenant.
    await hire(randomUUID(), bodyOf(p)).expect(404);
    await hire(ids.bobCompany!, bodyOf(p)).expect(404);
  });

  it('validates the query and the body strictly', async () => {
    for (const q of [
      `?versionId=${ids.version}`,
      `?roleKey=agent:reviewer`,
      `?versionId=nope&roleKey=agent:reviewer`,
      `?versionId=${ids.version}&roleKey=Reviewer`,
      `?versionId=${ids.version}&roleKey=agent:reviewer&companyId=${ids.dest}`,
    ])
      await alice.get(`/v1/companies/${ids.dest}/role-hire-preview${q}`, h).expect(400);
    await alice.get(previewPath('not-a-uuid'), h).expect(400);
    const p = await preview(ids.dest!);
    for (const body of [
      { ...bodyOf(p), extra: true },
      { ...bodyOf(p), basis: undefined },
      { ...bodyOf(p), confirmOmitted: ['budget'] },
      { ...bodyOf(p), basis: { ...p.basis!, token: undefined } },
    ])
      expect((await hire(ids.dest!, body).expect(400)).body.code).toBe('validation_failed');
  });

  it('refuses a hire when the destination policy changed after the preview (default version 0)', async () => {
    const d = await company('rhs-policy');
    const p = await preview(d);
    expect(p.basis!.policyVersion).toBe(0);
    await alice
      .put(
        `/v1/companies/${d}/execution-policy`,
        {
          allowedTools: ['task_details'],
          allowedModelRoutes: ['ollama:qwen3:4b'],
          maxSteps: 3,
          maxToolCalls: 2,
          maxTotalTokens: 50_000,
          maxDurationSeconds: 120,
        },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(200);
    const r = await hire(d, bodyOf(p)).expect(412);
    expect(r.body.detail).toContain('execution policy changed (version 0 is now 1)');
    expect(await agents(d)).toBe(0);
    // The fresh preview hires.
    const fresh = await preview(d);
    expect(fresh.basis!.policyVersion).toBe(1);
    await hire(d, bodyOf(fresh)).expect(201);
  });

  it('rechecks authority on a retry with the same submission key', async () => {
    const d = await company('rhs-retry');
    const p = await preview(d, carol);
    const key = randomUUID();
    // The role has no relationship, so it is hired. A retry is answered only while she may
    // still hire.
    const first = RoleHireReceipt.parse((await hire(d, bodyOf(p), carol, key).expect(201)).body);
    await db.su.query(
      `UPDATE memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.carol],
    );
    expect((await hire(d, bodyOf(p), carol, key).expect(403)).body.code).toBe('forbidden');
    await db.su.query(
      `UPDATE memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.carol],
    );
    expect((await hire(d, bodyOf(p), carol, key).expect(201)).body).toEqual(first);
    // Suspended: neither the preview nor the retry exists for her.
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    await carol.get(previewPath(d), h).expect(404);
    await hire(d, bodyOf(p), carol, key).expect(404);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back on the team', confirmRole: 'admin' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    expect(await agents(d)).toBe(1);
  });

  it('keeps receipts immutable, lineage-bound, tenant-scoped and actor-bound', async () => {
    const d = await company('rhs-db');
    const created = RoleHireReceipt.parse(
      (await hire(d, bodyOf(await preview(d))).expect(201)).body,
    );
    const ctx = { userId: ids.alice!, tenantId: tenant };
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      );
    await asRuntime(db.runtimeUrl, ctx, async (c) => {
      expect((await c.query(`SELECT id FROM role_hires WHERE company_id = $1`, [d])).rowCount).toBe(
        1,
      );
      expect(await code(c.query(`UPDATE role_hires SET role_key = 'agent:x'`))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, ctx, async (c) => {
      expect(await code(c.query(`DELETE FROM role_hires`))).toBe('42501');
    });
    // A second receipt that does not match the employee's lineage is refused.
    const custom = (
      await alice
        .post(
          `/v1/companies/${d}/agents`,
          {
            slug: 'custom-one',
            name: 'Custom',
            roleTitle: 'Custom',
            instructions: 'Custom.',
            allowedTools: [],
            modelRoute: 'ollama:qwen3:4b',
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    const insert = (c: pg.Client, agentId: string, by = ids.alice) =>
      c.query(
        `INSERT INTO role_hires (tenant_id, company_id, agent_id, blueprint_version_id, role_key, source_digest, basis_digest, hired_by)
         VALUES ($1, $2, $3, $4, 'agent:reviewer', $5, $5, $6)`,
        [tenant, d, agentId, ids.version, created.sourceDigest, by],
      );
    await asRuntime(db.runtimeUrl, ctx, async (c) => {
      expect(await code(insert(c, custom))).toBe('23514');
    });
    // With a matching lineage, the row policy still binds the hirer to the caller, and to an
    // owner or admin: another member's name, or an auditor inserting, is refused.
    await asRuntime(db.runtimeUrl, ctx, async (c) => {
      expect(await code(insert(c, created.agentId, ids.dave))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: ids.dave!, tenantId: tenant }, async (c) => {
      expect(await code(insert(c, created.agentId, ids.dave))).toBe('42501');
    });
    // And one employee has one receipt.
    await asRuntime(db.runtimeUrl, ctx, async (c) => {
      expect(await code(insert(c, created.agentId))).toBe('23505');
    });
    // Another tenant's context sees no receipt.
    await asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: ids.bobTenant! }, async (c) => {
      expect((await c.query(`SELECT id FROM role_hires`)).rowCount).toBe(0);
    });
    // The worker role has no access at all.
    const grants = await db.su.query(
      `SELECT privilege_type FROM information_schema.role_table_grants WHERE table_name = 'role_hires' AND grantee = 'aicos_worker'`,
    );
    expect(grants.rows).toEqual([]);
  });
});
