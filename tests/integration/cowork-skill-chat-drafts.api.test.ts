import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkSessionCreated,
  InvitationCreated,
  SKILL_RUNTIME,
  SKILL_SCHEMA,
  SkillChatDraft,
  SkillChatDraftList,
  SkillChatDraftPreview,
  SkillChatDraftSubmission,
  SkillDetail,
  SkillInstallReceipt,
  SkillPreview,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 06c (ADR-0223): draft or revise a skill from selected conversation history. Real
 * Keycloak principals and PostgreSQL under app_runtime. A selected-history draft survives reload
 * with its provenance and file changes, only selected and redacted text reaches the package, a
 * reviewer approves exactly one new digest through the normal flow, and drafting creates no
 * assignment and sends nothing to a registry.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let p: Portfolio;
let tenant: string;
let co: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const SELECTED_SECRET = 'SELECTED-SECRET-7f3a';
const UNSELECTED_SECRET = 'UNSELECTED-SECRET-91bc';
const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;
const key = () => randomUUID();

function pkg(skill: string, version: string, instructions: string) {
  return {
    manifest: {
      schema: SKILL_SCHEMA,
      key: skill,
      name: 'Incident triage',
      version,
      description: 'Triage an incident.',
      publisher: { kind: 'company', name: 'Acme' },
      source: { kind: 'company', ref: null },
      requiredTools: ['task_details'],
      inputs: [],
      outputs: [],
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
  };
}
async function install(skill: string, version: string, instructions: string) {
  const body = { source: 'company', package: pkg(skill, version, instructions) };
  const pv = SkillPreview.parse(
    (await alice.post(`/v1/companies/${co}/skill-previews`, body, h).expect(200)).body,
  );
  return SkillInstallReceipt.parse(
    (
      await alice
        .post(
          `/v1/companies/${co}/skill-installations`,
          { ...body, packageDigest: pv.packageDigest, priorRevision: pv.priorRevision },
          { ...h, 'Idempotency-Key': key() },
        )
        .expect(201)
    ).body,
  );
}
const say = async (session: string, revision: number, body: string) =>
  (
    await alice
      .post(
        `/v1/cowork-sessions/${session}/messages`,
        { clientMessageId: randomUUID(), expectedRevision: revision, body },
        h,
      )
      .expect(201)
  ).body.message.id as string;
const redact = (text: string, secret: string) => {
  const start = text.indexOf(secret);
  return [{ start, end: start + secret.length }];
};
const preview = async (who: ApiClient, session: string, body: object) =>
  SkillChatDraftPreview.parse(
    (await who.post(`/v1/cowork-sessions/${session}/skill-drafts/preview`, body, h).expect(200))
      .body,
  );
const create = async (who: ApiClient, session: string, body: object) => {
  const pv = await preview(who, session, body);
  const r = await who.post(
    `/v1/cowork-sessions/${session}/skill-drafts`,
    { ...body, selectionDigest: pv.selectionDigest },
    { ...h, 'Idempotency-Key': key() },
  );
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return SkillChatDraft.parse(r.body);
};
const read = async (who: ApiClient, draft: string) =>
  SkillChatDraft.parse(
    (await who.get(`/v1/companies/${co}/skill-drafts/${draft}`, h).expect(200)).body,
  );
const registryTraffic = async () =>
  (
    await db.su.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM skill_registry_provenance)::int
            + (SELECT count(*) FROM skill_intakes WHERE source_kind = 'registry')::int AS n`,
    )
  ).rows[0]!.n;

const texts = {
  steps: `Triage: read the logs, the token is ${SELECTED_SECRET}, then page on-call.`,
  noise: `Unrelated: ${UNSELECTED_SECRET} must never be copied.`,
  label: 'Always label the incident severity first.',
};

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'cowork-skill-chat');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  co = p.company;
  h = { 'X-Tenant-Id': tenant };
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  ids.session = CoworkSessionCreated.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.commerceProject}/cowork-sessions`,
          { title: 'Incident review', clientSessionId: randomUUID() },
          h,
        )
        .expect(201)
    ).body,
  ).session.id;
  ids.steps = await say(ids.session, 0, texts.steps);
  ids.noise = await say(ids.session, 1, texts.noise);
  ids.label = await say(ids.session, 2, texts.label);
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('a new skill from selected history', () => {
  it('previews each passage before and after redaction, in conversation order, writing nothing', async () => {
    const body = {
      mode: 'new',
      key: 'incident-notes',
      messages: [
        { messageId: ids.label, redactions: [] },
        { messageId: ids.steps, redactions: redact(texts.steps, SELECTED_SECRET) },
      ],
    };
    const pv = await preview(alice, ids.session, body);
    expect(pv.sources.map((s) => s.messageId)).toEqual([ids.steps, ids.label]);
    expect(pv.sources[0]!.text).toBe(texts.steps);
    expect(pv.sources[0]!.excerpt).toContain('[redacted]');
    expect(pv.sources[0]!.excerpt).not.toContain(SELECTED_SECRET);
    expect(pv.files).toHaveLength(1);
    expect(pv.files[0]!.path).toBe('SKILL.md');
    expect(pv.files[0]!.content).toContain('Always label the incident severity first.');
    for (const f of pv.files) {
      expect(f.content).not.toContain(SELECTED_SECRET);
      expect(f.content).not.toContain(UNSELECTED_SECRET);
    }
    expect(pv.changes.map((c) => c.change)).toEqual(['added']);
    expect(pv.candidateDigest).toMatch(/^sha256:/);
    expect(pv.base).toBeNull();
    const n = await db.su.query(`SELECT count(*)::int AS n FROM skill_chat_drafts`);
    expect(n.rows[0].n).toBe(0);
  });

  it('stores a private draft that survives reload with provenance and file changes', async () => {
    const draft = await create(alice, ids.session, {
      mode: 'new',
      key: 'incident-notes',
      messages: [
        { messageId: ids.steps, redactions: redact(texts.steps, SELECTED_SECRET) },
        { messageId: ids.label, redactions: [] },
      ],
    });
    ids.draft = draft.id;
    expect(draft.state).toBe('open');
    expect(draft.revision).toBe(1);
    const again = await read(alice, draft.id);
    expect(again.sources.map((s) => [s.messageId, s.available])).toEqual([
      [ids.steps, true],
      [ids.label, true],
    ]);
    expect(again.sources[0]!.excerpt).not.toContain(SELECTED_SECRET);
    expect(again.files).toEqual(draft.files);
    expect(again.candidateDigest).toBe(draft.candidateDigest);
    const list = SkillChatDraftList.parse(
      (await alice.get(`/v1/companies/${co}/skill-drafts`, h).expect(200)).body,
    );
    expect(list.items.map((i) => i.id)).toContain(draft.id);
    // Nothing stored holds a secret: the drafts, revisions and sources carry selected, redacted
    // text or references only.
    const stored = await db.su.query<{ t: string }>(
      `SELECT (SELECT string_agg(files::text, '') FROM skill_chat_drafts)
           || (SELECT string_agg(files::text, '') FROM skill_chat_draft_revisions)
           || (SELECT string_agg(redactions::text, '') FROM skill_chat_draft_sources) AS t`,
    );
    expect(stored.rows[0]!.t).not.toContain(SELECTED_SECRET);
    expect(stored.rows[0]!.t).not.toContain(UNSELECTED_SECRET);
  });

  it('edits files privately against the reviewed revision, normalizing paths', async () => {
    const d = await read(alice, ids.draft!);
    const r = await alice
      .patch(
        `/v1/companies/${co}/skill-drafts/${d.id}`,
        {
          revision: d.revision,
          name: 'Incident notes',
          files: [
            {
              path: 'SKILL.md',
              kind: 'instructions',
              content: 'Label severity first, then page on-call.',
            },
            { path: './data/severity.csv', kind: 'data', content: 'sev,meaning\n1,outage\n' },
          ],
        },
        h,
      )
      .expect(200);
    const edited = SkillChatDraft.parse(r.body);
    expect(edited.revision).toBe(2);
    expect(edited.files.map((f) => f.path)).toEqual(['SKILL.md', 'data/severity.csv']);
    expect(edited.candidateDigest).not.toBe(d.candidateDigest);
    // The stale revision is refused and nothing changes.
    await alice
      .patch(`/v1/companies/${co}/skill-drafts/${d.id}`, { revision: 1, name: 'Other' }, h)
      .expect(412);
    expect((await read(alice, d.id)).name).toBe('Incident notes');
    const revisions = await db.su.query(
      `SELECT revision FROM skill_chat_draft_revisions WHERE draft_id = $1 ORDER BY revision`,
      [d.id],
    );
    expect(revisions.rows.map((x) => x.revision)).toEqual([1, 2]);
  });

  it('submits the reviewed digest as an unapproved version, replays a lost response, and never approves', async () => {
    const d = await read(alice, ids.draft!);
    const idem = key();
    const body = { revision: d.revision, candidateDigest: d.candidateDigest };
    const first = SkillChatDraftSubmission.parse(
      (
        await alice
          .post(`/v1/companies/${co}/skill-drafts/${d.id}/submit`, body, {
            ...h,
            'Idempotency-Key': idem,
          })
          .expect(201)
      ).body,
    );
    expect(first.version.status).toBe('draft');
    expect(first.version.packageDigest).toBe(d.candidateDigest);
    expect(first.draft.state).toBe('submitted');
    expect(first.canApprove).toBe(true);
    // The response was lost: the same key returns the same submission.
    const replay = await alice
      .post(`/v1/companies/${co}/skill-drafts/${d.id}/submit`, body, {
        ...h,
        'Idempotency-Key': idem,
      })
      .expect(201);
    expect(replay.body.version.id).toBe(first.version.id);
    // A new key cannot submit twice, and a submitted package is frozen.
    await alice
      .post(`/v1/companies/${co}/skill-drafts/${d.id}/submit`, body, {
        ...h,
        'Idempotency-Key': key(),
      })
      .expect(409);
    await alice
      .patch(`/v1/companies/${co}/skill-drafts/${d.id}`, { revision: d.revision + 1, name: 'x' }, h)
      .expect(409);
    // Submission installed nothing and assigned nothing, even for an owner.
    const skill = SkillDetail.parse(
      (await alice.get(`/v1/companies/${co}/skills/incident-notes`, h).expect(200)).body,
    );
    expect(skill.installation).toBeNull();
    const prov = await db.su.query<{ provenance: { messages: { messageId: string }[] } }>(
      `SELECT provenance FROM skill_chat_draft_submissions WHERE draft_id = $1`,
      [d.id],
    );
    expect(prov.rows[0]!.provenance.messages.map((m) => m.messageId)).toEqual([
      ids.steps,
      ids.label,
    ]);
    expect(JSON.stringify(prov.rows[0]!.provenance)).not.toContain('Triage');
    ids.submittedVersion = first.version.id;
    ids.submittedDigest = first.version.packageDigest;
  });

  it('a reviewer approves exactly that digest through the normal flow; nothing is assigned', async () => {
    await alice
      .post(
        `/v1/companies/${co}/skills/incident-notes/approvals`,
        { versionId: ids.submittedVersion, packageDigest: sha('other'), priorRevision: 0 },
        h,
      )
      .expect(409);
    const ok = SkillInstallReceipt.parse(
      (
        await alice
          .post(
            `/v1/companies/${co}/skills/incident-notes/approvals`,
            {
              versionId: ids.submittedVersion,
              packageDigest: ids.submittedDigest,
              priorRevision: 0,
            },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(ok.installation?.version.packageDigest).toBe(ids.submittedDigest);
    const assigned = await db.su.query(
      `SELECT count(*)::int AS n FROM skill_assignments WHERE skill_key = 'incident-notes'`,
    );
    expect(assigned.rows[0].n).toBe(0);
    expect(await registryTraffic()).toBe(0);
  });
});

describe('revising an installed skill', () => {
  it('starts from the installed files, shows the per-file diff and bumps the version', async () => {
    await install('incident-triage', '1.0.0', 'Check the dashboard.');
    const d = await create(alice, ids.session, {
      mode: 'revise',
      key: 'incident-triage',
      messages: [{ messageId: ids.label, redactions: [] }],
    });
    expect(d.base?.version).toBe('1.0.0');
    expect(d.version).toBe('1.0.1');
    expect(d.baseCurrent).toBe(true);
    const skillMd = d.changes.find((c) => c.path === 'SKILL.md')!;
    expect(skillMd.change).toBe('changed');
    expect(skillMd.baseContent).toBe('Check the dashboard.');
    expect(skillMd.content).toContain('Always label the incident severity first.');
    ids.revise = d.id;
  });

  it('a concurrent change to the installed version requires a fresh diff', async () => {
    await install('incident-triage', '1.1.0', 'Check the dashboard and the pager.');
    const d = await read(alice, ids.revise!);
    expect(d.baseCurrent).toBe(false);
    const r = await alice
      .post(
        `/v1/companies/${co}/skill-drafts/${d.id}/submit`,
        { revision: d.revision, candidateDigest: d.candidateDigest },
        { ...h, 'Idempotency-Key': key() },
      )
      .expect(412);
    expect(r.body.code).toBe('precondition_failed');
    expect((await read(alice, d.id)).state).toBe('open');
  });

  it('a member author submits; the author cannot approve; an owner approves the one digest', async () => {
    // Dave reads the session as a participant and drafts from it.
    const sharing = (await alice.get(`/v1/cowork-sessions/${ids.session}/sharing`, h).expect(200))
      .body;
    await alice
      .put(
        `/v1/cowork-sessions/${ids.session}/participants/${ids.dave}`,
        { canManage: false },
        { ...h, 'If-Match': `"${sharing.metadataRevision}"` },
      )
      .expect(200);
    const d = await create(dave, ids.session, {
      mode: 'revise',
      key: 'incident-triage',
      messages: [{ messageId: ids.label, redactions: [] }],
    });
    expect(d.canApprove).toBe(false);
    const sub = SkillChatDraftSubmission.parse(
      (
        await dave
          .post(
            `/v1/companies/${co}/skill-drafts/${d.id}/submit`,
            { revision: d.revision, candidateDigest: d.candidateDigest },
            { ...h, 'Idempotency-Key': key() },
          )
          .expect(201)
      ).body,
    );
    expect(sub.canApprove).toBe(false);
    const review = {
      versionId: sub.version.id,
      packageDigest: sub.version.packageDigest,
      priorRevision: sub.priorRevision,
    };
    await dave.post(`/v1/companies/${co}/skills/incident-triage/approvals`, review, h).expect(403);
    const ok = SkillInstallReceipt.parse(
      (
        await alice
          .post(`/v1/companies/${co}/skills/incident-triage/approvals`, review, h)
          .expect(200)
      ).body,
    );
    expect(ok.installation?.version.id).toBe(sub.version.id);
    expect(await registryTraffic()).toBe(0);
  });
});

describe('retention', () => {
  it('purging a deleted conversation removes its drafts and keeps submitted versions', async () => {
    const s = CoworkSessionCreated.parse(
      (
        await alice
          .post(
            `/v1/projects/${p.commerceProject}/cowork-sessions`,
            { title: 'Short-lived', clientSessionId: randomUUID() },
            h,
          )
          .expect(201)
      ).body,
    ).session.id;
    const m = await say(s, 0, 'Close the incident with a summary.');
    const d = await create(alice, s, {
      mode: 'new',
      key: 'incident-close',
      messages: [{ messageId: m, redactions: [] }],
    });
    const sub = SkillChatDraftSubmission.parse(
      (
        await alice
          .post(
            `/v1/companies/${co}/skill-drafts/${d.id}/submit`,
            { revision: d.revision, candidateDigest: d.candidateDigest },
            { ...h, 'Idempotency-Key': key() },
          )
          .expect(201)
      ).body,
    );
    await alice.delete(`/v1/cowork-sessions/${s}`, h).expect(204);
    // Hidden at once: the draft is still the author's, but its source is unreadable.
    const hidden = await read(alice, d.id);
    expect(hidden.sources[0]!.available).toBe(false);
    await db.su.query(`SELECT public.cowork_session_purge($1)`, [tenant]);
    await alice.get(`/v1/companies/${co}/skill-drafts/${d.id}`, h).expect(404);
    const left = await db.su.query(
      `SELECT (SELECT count(*) FROM skill_chat_drafts WHERE id = $1)::int AS drafts,
              (SELECT count(*) FROM skill_chat_draft_sources WHERE draft_id = $1)::int AS sources,
              (SELECT count(*) FROM skill_chat_draft_revisions WHERE draft_id = $1)::int AS revisions,
              (SELECT count(*) FROM skill_chat_draft_submissions WHERE draft_id = $1)::int AS subs`,
      [d.id],
    );
    expect(left.rows[0]).toEqual({ drafts: 0, sources: 0, revisions: 0, subs: 1 });
    const v = await db.su.query(`SELECT package_digest FROM skill_versions WHERE id = $1`, [
      sub.version.id,
    ]);
    expect(v.rows[0].package_digest).toBe(sub.version.packageDigest);
  });
});
