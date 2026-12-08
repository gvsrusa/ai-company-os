import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AssistantProposal,
  AssistantSettings,
  InvitationCreated,
  MemberList,
  RoleplayCardPreview,
} from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { b64, v2Card } from '../support/roleplay-cards.js';

/**
 * Cowork 05c — who may propose, read, reject, refresh and apply assistant proposals, and who may
 * preview and import roleplay cards (ADR-0240). Real PostgreSQL (RLS as app_runtime) and real
 * Keycloak tokens: foreign tenant, wrong company, suspended member, auditor, another person's
 * defaults, a proposer without apply authority, and direct writes that bypass the API.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // member, suspended and reinstated below
let dave: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};

const proposals = (co = ids.co) => `/v1/companies/${co}/assistant-proposals`;
const settingsPath = (agent: string) => `/v1/agents/${agent}/assistant-settings`;
const settingsOf = async (agent: string) =>
  AssistantSettings.parse((await alice.get(settingsPath(agent), h).expect(200)).body);
const settingsBody = (agent: string, revision: number, avatar = 'chip') => ({
  target: { type: 'assistantSettings', agentId: agent },
  baseRevision: revision,
  changes: { avatar },
  originField: 'avatar',
});
const company = async (slug: string, who = alice, t = tenant) =>
  (await who.post(`/v1/tenants/${t}/companies`, { slug, name: slug }).expect(201)).body
    .id as string;
const agent = async (companyId: string, slug: string, who = alice, headers = h) =>
  Agent.parse(
    (
      await who
        .post(
          `/v1/companies/${companyId}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Analyst',
            instructions: 'Read the task first.',
            modelRoute: 'ollama:qwen3:4b',
          },
          headers,
        )
        .expect(201)
    ).body,
  ).id;
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}
const count = async (sql: string, values: unknown[]) =>
  (await db.su.query<{ n: number }>(sql, values)).rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'proposal-sec');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'member'],
    [dave, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  ids.co = await company('ps-main');
  ids.other = await company('ps-other');
  ids.ada = await agent(ids.co, 'ada');
  ids.otto = await agent(ids.other, 'otto');
  ids.bobTenant = await createTenant(bob, 'proposal-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = await company('bco', bob, ids.bobTenant);
  ids.bobAgent = await agent(ids.bobCompany, 'bobby', bob, bh);
  ids.settingsProposal = (
    await carol.post(proposals(), settingsBody(ids.ada, 0), h).expect(201)
  ).body.id;
  ids.defaultsProposal = (
    await carol
      .post(
        proposals(),
        {
          target: { type: 'pickerDefaults', agentId: ids.ada, projectId: null },
          baseRevision: 0,
          changes: { reasoning: { mode: 'fixed', value: 'low' } },
          originField: 'reasoning',
        },
        h,
      )
      .expect(201)
  ).body.id;
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('tenant, company and role boundaries', () => {
  it('hides proposals from another tenant and refuses foreign targets', async () => {
    expect([403, 404]).toContain(
      (await bob.get(`${proposals()}/${ids.settingsProposal}`, h)).status,
    );
    await bob.get(`${proposals(ids.bobCompany)}/${ids.settingsProposal}`, bh).expect(404);
    await bob
      .post(`${proposals(ids.bobCompany)}/${ids.settingsProposal}/reject`, {}, bh)
      .expect(404);
    // Alice proposing for bob's assistant, or bob's company, finds nothing.
    await alice.post(proposals(), settingsBody(ids.bobAgent!, 0), h).expect(404);
    await alice.post(proposals(ids.bobCompany), settingsBody(ids.ada!, 0), h).expect(404);
  });

  it('refuses a mismatched company in the same tenant', async () => {
    await alice.post(proposals(ids.other), settingsBody(ids.ada!, 0), h).expect(404);
    await alice.get(`${proposals(ids.other)}/${ids.settingsProposal}`, h).expect(404);
    await alice.post(`${proposals(ids.other)}/${ids.settingsProposal}/reject`, {}, h).expect(404);
    await alice
      .post(
        proposals(),
        {
          target: { type: 'pickerDefaults', agentId: ids.ada, projectId: randomUUID() },
          baseRevision: 0,
          changes: { reasoning: { mode: 'lastUsed' } },
          originField: 'reasoning',
        },
        h,
      )
      .expect(404);
    // An origin turn that is not the caller's own in this company.
    await alice
      .post(proposals(), { ...settingsBody(ids.ada!, 0), originTurnId: randomUUID() }, h)
      .expect(404);
  });

  it('lets an auditor read shared proposals but not propose, reject, refresh or preview', async () => {
    const p = AssistantProposal.parse(
      (await dave.get(`${proposals()}/${ids.settingsProposal}`, h).expect(200)).body,
    );
    expect(p.review.canApply).toBe(false);
    expect(p.review.canReject).toBe(false);
    await dave.post(proposals(), settingsBody(ids.ada!, 0, 'eye'), h).expect(403);
    await dave.post(`${proposals()}/${ids.settingsProposal}/reject`, {}, h).expect(403);
    await dave.post(`${proposals()}/${ids.settingsProposal}/refresh`, {}, h).expect(403);
    await dave
      .post(
        `/v1/companies/${ids.co}/roleplay-card-previews`,
        {
          encoding: 'json',
          contentBase64: b64(JSON.stringify(v2Card())),
        },
        h,
      )
      .expect(403);
  });

  it("keeps another person's defaults proposal invisible and unappliable", async () => {
    await alice.get(`${proposals()}/${ids.defaultsProposal}`, h).expect(404);
    await dave.get(`${proposals()}/${ids.defaultsProposal}`, h).expect(404);
    await alice.post(`${proposals()}/${ids.defaultsProposal}/refresh`, {}, h).expect(404);
    const rows = await asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: tenant }, (c) =>
      c.query(`SELECT id FROM assistant_proposals WHERE id=$1`, [ids.defaultsProposal]),
    );
    expect(rows.rowCount).toBe(0);
  });

  it('a proposer without apply authority cannot apply directly; rejection by another member is refused', async () => {
    const p = AssistantProposal.parse(
      (await carol.get(`${proposals()}/${ids.settingsProposal}`, h).expect(200)).body,
    );
    expect(p.review.canApply).toBe(false);
    await carol
      .patch(
        settingsPath(ids.ada!),
        { avatar: 'chip' },
        {
          ...h,
          'If-Match': '"0"',
          'Assistant-Proposal': p.id,
          'Assistant-Proposal-Digest': p.digest,
        },
      )
      .expect(403);
    expect((await settingsOf(ids.ada!)).avatar).toBe('initials');
    // Alice's own proposal cannot be withdrawn by carol.
    const mine = (await alice.post(proposals(), settingsBody(ids.ada!, 0, 'eye'), h).expect(201))
      .body.id;
    await carol.post(`${proposals()}/${mine}/reject`, {}, h).expect(403);
    await carol.post(`${proposals()}/${mine}/refresh`, {}, h).expect(403);
  });

  it('a proposal for one assistant cannot be applied to another', async () => {
    const p = AssistantProposal.parse(
      (await alice.get(`${proposals()}/${ids.settingsProposal}`, h).expect(200)).body,
    );
    const rex = await agent(ids.co!, 'rex');
    await alice
      .patch(
        settingsPath(rex),
        { avatar: 'chip' },
        {
          ...h,
          'If-Match': '"0"',
          'Assistant-Proposal': p.id,
          'Assistant-Proposal-Digest': p.digest,
        },
      )
      .expect(409);
    expect((await settingsOf(rex)).revision).toBe(0);
  });

  it('serializes concurrent confirmation: exactly one application', async () => {
    const s = await settingsOf(ids.ada!);
    const p = AssistantProposal.parse(
      (await alice.post(proposals(), settingsBody(ids.ada!, s.revision, 'spark'), h).expect(201))
        .body,
    );
    const send = () =>
      alice.patch(
        settingsPath(ids.ada!),
        { avatar: 'spark' },
        {
          ...h,
          'If-Match': `"${s.revision}"`,
          'Assistant-Proposal': p.id,
          'Assistant-Proposal-Digest': p.digest,
        },
      );
    const results = await Promise.all([send(), send()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 412]);
    expect((await settingsOf(ids.ada!)).revision).toBe(s.revision + 1);
  });

  it('hides everything from a suspended member until reinstated', async () => {
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    for (const r of [
      await carol.get(`${proposals()}/${ids.defaultsProposal}`, h),
      await carol.post(`${proposals()}/${ids.defaultsProposal}/reject`, {}, h),
      await carol.post(proposals(), settingsBody(ids.ada!, 0), h),
      await carol.post(
        `/v1/companies/${ids.co}/roleplay-card-previews`,
        { encoding: 'json', contentBase64: b64(JSON.stringify(v2Card())) },
        h,
      ),
    ])
      expect([403, 404]).toContain(r.status);
    const hidden = await asRuntime(db.runtimeUrl, { userId: ids.carol, tenantId: tenant }, (c) =>
      c.query(`SELECT id FROM assistant_proposals`),
    );
    expect(hidden.rowCount).toBe(0);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    await carol.get(`${proposals()}/${ids.defaultsProposal}`, h).expect(200);
  });
});

describe('roleplay card boundaries', () => {
  it('keeps a preview personal and lets only an owner or admin import it', async () => {
    const carolPreview = RoleplayCardPreview.parse(
      (
        await carol
          .post(
            `/v1/companies/${ids.co}/roleplay-card-previews`,
            { encoding: 'json', contentBase64: b64(JSON.stringify(v2Card('Carol Card'))) },
            h,
          )
          .expect(201)
      ).body,
    );
    const agents = await count(`SELECT count(*)::int AS n FROM agents WHERE company_id=$1`, [
      ids.co,
    ]);
    const body = {
      slug: 'carol-card',
      name: carolPreview.import.name,
      roleTitle: 'Roleplay character',
      instructions: carolPreview.import.instructions,
      modelRoute: 'ollama:qwen3:4b',
    };
    const bind = {
      ...h,
      'Roleplay-Card-Preview': carolPreview.id,
      'Roleplay-Card-Digest': carolPreview.import.contentDigest,
    };
    // A member cannot create employees at all.
    await carol.post(`/v1/companies/${ids.co}/agents`, body, bind).expect(403);
    // An owner cannot import someone else's preview: it is not visible to her.
    await alice.post(`/v1/companies/${ids.co}/agents`, body, bind).expect(404);
    // Bob cannot import into his company with a preview of another tenant.
    await bob
      .post(`/v1/companies/${ids.bobCompany}/agents`, body, {
        ...bh,
        'Roleplay-Card-Preview': carolPreview.id,
        'Roleplay-Card-Digest': carolPreview.import.contentDigest,
      })
      .expect(404);
    expect(await count(`SELECT count(*)::int AS n FROM agents WHERE company_id=$1`, [ids.co])).toBe(
      agents,
    );
    const seen = await asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: tenant }, (c) =>
      c.query(`SELECT id FROM roleplay_card_previews WHERE id=$1`, [carolPreview.id]),
    );
    expect(seen.rowCount).toBe(0);
  });
});

describe('the database refuses what the API never does', () => {
  it('refuses forged proposers, applications by members, edits and deletes', async () => {
    const row = (
      await db.su.query<{ changes: string; dependencies: string; digest: string }>(
        `SELECT changes::text, dependencies::text, digest FROM assistant_proposals WHERE id=$1`,
        [ids.settingsProposal],
      )
    ).rows[0]!;
    // Carol forging alice as the proposer.
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.carol, tenantId: tenant }, (c) =>
        c.query(
          `INSERT INTO assistant_proposals (tenant_id,company_id,proposed_by,target_type,agent_id,
             origin_field,base_revision,changes,dependencies,digest,expires_at)
           VALUES ($1,$2,$3,'assistantSettings',$4,'avatar',0,$5::jsonb,$6::jsonb,$7,now()+interval '1 hour')`,
          [tenant, ids.co, ids.alice, ids.ada, row.changes, row.dependencies, row.digest],
        ),
      ),
    ).rejects.toThrow();
    // Carol (a member) recording an application of a shared-settings proposal.
    const pending = (
      await carol
        .post(proposals(), settingsBody(ids.ada!, (await settingsOf(ids.ada!)).revision, 'eye'), h)
        .expect(201)
    ).body.id;
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.carol, tenantId: tenant }, (c) =>
        c.query(
          `UPDATE assistant_proposals SET status='applied',applied_revision=9,disposed_by=$2,
                  disposed_at=now() WHERE id=$1`,
          [pending, ids.carol],
        ),
      ),
    ).rejects.toThrow();
    // Nobody edits reviewed content, re-disposes or deletes, even an owner.
    for (const sql of [
      `UPDATE assistant_proposals SET status='rejected',disposed_by='${ids.alice}',disposed_at=now(),
         changes='[{"field":"avatar","before":"initials","after":"eye"}]'::jsonb WHERE id='${pending}'`,
      `DELETE FROM assistant_proposals WHERE id='${pending}'`,
    ])
      await expect(
        asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: tenant }, (c) => c.query(sql)),
      ).rejects.toThrow();
    await alice.post(`${proposals()}/${pending}/reject`, {}, h).expect(200);
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: tenant }, (c) =>
        c.query(
          `UPDATE assistant_proposals SET status='applied',applied_revision=1,reject_reason=NULL
            WHERE id=$1`,
          [pending],
        ),
      ),
    ).rejects.toThrow();
    // The worker role has no access at all.
    const grants = await count(
      `SELECT count(*)::int AS n FROM information_schema.role_table_grants
        WHERE grantee='aicos_worker' AND table_name IN ('assistant_proposals','roleplay_card_previews')`,
      [],
    );
    expect(grants).toBe(0);
  });

  it('enables and forces RLS on both tables with membership-checked policies', async () => {
    const rls = (
      await db.su.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
          WHERE relname IN ('assistant_proposals','roleplay_card_previews') ORDER BY relname`,
      )
    ).rows;
    expect(rls).toEqual([
      { relname: 'assistant_proposals', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'roleplay_card_previews', relrowsecurity: true, relforcerowsecurity: true },
    ]);
    const policies = (
      await db.su.query<{ tablename: string; qual: string | null; with_check: string | null }>(
        `SELECT tablename, qual, with_check FROM pg_policies
          WHERE tablename IN ('assistant_proposals','roleplay_card_previews')`,
      )
    ).rows;
    for (const p of policies)
      expect(`${p.qual ?? ''} ${p.with_check ?? ''}`).toContain('current_tenant_id()');
  });
});
