import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  BlueprintPlan,
  BlueprintVersionSummary,
  InvitationCreated,
  RoleHirePreview,
  RoleHireReceipt,
} from '@aicos/contracts';
import type { z } from 'zod';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * Cowork 05 — preview and hire one role (ADR-0218). A real blueprint is captured from a source
 * company with two related roles (a lead and a reviewer reporting to it, both in a department),
 * then single roles are hired into destination companies. Real PostgreSQL (RLS) and Keycloak.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let tenant: string;
let h: Record<string, string>;
let version: string;
let version2: string;
type Preview = z.infer<typeof RoleHirePreview>;

const preview = async (company: string, roleKey = 'agent:reviewer', versionId = version) =>
  RoleHirePreview.parse(
    (
      await alice
        .get(
          `/v1/companies/${company}/role-hire-preview?versionId=${versionId}&roleKey=${encodeURIComponent(roleKey)}`,
          h,
        )
        .expect(200)
    ).body,
  );
const hire = (company: string, body: object, key = randomUUID(), as = alice) =>
  as.post(`/v1/companies/${company}/role-hires`, body, { ...h, 'Idempotency-Key': key });
const bodyOf = (
  p: Preview,
  confirmOmitted = p.dependencies.filter((d) => d.state === 'omitted').map((d) => d.kind),
) => ({
  versionId: p.versionId,
  roleKey: p.role.key,
  confirmOmitted,
  basis: p.basis,
});

const company = async (slug: string) =>
  (await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)).body
    .id as string;

/** Every row a hire must not touch, and the agents it may add to. */
async function snapshot(companyId: string) {
  const counts: Record<string, number> = {};
  for (const table of [
    'agents',
    'departments',
    'connections',
    'execution_policies',
    'approval_policies',
    'projects',
    'project_spend_limits',
    'blueprint_applications',
    'role_hires',
  ]) {
    counts[table] = (
      await db.su.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`,
        [companyId],
      )
    ).rows[0]!.n;
  }
  return counts;
}

const createAgent = async (companyId: string, slug: string, name: string) =>
  Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${companyId}/agents`,
          {
            slug,
            name,
            roleTitle: name,
            instructions: `You are the ${name}. Read the task and its criteria first.`,
            allowedTools: ['task_details'],
            modelRoute: 'test:scripted',
          },
          h,
        )
        .expect(201)
    ).body,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'role-hire');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);

  // Source: department "eng", a lead and a reviewer who reports to the lead.
  const src = await company('rh-source');
  const eng = (
    await alice
      .post(`/v1/companies/${src}/departments`, { slug: 'eng', name: 'Engineering' }, h)
      .expect(201)
  ).body.id as string;
  const lead = await createAgent(src, 'lead', 'Lead');
  const reviewer = await createAgent(src, 'reviewer', 'Reviewer');
  await alice
    .patch(`/v1/agents/${lead.id}`, { departmentId: eng }, { ...h, 'If-Match': '"1"' })
    .expect(200);
  await alice
    .patch(
      `/v1/agents/${reviewer.id}`,
      { departmentId: eng, reportsToAgentId: lead.id, allowedTools: ['task_details', 'run_tests'] },
      { ...h, 'If-Match': '"1"' },
    )
    .expect(200);
  const b = (
    await alice.post(`/v1/companies/${src}/blueprints`, { name: 'Review team' }, h).expect(201)
  ).body.id as string;
  const capture = async () =>
    BlueprintVersionSummary.parse(
      (await alice.post(`/v1/companies/${src}/blueprints/${b}/versions`, {}, h).expect(201)).body,
    ).id;
  version = await capture();
  version2 = await capture();
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork 05: preview and hire one role', () => {
  it('previews one role of a multi-role blueprint against the destination', async () => {
    const d = await company('rh-preview');
    const before = await snapshot(d);
    const p = await preview(d);
    expect(p).toMatchObject({
      companyId: d,
      versionId: version,
      versionNumber: 1,
      blueprintName: 'Review team',
      role: {
        key: 'agent:reviewer',
        slug: 'reviewer',
        departmentKey: 'department:eng',
        reportsToKey: 'agent:lead',
      },
      disposition: 'ready',
      existingAgentId: null,
      conflicts: [],
      canHire: true,
      qualification: 'not_qualified',
      policy: { version: 0, isDefault: true, routing: 'ordered' },
      // The default policy allows task_details and ollama:qwen3:4b only.
      tools: {
        requested: ['task_details', 'run_tests'],
        effective: ['task_details'],
        denied: ['run_tests'],
      },
      routes: { requested: ['test:scripted'], effective: [], denied: ['test:scripted'] },
      routeAllowed: false,
    });
    expect(p.dependencies.map((x) => [x.kind, x.state, x.sourceName])).toEqual([
      ['department', 'omitted', 'Engineering'],
      ['manager', 'omitted', 'Lead'],
    ]);
    expect(p.basis).toMatchObject({ policyVersion: 0, departmentId: null, managerId: null });
    // An auditor inspects the same preview and may not hire.
    const audited = RoleHirePreview.parse(
      (
        await carol
          .get(
            `/v1/companies/${d}/role-hire-preview?versionId=${version}&roleKey=agent:reviewer`,
            h,
          )
          .expect(200)
      ).body,
    );
    expect(audited.canHire).toBe(false);
    expect(audited.dependencies).toEqual(p.dependencies);
    // Previewing writes nothing.
    expect(await snapshot(d)).toEqual(before);
    // An unknown role of a real version is not found.
    const r = await alice
      .get(`/v1/companies/${d}/role-hire-preview?versionId=${version}&roleKey=agent:nobody`, h)
      .expect(404);
    expect(r.body.code).toBe('not_found');
  });

  it('hires exactly one employee with its lineage and a receipt, nothing else', async () => {
    const d = await company('rh-hire');
    const before = await snapshot(d);
    const p = await preview(d);
    // Omitted relationships are confirmed explicitly.
    const unconfirmed = await hire(d, bodyOf(p, [])).expect(400);
    expect(unconfirmed.body.errors[0].path).toBe('confirmOmitted');
    expect(await snapshot(d)).toEqual(before);
    const key = randomUUID();
    const created = RoleHireReceipt.parse((await hire(d, bodyOf(p), key).expect(201)).body);
    expect(created).toMatchObject({
      disposition: 'created',
      origin: 'roleHire',
      versionId: version,
      roleKey: 'agent:reviewer',
      sourceDigest: p.sourceDigest,
      agent: {
        slug: 'reviewer',
        name: 'Reviewer',
        departmentId: null,
        reportsToAgentId: null,
        status: 'active',
      },
    });
    expect(created.agent.instructionsDigest).toBe(p.instructionsDigest);
    expect(created.agent.allowedTools).toEqual(['task_details', 'run_tests']);
    const after = await snapshot(d);
    expect(after).toEqual({ ...before, agents: before.agents! + 1, role_hires: 1 });
    // No sibling (the lead) was hired.
    const lineage = await db.su.query(
      `SELECT blueprint_version_id::text AS v, blueprint_key AS k, created_by::text AS by FROM agents WHERE company_id = $1`,
      [d],
    );
    expect(lineage.rows).toEqual([{ v: version, k: 'agent:reviewer', by: expect.any(String) }]);
    const receipt = await db.su.query(
      `SELECT id::text, agent_id::text, blueprint_version_id::text, role_key, source_digest FROM role_hires WHERE company_id = $1`,
      [d],
    );
    expect(receipt.rows).toEqual([
      {
        id: created.receiptId,
        agent_id: created.agentId,
        blueprint_version_id: version,
        role_key: 'agent:reviewer',
        source_digest: p.sourceDigest,
      },
    ]);
    // Audited as an employee creation and a role hire.
    const audits = await db.su.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE resource_id = $1 ORDER BY created_at, action`,
      [created.agentId],
    );
    expect(audits.rows.map((a) => a.action).sort()).toEqual(['agent.created', 'role.hired']);

    // A lost response: the same submission key returns the same receipt and writes nothing.
    const replay = await hire(d, bodyOf(p), key).expect(201);
    expect(replay.body).toEqual(created);
    // An exact re-install with a fresh key returns the employee already hired.
    const again = RoleHireReceipt.parse((await hire(d, bodyOf(p)).expect(200)).body);
    expect(again).toMatchObject({
      disposition: 'alreadyInstalled',
      origin: 'roleHire',
      agentId: created.agentId,
      receiptId: created.receiptId,
    });
    expect(await snapshot(d)).toEqual(after);
    // The preview now says so, and offers no basis.
    const now = await preview(d);
    expect(now).toMatchObject({
      disposition: 'alreadyInstalled',
      existingAgentId: created.agentId,
      basis: null,
    });
    // The employee is on the company roster (02).
    const roster = await alice.get(`/v1/companies/${d}/cowork/roster`, h).expect(200);
    expect(roster.body.items.map((e: { agentId: string }) => e.agentId)).toEqual([created.agentId]);
  });

  it('hires once under concurrent submissions', async () => {
    const d = await company('rh-race');
    const p = await preview(d);
    const results = await Promise.all([hire(d, bodyOf(p)), hire(d, bodyOf(p)), hire(d, bodyOf(p))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    const ids = new Set(results.map((r) => RoleHireReceipt.parse(r.body).agentId));
    expect(ids.size).toBe(1);
    const s = await snapshot(d);
    expect([s.agents, s.role_hires]).toEqual([1, 1]);
  });

  it('returns the employee a full apply already created, without a receipt', async () => {
    const d = await company('rh-applied');
    const p = await preview(d);
    const plan = BlueprintPlan.parse(
      (
        await alice
          .post(`/v1/companies/${d}/apply-blueprint`, { versionId: version, dryRun: true }, h)
          .expect(200)
      ).body,
    );
    await alice
      .post(
        `/v1/companies/${d}/apply-blueprint`,
        { versionId: version, planDigest: plan.planDigest },
        h,
      )
      .expect(201);
    const before = await snapshot(d);
    const r = RoleHireReceipt.parse((await hire(d, bodyOf(p)).expect(200)).body);
    expect(r).toMatchObject({
      disposition: 'alreadyInstalled',
      origin: 'blueprintApply',
      receiptId: null,
      hiredBy: null,
    });
    expect(r.agent.reportsToAgentId).not.toBeNull(); // the apply's own relationships
    expect(await snapshot(d)).toEqual(before);
    // Another revision of the same role is a conflict, not a second employee.
    const other = await preview(d, 'agent:reviewer', version2);
    expect(other.disposition).toBe('blocked');
    expect(other.conflicts.map((c) => c.code)).toEqual(['key_other_revision']);
    expect(other.basis).toBeNull();
  });

  it('resolves relationships only to existing destination records', async () => {
    const d = await company('rh-resolve');
    const dept = (
      await alice
        .post(`/v1/companies/${d}/departments`, { slug: 'eng', name: 'Platform engineering' }, h)
        .expect(201)
    ).body.id as string;
    // Hire the lead first: its department resolves by slug.
    const lp = await preview(d, 'agent:lead');
    expect(lp.dependencies).toEqual([
      expect.objectContaining({
        kind: 'department',
        state: 'resolved',
        target: { id: dept, name: 'Platform engineering', matchedBy: 'slug' },
      }),
    ]);
    const lead = RoleHireReceipt.parse((await hire(d, bodyOf(lp)).expect(201)).body);
    expect(lead.agent.departmentId).toBe(dept);
    const rp = await preview(d);
    expect(rp.dependencies.map((x) => [x.kind, x.state, x.target?.matchedBy])).toEqual([
      ['department', 'resolved', 'slug'],
      ['manager', 'resolved', 'templateKey'],
    ]);
    // Confirming an omission that is not one is refused.
    await hire(d, bodyOf(rp, ['manager'])).expect(400);
    const reviewer = RoleHireReceipt.parse((await hire(d, bodyOf(rp)).expect(201)).body);
    expect(reviewer.agent).toMatchObject({ departmentId: dept, reportsToAgentId: lead.agentId });
    const s = await snapshot(d);
    expect([s.departments, s.agents, s.role_hires]).toEqual([1, 2, 2]);
  });

  it('refuses a destination slug held by an unrelated employee', async () => {
    const d = await company('rh-slug');
    await createAgent(d, 'reviewer', 'Someone else');
    const p = await preview(d);
    expect(p.disposition).toBe('blocked');
    expect(p.conflicts).toEqual([expect.objectContaining({ code: 'slug_taken' })]);
    expect(p.basis).toBeNull();
    // Taken after the preview: the hire is a conflict and writes nothing.
    const d2 = await company('rh-slug-late');
    const ready = await preview(d2);
    await createAgent(d2, 'reviewer', 'Someone else');
    const before = await snapshot(d2);
    const r = await hire(d2, bodyOf(ready)).expect(409);
    expect(r.body.code).toBe('conflict');
    expect(await snapshot(d2)).toEqual(before);
  });

  it('keeps custom role creation on the existing employee route', async () => {
    const d = await company('rh-custom');
    const custom = await createAgent(d, 'analyst', 'Analyst');
    const row = await db.su.query(
      `SELECT blueprint_version_id, blueprint_key FROM agents WHERE id = $1`,
      [custom.id],
    );
    expect(row.rows).toEqual([{ blueprint_version_id: null, blueprint_key: null }]);
    expect((await snapshot(d)).role_hires).toBe(0);
  });
});
