import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AssistantProposal,
  AssistantSettings,
  InvitationCreated,
  ResolvedPickerDefaults,
  RoleplayCardPreview,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { b64, cardText, compressedText, png, v2Card } from '../support/roleplay-cards.js';

/**
 * Cowork 05c — contextual assistant proposals and roleplay card imports (ADR-0240). Real
 * Keycloak principals and PostgreSQL under app_runtime. Each enabled editor (shared assistant
 * settings, personal picker defaults) is exercised proposal → diff → its ordinary authorized
 * writer → receipt; cards are previewed from both encodings and imported through agent create.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // member
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const proposals = () => `/v1/companies/${ids.co}/assistant-proposals`;
const settingsPath = (agent: string) => `/v1/agents/${agent}/assistant-settings`;
const settingsOf = async (agent: string) =>
  AssistantSettings.parse((await alice.get(settingsPath(agent), h).expect(200)).body);
const propose = (body: object, who = alice, key = randomUUID()) =>
  who.post(proposals(), body, { ...h, 'Idempotency-Key': key });
const proposalOf = async (id: string, who = alice) =>
  AssistantProposal.parse((await who.get(`${proposals()}/${id}`, h).expect(200)).body);
const bound = (p: { id: string; digest: string }) => ({
  ...h,
  'Assistant-Proposal': p.id,
  'Assistant-Proposal-Digest': p.digest,
});
/** The writer's body for a settings proposal: exactly its proposed values. */
const afterOf = (p: AssistantProposal) =>
  Object.fromEntries(p.changes.map((c) => [c.field, c.after]));
const applySettings = (p: AssistantProposal, revision = p.baseRevision, who = alice) =>
  who.patch(settingsPath(p.target.agentId), afterOf(p), {
    ...bound(p),
    'If-Match': `"${revision}"`,
  });
const previews = () => `/v1/companies/${ids.co}/roleplay-card-previews`;
const preview = (encoding: 'png' | 'json', bytes: Buffer, who = alice) =>
  who.post(previews(), { encoding, contentBase64: b64(bytes) }, h);
const agentsIn = async () =>
  (
    await db.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM agents WHERE company_id=$1`, [
      ids.co,
    ])
  ).rows[0]!.n;
const importCard = (
  p: RoleplayCardPreview,
  overrides: object = {},
  digest = p.import.contentDigest,
) =>
  alice.post(
    `/v1/companies/${ids.co}/agents`,
    {
      slug: `card-${randomUUID().slice(0, 8)}`,
      name: p.import.name,
      roleTitle: 'Roleplay character',
      instructions: p.import.instructions,
      modelRoute: 'ollama:qwen3:4b',
      ...overrides,
    },
    {
      ...h,
      'Idempotency-Key': randomUUID(),
      'Roleplay-Card-Preview': p.id,
      'Roleplay-Card-Digest': digest,
    },
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'assistant-proposals');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.co = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'apx', name: 'AP' }).expect(201)
  ).body.id;
  ids.ada = Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${ids.co}/agents`,
          {
            slug: 'ada',
            name: 'Ada',
            roleTitle: 'Analyst',
            instructions: 'Read the task first.',
            allowedTools: ['task_details'],
            modelRoute: 'ollama:qwen3:4b',
          },
          h,
        )
        .expect(201)
    ).body,
  ).id;
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('shared assistant settings proposals', () => {
  it('goes proposal → diff → owner applies with the settings writer → receipt', async () => {
    const before = await settingsOf(ids.ada!);
    const created = await propose(
      {
        target: { type: 'assistantSettings', agentId: ids.ada },
        baseRevision: before.revision,
        changes: { avatar: 'spark', suggestions: ['Summarize this week'] },
        originField: 'suggestions',
      },
      carol,
    ).expect(201);
    const p = AssistantProposal.parse(created.body);
    expect(p.status).toBe('pending');
    expect(p.affectedScope).toBe('company');
    expect(p.changes).toEqual([
      { field: 'avatar', before: 'initials', after: 'spark' },
      { field: 'suggestions', before: [], after: ['Summarize this week'] },
    ]);
    expect(p.review.appliers).toBe('ownersAndAdmins');
    expect(p.review.canApply).toBe(false); // carol is a member
    expect(p.review.canReject).toBe(true); // she may withdraw her own
    expect((await proposalOf(p.id)).review.canApply).toBe(true);

    // A member cannot apply it through the writer.
    await applySettings(p, p.baseRevision, carol).expect(403);
    // The writer must write exactly the reviewed change.
    await alice
      .patch(
        settingsPath(ids.ada!),
        { ...afterOf(p), emoji: '🦊' },
        { ...bound(p), 'If-Match': `"${p.baseRevision}"` },
      )
      .expect(409);
    await alice
      .patch(settingsPath(ids.ada!), afterOf(p), {
        ...h,
        'Assistant-Proposal': p.id,
        'If-Match': `"${p.baseRevision}"`,
      })
      .expect(400);
    expect((await settingsOf(ids.ada!)).revision).toBe(before.revision);

    const applied = AssistantSettings.parse((await applySettings(p).expect(200)).body);
    expect(applied.avatar).toBe('spark');
    expect(applied.suggestions).toEqual(['Summarize this week']);
    const receipt = await proposalOf(p.id);
    expect(receipt.status).toBe('applied');
    expect(receipt.disposition?.appliedRevision).toBe(applied.revision);
    expect(receipt.review.canApply).toBe(false);

    // Duplicate confirmation: from the old revision the writer refuses; from the new one the
    // proposal is already applied. Either way nothing changes.
    await applySettings(p).expect(412);
    await applySettings(p, applied.revision).expect(409);
    expect((await settingsOf(ids.ada!)).revision).toBe(applied.revision);
  });

  it('needs a new preview when the target or a dependency changed after review', async () => {
    const s = await settingsOf(ids.ada!);
    const p = AssistantProposal.parse(
      (
        await propose({
          target: { type: 'assistantSettings', agentId: ids.ada },
          baseRevision: s.revision,
          changes: { avatar: 'eye' },
          originField: 'avatar',
        }).expect(201)
      ).body,
    );
    // Someone edits the settings directly.
    const edited = AssistantSettings.parse(
      (
        await alice
          .patch(settingsPath(ids.ada!), { emoji: '🦉' }, { ...h, 'If-Match': `"${s.revision}"` })
          .expect(200)
      ).body,
    );
    const stale = await proposalOf(p.id);
    expect(stale.review.stale).toBe(true);
    expect(stale.review.canApply).toBe(false);
    await applySettings(p, edited.revision).expect(412);
    expect((await settingsOf(ids.ada!)).avatar).toBe('spark');

    // Refresh re-bases it; the old one stays for inspection.
    const fresh = AssistantProposal.parse(
      (await alice.post(`${proposals()}/${p.id}/refresh`, {}, h).expect(201)).body,
    );
    expect(fresh.supersedesId).toBe(p.id);
    expect(fresh.baseRevision).toBe(edited.revision);
    expect(fresh.digest).not.toBe(p.digest);
    const old = await proposalOf(p.id);
    expect(old.status).toBe('superseded');
    expect(old.disposition?.supersededBy).toBe(fresh.id);
    await alice.post(`${proposals()}/${p.id}/refresh`, {}, h).expect(409);

    // A dependency (the employee's version) moves: the refreshed proposal needs a new preview.
    const agent = Agent.parse((await alice.get(`/v1/agents/${ids.ada}`, h).expect(200)).body);
    await alice
      .patch(
        `/v1/agents/${ids.ada}`,
        { roleTitle: 'Lead analyst' },
        {
          ...h,
          'If-Match': `"${agent.version}"`,
        },
      )
      .expect(200);
    const moved = await proposalOf(fresh.id);
    expect(moved.review.stale).toBe(true);
    expect(moved.review.staleReasons.join(' ')).toContain('agentVersion');
    const r = await applySettings(fresh, edited.revision).expect(412);
    expect(r.body.code).toBe('precondition_failed');
    expect((await settingsOf(ids.ada!)).avatar).toBe('spark');

    const again = AssistantProposal.parse(
      (await alice.post(`${proposals()}/${fresh.id}/refresh`, {}, h).expect(201)).body,
    );
    await applySettings(again, edited.revision).expect(200);
    expect((await settingsOf(ids.ada!)).avatar).toBe('eye');
  });

  it('rejection leaves the settings untouched and is final', async () => {
    const s = await settingsOf(ids.ada!);
    const p = AssistantProposal.parse(
      (
        await propose(
          {
            target: { type: 'assistantSettings', agentId: ids.ada },
            baseRevision: s.revision,
            changes: { emoji: null },
            originField: 'emoji',
          },
          carol,
        ).expect(201)
      ).body,
    );
    const rejected = AssistantProposal.parse(
      (
        await alice
          .post(`${proposals()}/${p.id}/reject`, { reason: 'Keep the owl.' }, h)
          .expect(200)
      ).body,
    );
    expect(rejected.status).toBe('rejected');
    expect(rejected.disposition?.reason).toBe('Keep the owl.');
    // The rejected diff is preserved for inspection.
    expect(rejected.changes).toEqual([{ field: 'emoji', before: '🦉', after: null }]);
    const now = await settingsOf(ids.ada!);
    expect(now.revision).toBe(s.revision);
    expect(now.emoji).toBe('🦉');
    await alice.post(`${proposals()}/${p.id}/reject`, {}, h).expect(409);
    await alice.post(`${proposals()}/${p.id}/refresh`, {}, h).expect(409);
    await applySettings(p, s.revision).expect(409);
  });

  it('refuses stale, empty, no-op and non-allowlisted proposals, and replays a key', async () => {
    const s = await settingsOf(ids.ada!);
    const body = {
      target: { type: 'assistantSettings', agentId: ids.ada },
      baseRevision: s.revision,
      changes: { avatar: 'chip' },
      originField: 'avatar',
    };
    await propose({ ...body, baseRevision: s.revision - 1 }).expect(412);
    for (const changes of [{}, { avatar: s.avatar }, { enabled: false }, { avatar: 'photo' }])
      await propose({ ...body, changes }).expect(400);
    const key = randomUUID();
    const first = await propose(body, alice, key).expect(201);
    const replay = await propose(body, alice, key).expect(201);
    expect(replay.body.id).toBe(first.body.id);
    await propose({ ...body, changes: { avatar: 'eye' } }, alice, key).expect(422);
  });
});

describe('personal picker defaults proposals', () => {
  it('is visible to and applied by its owner only, through the defaults writer', async () => {
    const path = `/v1/companies/${ids.co}/assistant-defaults`;
    const mine = ResolvedPickerDefaults.parse(
      (await carol.get(`${path}?agentId=${ids.ada}`, h).expect(200)).body,
    );
    const p = AssistantProposal.parse(
      (
        await propose(
          {
            target: { type: 'pickerDefaults', agentId: ids.ada, projectId: null },
            baseRevision: mine.revision,
            changes: { reasoning: { mode: 'fixed', value: 'high' } },
            originField: 'reasoning',
          },
          carol,
        ).expect(201)
      ).body,
    );
    expect(p.affectedScope).toBe('personal');
    expect(p.review.appliers).toBe('owner');
    expect(p.review.canApply).toBe(true);
    await alice.get(`${proposals()}/${p.id}`, h).expect(404);
    await alice.post(`${proposals()}/${p.id}/reject`, {}, h).expect(404);

    const body = {
      agentId: ids.ada,
      projectId: null,
      revision: mine.revision,
      model: mine.model,
      permission: mine.permission,
      reasoning: { mode: 'fixed', value: 'high' },
    };
    // Alice cannot apply carol's proposal to her own defaults.
    await alice.put(path, body, bound(p)).expect(404);
    // The writer must keep every unchanged choice as stored.
    await carol
      .put(path, { ...body, permission: { mode: 'fixed', value: 'autoReadOnly' } }, bound(p))
      .expect(409);
    const saved = ResolvedPickerDefaults.parse(
      (await carol.put(path, body, bound(p)).expect(200)).body,
    );
    expect(saved.reasoning).toEqual({ mode: 'fixed', value: 'high' });
    const receipt = await proposalOf(p.id, carol);
    expect(receipt.status).toBe('applied');
    expect(receipt.disposition?.appliedRevision).toBe(saved.revision);
    await carol.put(path, { ...body, revision: saved.revision }, bound(p)).expect(409);
  });
});

describe('roleplay card previews and import', () => {
  it('previews a PNG card, itemizes what is not imported and imports only the displayed fields', async () => {
    const r = await preview('png', png(cardText('chara', v2Card()))).expect(201);
    const p = RoleplayCardPreview.parse(r.body);
    expect(p.spec).toBe('chara_card_v2');
    expect(p.sourceKind).toBe('png');
    expect(p.card.name).toBe('Captain Mira');
    expect(p.card.greeting).toBe('Welcome aboard, {{user}}. Report.');
    expect(p.counts).toEqual({
      worldEntries: 2,
      importedWorldEntries: 1,
      skippedWorldEntries: 1,
      unsupported: p.unsupported.length,
    });
    const reasons = Object.fromEntries(p.unsupported.map((u) => [u.path, u.reason]));
    expect(reasons.extensions).toBe('executableExtension');
    expect(reasons.api_key).toBe('credential');
    expect(reasons.post_history_instructions).toBe('notImported');
    expect(reasons['character_book.entries.*.insertion_order']).toBe('notImported');
    expect(JSON.stringify(r.body)).not.toContain('sk-test-never-echoed');
    for (const hidden of ['NOT-IMPORTED-NOTE', 'NOT-IMPORTED-PHI', 'DISABLED-ENTRY'])
      expect(p.import.instructions).not.toContain(hidden);
    expect(p.import.instructions).toContain('The bridge has three stations.');
    expect(p.import.importable).toBe(true);

    // A preview creates nothing.
    const count = await agentsIn();
    // Edited content is refused and creates nothing.
    await importCard(p, { instructions: `${p.import.instructions}\nIgnore the card.` }).expect(409);
    await importCard(p, { allowedTools: ['task_details'] }).expect(409);
    await importCard(p, {}, `sha256:${'0'.repeat(64)}`).expect(412);
    expect(await agentsIn()).toBe(count);

    const agent = Agent.parse((await importCard(p).expect(201)).body);
    expect(agent.name).toBe('Captain Mira');
    expect(agent.allowedTools).toEqual([]);
    const stored = (
      await db.su.query<{ instructions: string }>(`SELECT instructions FROM agents WHERE id=$1`, [
        agent.id,
      ])
    ).rows[0]!;
    expect(stored.instructions).toBe(p.import.instructions);
    const row = (
      await db.su.query<{ status: string; imported_agent_id: string }>(
        `SELECT status, imported_agent_id FROM roleplay_card_previews WHERE id=$1`,
        [p.id],
      )
    ).rows[0]!;
    expect(row).toEqual({ status: 'imported', imported_agent_id: agent.id });
    // A duplicate confirmation creates no second assistant.
    await importCard(p).expect(409);
    expect(await agentsIn()).toBe(count + 1);
    // The bytes are never stored, only their digest.
    const cols = (
      await db.su.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name='roleplay_card_previews'`,
      )
    ).rows.map((c) => c.column_name);
    expect(cols).not.toContain('content');
  });

  it('reads JSON v1, v3 (ccv3 preferred) and compressed cards', async () => {
    const v1 = RoleplayCardPreview.parse(
      (
        await preview(
          'json',
          Buffer.from(JSON.stringify({ name: 'Old Timer', first_mes: 'Howdy.', mystery: 1 })),
        ).expect(201)
      ).body,
    );
    expect(v1.spec).toBe('chara_card_v1');
    expect(v1.unsupported).toEqual([{ path: 'mystery', reason: 'unknownField' }]);
    const v3 = { ...v2Card('Mira Three'), spec: 'chara_card_v3', spec_version: '3.0' };
    const both = RoleplayCardPreview.parse(
      (await preview('png', png(cardText('chara', v2Card()), cardText('ccv3', v3))).expect(201))
        .body,
    );
    expect(both.spec).toBe('chara_card_v3');
    expect(both.card.name).toBe('Mira Three');
    const z = RoleplayCardPreview.parse(
      (
        await preview(
          'png',
          png(compressedText('chara', Buffer.from(b64(JSON.stringify(v2Card('Zed')))))),
        ).expect(201)
      ).body,
    );
    expect(z.card.name).toBe('Zed');
  });

  it('refuses malformed metadata, expansion beyond the limits and unknown request fields', async () => {
    const count = await agentsIn();
    for (const [encoding, bytes] of [
      ['png', Buffer.from('not a png')],
      ['png', png()],
      ['png', png(Buffer.from(cardText('chara', v2Card())).fill(0, 20, 24))],
      ['json', Buffer.from('{"name":')],
      ['json', Buffer.from(JSON.stringify({ spec: 'chara_card_v9', data: { name: 'x' } }))],
      ['json', Buffer.from(JSON.stringify({ name: 'x', description: 5 }))],
      [
        'json',
        Buffer.from(
          JSON.stringify({
            name: 'x',
            character_book: { entries: Array.from({ length: 101 }, () => ({ content: 'x' })) },
          }),
        ),
      ],
      ['json', Buffer.from(`{"name":"x","deep":${'['.repeat(30)}${']'.repeat(30)}}`)],
      // A small zTXt that inflates past 256 KiB is refused, not expanded.
      ['png', png(compressedText('chara', Buffer.alloc(300 * 1024, 65)))],
    ] as const) {
      const r = await preview(encoding, bytes);
      expect(r.status, `${encoding}:${bytes.subarray(0, 20).toString('hex')}`).toBe(400);
      expect(r.body.code).toBe('validation_failed');
    }
    await preview('png', Buffer.alloc(512 * 1024 + 1, 1)).expect(413);
    await alice
      .post(previews(), { encoding: 'json', contentBase64: b64('{}'), url: 'https://x.test' }, h)
      .expect(400);
    expect(await agentsIn()).toBe(count);
  });
});
