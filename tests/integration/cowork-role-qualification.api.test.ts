import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BlueprintVersionSummary,
  ExecutionPolicy,
  InvitationCreated,
  RoleHirePreview,
  RoleQualificationList,
  SKILL_RUNTIME,
  SKILL_SCHEMA,
  SkillInstallReceipt,
  SkillPreview,
} from '@aicos/contracts';
import type { z } from 'zod';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  revisionOf,
  sha,
  shipped,
  writeCatalog,
  type Binding,
} from '../support/role-qualification.js';

/**
 * Cowork 23f — qualify role revisions and publish an accurate gallery count (ADR-0218 addendum).
 * The shipped catalog reconciles all 21 canonical roles and qualifies two. A fixture catalog
 * (test-only `AICOS_ROLE_MANIFEST_DIR`) binds roles to real captured blueprint revisions and
 * records evidence, so qualification, installability and the count are exercised against real
 * PostgreSQL (RLS), the real role-hire preview and writer, real skill installations and real
 * Keycloak identities.
 */
let db: TestDatabase;
let api: RustTestApi; // the shipped catalog
let fx: RustTestApi; // the fixture catalog
let alice: ApiClient; // owner (shipped API)
let fa: ApiClient; // owner (fixture API)
let fc: ApiClient; // auditor (fixture API)
let tenant: string;
let h: Record<string, string>;
let p: Portfolio;
const ids: Record<string, string> = {};
const dirs: string[] = [];
type List = z.infer<typeof RoleQualificationList>;

const RULES = {
  excel: 'You are the Excel Creator. Clean the workbook and reconcile every total to its source.',
  word: 'You are the Word Creator. Edit the native document and keep its structure.',
  dashPinned: 'You are the Dashboard Creator. Every figure traces to a source cell.',
  dashActual: 'You are the Dashboard Creator. Make it look good.',
  ppt: 'You are the PPT Creator. Edit native slide objects.',
  pitch: 'You are the Pitch Deck Creator. Follow the requested sequence.',
  morph: 'You are the Morph PPT role. Use Morph transitions.',
  cowork: 'You are Cowork. Complete the governed task.',
};
const DOCX_KIT = 'Follow the docx-kit checklist.';
const bindings = (docxKit: string): Record<string, Binding> => ({
  'excel-creator': { roleKey: 'agent:excel', rules: RULES.excel },
  'word-creator': {
    roleKey: 'agent:word',
    rules: RULES.word,
    skills: [{ key: 'docx-kit', digest: docxKit }],
  },
  'dashboard-creator': { roleKey: 'agent:dash', rules: RULES.dashPinned },
  'ppt-creator': { roleKey: 'agent:ppt', rules: RULES.ppt },
  'pitch-deck-creator': { roleKey: 'agent:pitch', rules: RULES.pitch },
  'morph-ppt': { roleKey: 'agent:morph', rules: RULES.morph },
  cowork: { roleKey: 'agent:cowork', rules: RULES.cowork },
});

const list = async (who: ApiClient, company: string) =>
  RoleQualificationList.parse(
    (await who.get(`/v1/companies/${company}/role-qualifications`, h).expect(200)).body,
  );
const item = (l: List, id: string) => l.items.find((r) => r.id === id)!;
const codes = (b: { code: string }[]) => b.map((x) => x.code);
/** The count always agrees with the rows it summarizes. */
function agrees(l: List) {
  expect(l.totals.roles).toBe(l.items.length);
  expect(l.totals.qualified).toBe(
    l.items.filter((r) => r.qualification.state === 'qualified').length,
  );
  expect(l.totals.available).toBe(l.items.filter((r) => r.available).length);
  for (const r of l.items) {
    expect(r.available).toBe(
      r.qualification.state === 'qualified' && r.destination.state !== 'notInstallable',
    );
    if (r.qualification.state === 'qualified') expect(r.qualification.blockers).toEqual([]);
    else expect(r.qualification.blockers.length).toBeGreaterThan(0);
  }
}
const company = async (slug: string) =>
  (await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)).body
    .id as string;
const agent = (co: string, slug: string, instructions: string) =>
  alice
    .post(
      `/v1/companies/${co}/agents`,
      {
        slug,
        name: slug,
        roleTitle: slug,
        instructions,
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    )
    .expect(201);
const capture = async (co: string, blueprint: string) =>
  BlueprintVersionSummary.parse(
    (await alice.post(`/v1/companies/${co}/blueprints/${blueprint}/versions`, {}, h).expect(201))
      .body,
  ).id;
function skillPackage(key: string, instructions: string) {
  return {
    source: 'company',
    package: {
      manifest: {
        schema: SKILL_SCHEMA,
        key,
        name: key,
        version: '1.0.0',
        description: `The ${key} skill.`,
        publisher: { kind: 'company', name: 'Acme' },
        source: { kind: 'company', ref: null },
        requiredTools: ['task_details'],
        inputs: [{ name: 'task', description: 'The task' }],
        outputs: [{ name: 'notes', description: 'What it produces' }],
        compatibility: { runtime: SKILL_RUNTIME },
        files: [
          {
            path: 'SKILL.md',
            kind: 'instructions',
            digest: sha(instructions),
            bytes: Buffer.byteLength(instructions, 'utf8'),
          },
        ],
      },
      files: [{ path: 'SKILL.md', content: instructions }],
    },
  };
}
const fixtureApi = async (dir: string) => {
  dirs.push(dir);
  return startRustApi(db, { env: { AICOS_ROLE_MANIFEST_DIR: dir } });
};

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  const carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'role-qualification');
  h = { 'X-Tenant-Id': tenant };
  p = await seedPortfolio(alice, tenant, 'rq-acme');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);

  // Source company with every bound role except Cowork; the dashboard's rules differ from the
  // pinned rules. Captured twice, and the Excel role also into a second blueprint: duplicates.
  const src = await company('rq-source');
  await agent(src, 'excel', RULES.excel);
  await agent(src, 'word', RULES.word);
  await agent(src, 'dash', RULES.dashActual);
  await agent(src, 'ppt', RULES.ppt);
  await agent(src, 'pitch', RULES.pitch);
  await agent(src, 'morph', RULES.morph);
  const b1 = (
    await alice.post(`/v1/companies/${src}/blueprints`, { name: 'Office' }, h).expect(201)
  ).body.id as string;
  ids.v1 = await capture(src, b1);
  ids.v2 = await capture(src, b1);
  const b2 = (await alice.post(`/v1/companies/${src}/blueprints`, { name: 'Copy' }, h).expect(201))
    .body.id as string;
  ids.v3 = await capture(src, b2);

  // A real evidence task in the destination company.
  ids.task = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        {
          title: 'Reconcile Q3 workbook',
          description: 'Reconcile it.',
          acceptanceCriteria: ['Totals match'],
        },
        h,
      )
      .expect(201)
  ).body.id;

  // The Word role's required skill revision, active in the destination company.
  const pkg = skillPackage('docx-kit', DOCX_KIT);
  const pv = SkillPreview.parse(
    (await alice.post(`/v1/companies/${p.company}/skill-previews`, pkg, h).expect(200)).body,
  );
  const installed = SkillInstallReceipt.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/skill-installations`,
          { ...pkg, packageDigest: pv.packageDigest, priorRevision: pv.priorRevision },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body,
  );
  ids.skillVersion = installed.version.id;
  ids.docxKit = installed.version.packageDigest;
  expect(installed.installation).toMatchObject({ state: 'active' });

  const bind = bindings(ids.docxKit);
  fx = await fixtureApi(
    writeCatalog({
      bind,
      qualifyOperations: true,
      evidence: [
        { id: 'ev-excel', role: 'excel-creator', references: { taskId: ids.task } },
        { id: 'ev-word', role: 'word-creator' },
        { id: 'ev-dash', role: 'dashboard-creator' },
        { id: 'ev-ppt', role: 'ppt-creator', reader: 'failed' },
        {
          id: 'ev-pitch',
          role: 'pitch-deck-creator',
          revision: revisionOf('pitch-deck-creator', {
            ...bind['pitch-deck-creator']!,
            rules: 'older rules',
          }),
        },
        { id: 'ev-morph-1', role: 'morph-ppt', recordedAt: '2026-12-01' },
        { id: 'ev-morph-2', role: 'morph-ppt', recordedAt: '2026-12-08', outcome: 'failed' },
        { id: 'ev-cowork', role: 'cowork' },
      ],
    }),
  );
  fa = await fx.as('alice@alpha.test');
  fc = await fx.as('carol@alpha.test');
}, 240_000);

afterAll(async () => {
  await fx?.close();
  await api?.close();
  await db?.drop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('Cowork 23f role qualification', () => {
  it('reconciles all 21 canonical roles against the pinned source and qualifies Cowork and Planning with Files', async () => {
    const files = shipped();
    const l = await list(alice, p.company);
    expect(l.manifest.source).toMatchObject({
      repository: 'iOfficeAI/AionCore',
      commit: files.roles.source.commit,
      digest: files.roles.source.digest,
      count: 21,
    });
    expect(l.manifest.baseline).toMatchObject({ release: 'v2.2.2' });
    expect(l.manifest.files.map((f) => f.id)).toEqual([
      'cowork-tools-formats',
      'cowork-providers-harnesses-channels',
      'cowork-role-evidence',
    ]);
    expect(l.items).toHaveLength(21);
    expect(new Set(l.items.map((r) => r.id)).size).toBe(21);
    expect(l.items.map((r) => r.id).sort()).toEqual(files.roles.roles.map((r) => r.id).sort());
    expect(l.totals).toEqual({ roles: 21, qualified: 2, available: 0 });
    agrees(l);
    for (const r of l.items) {
      expect(r.destination.state).toBe('notInstallable');
      expect(r.canHire).toBe(false);
      expect(r.operations.length).toBeGreaterThan(0);
      if (r.id === 'cowork' || r.id === 'planning-with-files') {
        const evidence = files.evidence.entries.find((e) => e.role === r.id)!;
        expect(r.revision).toBe(evidence.revision);
        expect(r.qualification.state).toBe('qualified');
        expect(r.qualification.evidence).toMatchObject({
          id: evidence.id,
          outcome: 'passed',
          outputDigest: evidence.outputDigest,
          reader: { outcome: 'passed' },
        });
        expect(r.operations.every((o) => o.status === 'qualified')).toBe(true);
      } else {
        expect(r.revision).toBeNull();
        expect(r.qualification.state).toBe('notQualified');
        expect(codes(r.qualification.blockers)).toContain('no_local_template');
      }
    }
    // The advanced-playback and 3D entries stay open with their precise reason.
    expect(
      item(l, 'morph-ppt-3d').operations.find((o) => o.id === 'formats:pptx.embedded-3d'),
    ).toMatchObject({ blocker: expect.stringMatching(/unsupported/) });
    // No query parameter is accepted (no company id from the query, no paging).
    await alice
      .get(`/v1/companies/${p.company}/role-qualifications?companyId=${p.company}`, h)
      .expect(400);
  });

  it('qualifies exactly the revisions with passing, current evidence and counts each once', async () => {
    const l = await list(fa, p.company);
    agrees(l);
    expect(l.totals).toEqual({ roles: 21, qualified: 4, available: 2 });

    const excel = item(l, 'excel-creator');
    expect(excel).toMatchObject({
      revision: revisionOf('excel-creator', bindings(ids.docxKit)['excel-creator']!),
      local: { roleKey: 'agent:excel', rulesDigest: sha(RULES.excel) },
      qualification: { state: 'qualified', blockers: [] },
      destination: { state: 'installable', blockers: [] },
      available: true,
      canHire: true,
    });
    // Duplicate captures (v1, v2, another blueprint's v3) resolve to one template: the newest.
    expect(excel.destination.template).toMatchObject({ versionId: ids.v3, roleKey: 'agent:excel' });
    expect(excel.qualification.evidence).toMatchObject({
      id: 'ev-excel',
      outcome: 'passed',
      references: { taskId: ids.task, runId: null },
      referencesWithheld: false,
    });
    // The required skill revision is active here.
    expect(item(l, 'word-creator')).toMatchObject({
      local: { skills: [{ key: 'docx-kit', digest: ids.docxKit }] },
      qualification: { state: 'qualified' },
      destination: { state: 'installable', blockers: [] },
      available: true,
    });
    // Qualified, but the visible template's rules are not the qualified rules.
    const dash = item(l, 'dashboard-creator');
    expect(dash).toMatchObject({ qualification: { state: 'qualified' }, available: false });
    expect(codes(dash.destination.blockers)).toEqual(['rules_changed']);
    // Qualified, but no revision anyone here can see holds the role.
    expect(codes(item(l, 'cowork').destination.blockers)).toEqual(['template_not_visible']);
    // Evidence that does not qualify the current revision.
    expect(codes(item(l, 'ppt-creator').qualification.blockers)).toEqual(['reader_check_failed']);
    expect(codes(item(l, 'pitch-deck-creator').qualification.blockers)).toEqual([
      'evidence_other_revision',
    ]);
    expect(item(l, 'pitch-deck-creator').qualification.evidence).toBeNull();
    const morph = item(l, 'morph-ppt');
    expect(codes(morph.qualification.blockers)).toEqual(['evidence_superseded']);
    expect(morph.qualification.evidence).toMatchObject({ id: 'ev-morph-2', outcome: 'failed' });
    // Unbound roles stay unqualified with their missing template.
    expect(item(l, 'game-3d').qualification.blockers[0]!.code).toBe('no_local_template');
  });

  it('separates qualification from installability and hire authority, and hires only through the preview', async () => {
    // The auditor sees the same availability but may not hire, nor bypass the writer.
    const audited = await list(fc, p.company);
    expect(audited.totals).toEqual({ roles: 21, qualified: 4, available: 2 });
    expect(audited.canHire).toBe(false);
    expect(item(audited, 'excel-creator')).toMatchObject({ available: true, canHire: false });
    const d = await company('rq-hire');
    const preview = RoleHirePreview.parse(
      (
        await fa
          .get(`/v1/companies/${d}/role-hire-preview?versionId=${ids.v3}&roleKey=agent:excel`, h)
          .expect(200)
      ).body,
    );
    const body = {
      versionId: preview.versionId,
      roleKey: preview.role.key,
      confirmOmitted: [],
      basis: preview.basis,
    };
    const denied = await fc.post(`/v1/companies/${d}/role-hires`, body, {
      ...h,
      'Idempotency-Key': randomUUID(),
    });
    expect([denied.status, denied.body.code]).toEqual([403, 'forbidden']);

    // A changed policy makes the reviewed preview stale; the writer refuses it.
    const cur = ExecutionPolicy.parse(
      (await fa.get(`/v1/companies/${d}/execution-policy`, h).expect(200)).body,
    );
    const put = (routes: string[], version: number) =>
      fa
        .put(
          `/v1/companies/${d}/execution-policy`,
          {
            allowedTools: cur.allowedTools,
            allowedModelRoutes: routes,
            maxSteps: cur.maxSteps,
            maxToolCalls: cur.maxToolCalls,
            maxTotalTokens: cur.maxTotalTokens,
            maxDurationSeconds: cur.maxDurationSeconds,
            maxCostMicros: cur.maxCostMicros,
            routing: cur.routing,
            sandboxNetwork: cur.sandboxNetwork,
          },
          { ...h, 'If-Match': `"${version}"` },
        )
        .expect(200);
    await put(['test:primary'], cur.version);
    const stale = await fa.post(`/v1/companies/${d}/role-hires`, body, {
      ...h,
      'Idempotency-Key': randomUUID(),
    });
    expect(stale.status).toBe(412);
    // The disabled route also makes the role uninstallable here, and the count says so.
    const off = await list(fa, d);
    agrees(off);
    expect(codes(item(off, 'excel-creator').destination.blockers)).toEqual(['route_denied']);
    expect(item(off, 'excel-creator')).toMatchObject({ available: false, canHire: false });
    // The Word skill revision is not active in this company.
    expect(codes(item(off, 'word-creator').destination.blockers)).toEqual([
      'route_denied',
      'skill_missing',
    ]);
    expect(off.totals).toEqual({ roles: 21, qualified: 4, available: 0 });

    // Restore the route, hire through a fresh preview: installed, still counted once.
    await put(['ollama:qwen3:4b'], cur.version + 1);
    const fresh = RoleHirePreview.parse(
      (
        await fa
          .get(`/v1/companies/${d}/role-hire-preview?versionId=${ids.v3}&roleKey=agent:excel`, h)
          .expect(200)
      ).body,
    );
    await fa
      .post(
        `/v1/companies/${d}/role-hires`,
        { ...body, basis: fresh.basis },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(201);
    const hired = await list(fa, d);
    agrees(hired);
    const excel = item(hired, 'excel-creator');
    expect(excel.destination).toMatchObject({
      state: 'installed',
      template: { versionId: ids.v3, existingAgentId: expect.any(String) },
    });
    expect(excel).toMatchObject({ available: true, canHire: false });
    expect(hired.totals.available).toBe(1);
    // Evidence recorded in another company of the tenant is summarized, not linked.
    expect(excel.qualification.evidence).toMatchObject({
      references: { taskId: null },
      referencesWithheld: true,
    });
  });

  it('recomputes availability when a required skill revision is revoked', async () => {
    const before = await list(fa, p.company);
    expect(item(before, 'word-creator').available).toBe(true);
    await alice
      .post(
        `/v1/companies/${p.company}/skills/docx-kit/revocations`,
        { versionId: ids.skillVersion, priorRevision: 1, reason: 'Superseded' },
        h,
      )
      .then((r) => expect([200, 201]).toContain(r.status));
    const after = await list(fa, p.company);
    agrees(after);
    expect(codes(item(after, 'word-creator').destination.blockers)).toEqual(['skill_revoked']);
    expect(item(after, 'word-creator')).toMatchObject({
      qualification: { state: 'qualified' },
      available: false,
    });
    expect(after.totals.available).toBe(before.totals.available - 1);
  });

  it('withdraws qualification when a required operation loses its qualification', async () => {
    const drift = await fixtureApi(
      writeCatalog({
        bind: bindings(ids.docxKit),
        qualifyOperations: true,
        unqualified: ['formats:xlsx.formula-recalc'],
        evidence: [{ id: 'ev-excel', role: 'excel-creator', references: { taskId: ids.task } }],
      }),
    );
    try {
      const l = await list(await drift.as('alice@alpha.test'), p.company);
      agrees(l);
      const excel = item(l, 'excel-creator');
      expect(excel).toMatchObject({ qualification: { state: 'notQualified' }, available: false });
      expect(codes(excel.qualification.blockers)).toEqual(['operation_not_qualified']);
      expect(excel.qualification.blockers[0]!.detail).toMatch(/^Recalculate workbook formulas/);
      expect(l.totals.qualified).toBe(0);
    } finally {
      await drift.close();
    }
  });
});
