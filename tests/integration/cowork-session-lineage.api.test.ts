import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentSessionCreated,
  Disclosure,
  DisclosureCreated,
  ForkCreated,
  SessionAllowanceView,
  SessionMessagePage,
  SessionSharing,
  SessionTurnList,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { LINEAGE_API_ENV, lineageWorld, type LineageWorld } from '../support/lineage.js';

/**
 * Cowork 14f (ADR-0244): fork at a message, reviewed `@@` delivery and sponsored agent-created
 * conversations. Real PostgreSQL (RLS as app_runtime), Keycloak tokens, the Rust API, a real
 * enrolled installation for file pins and real signed run envelopes. No worker listens, so runs
 * stay queued; the superuser only marks tasks ready.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: LineageWorld;
const m: Record<string, string> = {};

const messages = async (who = w.alice, sid: string) =>
  SessionMessagePage.parse(
    (await who.get(`/v1/cowork-sessions/${sid}/messages?limit=100`, w.h).expect(200)).body,
  ).items;
const runCount = async () =>
  Number(
    (await db.su.query(`SELECT count(*) AS n FROM agent_runs WHERE tenant_id = $1`, [w.tenant]))
      .rows[0].n,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { env: LINEAGE_API_ENV });
  w = await lineageWorld(api, db, 'lineage-int');
  // Session A: two messages, a pinned turn (message 3), then a later message.
  const task = await w.readyTask(w.p.analyticsProject, 'Summarize the funnel');
  m.task = task;
  m.one = await w.say(w.alice, w.ids.a!, 'Ship the totals today, then the regional split.', [
    { kind: 'task', id: task },
  ]);
  m.two = await w.say(w.dave, w.ids.a!, 'I will check the regional split.');
  const t = await w.pinnedTurn(w.ids.a!, task, [w.pin]);
  m.three = t.message;
  m.turn = t.turn;
  m.run = t.run;
  m.four = await w.say(w.alice, w.ids.a!, 'Later: the totals are wrong.');
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('fork at a message', () => {
  it('reviews exactly what the fork copies and leaves behind', async () => {
    const v = await w.reviewFork(w.alice, w.ids.a!, m.three!);
    expect(v.parent).toMatchObject({ sessionId: w.ids.a, messageId: m.three, sequence: 3 });
    expect(v.messageCount).toBe(3);
    expect(v.laterMessages).toBe(1);
    expect(v.pins).toEqual([expect.objectContaining({ ...w.pin, state: 'qualified' })]);
    // Message 1's task, and the turn message's task and run (14c records both).
    expect(v.references).toEqual({ retained: 3, dropped: 0 });
    expect(v.excluded).toContain('Messages after the selected one');
    expect(v.suggestedTitle).toBe('Fork of Funnel');
  });

  it('ends at the selected message, private to the person who forked', async () => {
    const before = await runCount();
    const v = await w.reviewFork(w.dave, w.ids.a!, m.three!);
    const client = randomUUID();
    const r = await w.fork(w.dave, w.ids.a!, v, {
      clientRequestId: client,
      title: 'Dave’s branch',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const created = ForkCreated.parse(r.body);
    expect(created.replayed).toBe(false);
    const child = created.session.id;
    expect(created.session).toMatchObject({ title: 'Dave’s branch', revision: 3 });
    expect(created.session.project.id).toBe(w.p.analyticsProject);
    // The copied prefix: the parent's messages 1..3 with their authors, never message 4.
    const items = await messages(w.dave, child);
    expect(items.map((x) => [x.sequence, x.authorId, x.body])).toEqual([
      [1, w.ids.alice, 'Ship the totals today, then the regional split.'],
      [2, w.ids.dave, 'I will check the regional split.'],
      [3, w.ids.alice, 'Summarize notes.txt for me.'],
    ]);
    expect(items[0]!.references).toEqual([
      expect.objectContaining({ kind: 'task', id: m.task, status: 'retained' }),
    ]);
    // Lineage: the parent, the cutoff and the still-qualified pin.
    expect(created.lineage.origin).toMatchObject({
      kind: 'fork',
      parent: {
        sessionId: w.ids.a,
        title: 'Funnel',
        readable: true,
        messageId: m.three,
        sequence: 3,
      },
      prefixDigest: v.prefixDigest,
      pins: [w.pin],
      referencesDropped: 0,
      createdBy: w.ids.dave,
    });
    // Private: no participant, turn, queued draft or run was copied; nobody else sees it.
    const sharing = SessionSharing.parse(
      (await w.dave.get(`/v1/cowork-sessions/${child}/sharing`, w.h).expect(200)).body,
    );
    expect(sharing.ownerId).toBe(w.ids.dave);
    expect(sharing.participants).toEqual([]);
    expect(
      SessionTurnList.parse(
        (await w.dave.get(`/v1/cowork-sessions/${child}/turns`, w.h).expect(200)).body,
      ).items,
    ).toEqual([]);
    await w.alice.get(`/v1/cowork-sessions/${child}`, w.h).expect(404);
    await w.carol.get(`/v1/cowork-sessions/${child}`, w.h).expect(404);
    expect(await runCount()).toBe(before);
    // The parent is unchanged.
    expect((await messages(w.alice, w.ids.a!)).length).toBe(4);
    // A retry returns the same child; another request under the same ID is refused.
    const again = await w.fork(w.dave, w.ids.a!, v, {
      clientRequestId: client,
      title: 'Dave’s branch',
    });
    expect(again.status).toBe(200);
    expect(ForkCreated.parse(again.body)).toMatchObject({ replayed: true, session: { id: child } });
    const reused = await w.fork(w.dave, w.ids.a!, v, { clientRequestId: client, title: 'Other' });
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe('idempotency_key_reuse');
    m.child = child;
  });

  it('forks at the first message and refuses a message of another session', async () => {
    const v = await w.reviewFork(w.alice, w.ids.a!, m.one!);
    expect(v.messageCount).toBe(1);
    expect(v.pins).toEqual([]);
    const r = await w.fork(w.alice, w.ids.a!, v);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const child = ForkCreated.parse(r.body).session.id;
    expect((await messages(w.alice, child)).map((x) => x.sequence)).toEqual([1]);
    const other = await w.forkPreview(w.alice, w.ids.c!, m.one!);
    expect(other.status).toBe(400);
  });

  it('refuses a fork whose review no longer matches', async () => {
    const v = await w.reviewFork(w.alice, w.ids.a!, m.two!);
    const r = await w.fork(w.alice, w.ids.a!, v, { prefixDigest: `sha256:${'0'.repeat(64)}` });
    expect(r.status).toBe(412);
    expect(r.body.code).toBe('session_fork_review_stale');
    const s = await w.fork(w.alice, w.ids.a!, v, { messageSequence: 3 });
    expect(s.status).toBe(412);
  });
});

describe('@@ reviewed disclosure', () => {
  it('delivers the reviewed excerpt once to the reviewed recipients', async () => {
    const excerpt = 'the regional split';
    const v = await w.reviewDisclosure(w.alice, w.ids.a!, m.one!, excerpt, w.ids.c!);
    expect(v).toMatchObject({
      source: { sessionId: w.ids.a, messageId: m.one, sequence: 1 },
      excerpt,
      excerptStart: 28,
      hop: 1,
      destination: { kind: 'session', sessionId: w.ids.c, title: 'Launch notes' },
    });
    expect(v.destination.recipients).toEqual(
      expect.arrayContaining([
        { userId: w.ids.alice, role: 'owner' },
        { userId: w.ids.dave, role: 'participant' },
      ]),
    );
    expect(v.destination.recipients).toHaveLength(2);
    const before = (await messages(w.alice, w.ids.c!)).length;
    const client = randomUUID();
    const r = await w.disclose(w.alice, w.ids.a!, v, excerpt, { clientRequestId: client });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const d = DisclosureCreated.parse(r.body).disclosure;
    expect(d).toMatchObject({
      state: 'delivered',
      excerpt,
      actorId: w.ids.alice,
      source: { sessionId: w.ids.a, title: 'Funnel', readable: true },
      destination: { sessionId: w.ids.c, title: 'Launch notes', readable: true },
      proof: {
        sourceSessionId: w.ids.a,
        sourceMessageId: m.one,
        sourceSequence: 1,
        excerptDigest: v.excerptDigest,
        destinationSessionId: w.ids.c,
        recipientRevision: v.destination.recipientRevision,
        hop: 1,
      },
    });
    const after = await messages(w.dave, w.ids.c!);
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toMatchObject({ body: excerpt, authorId: w.ids.alice });
    expect(after.at(-1)!.id).toBe(d.destination.messageId);
    // A retry delivers nothing more; a changed excerpt under the same key is refused.
    const again = await w.disclose(w.alice, w.ids.a!, v, excerpt, { clientRequestId: client });
    expect(again.status).toBe(200);
    expect(DisclosureCreated.parse(again.body)).toMatchObject({
      replayed: true,
      disclosure: { id: d.id },
    });
    const changed = await w.disclose(w.alice, w.ids.a!, v, 'the totals', {
      clientRequestId: client,
    });
    expect(changed.status).toBe(422);
    expect(changed.body.code).toBe('idempotency_key_reuse');
    expect((await messages(w.alice, w.ids.c!)).length).toBe(before + 1);
    // Both ends show it; the receipt reads from either end.
    const dest = await w.lineage(w.dave, w.ids.c!);
    expect(dest.received).toEqual([
      expect.objectContaining({
        disclosureId: d.id,
        messageId: d.destination.messageId,
        other: expect.objectContaining({ sessionId: w.ids.a, messageId: m.one, readable: true }),
      }),
    ]);
    const src = await w.lineage(w.alice, w.ids.a!);
    expect(src.sent).toEqual([expect.objectContaining({ disclosureId: d.id, messageId: m.one })]);
    for (const sid of [w.ids.a!, w.ids.c!])
      expect(
        Disclosure.parse(
          (await w.alice.get(`/v1/cowork-sessions/${sid}/disclosures/${d.id}`, w.h).expect(200))
            .body,
        ).id,
      ).toBe(d.id);
    await w.alice.get(`/v1/cowork-sessions/${w.ids.b}/disclosures/${d.id}`, w.h).expect(404);
    m.delivered = d.destination.messageId;
  });

  it('delivers only sanitized text and refuses text that is not in the message', async () => {
    const mid = await w.say(w.alice, w.ids.a!, 'Pay ‮example‬ now\u0007 please');
    const v = await w.reviewDisclosure(w.alice, w.ids.a!, mid, 'Pay ‮example‬ now\u0007', w.ids.c!);
    expect(v.excerpt).toBe('Pay example now');
    const r = await w.disclose(w.alice, w.ids.a!, v, 'Pay ‮example‬ now\u0007');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await messages(w.alice, w.ids.c!)).at(-1)!.body).toBe('Pay example now');
    const bad = await w.discPreview(w.alice, w.ids.a!, {
      messageId: mid,
      excerpt: 'pay example',
      destination: { kind: 'session', sessionId: w.ids.c },
    });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('session_disclosure_excerpt_mismatch');
  });

  it('lets a participant share their own message', async () => {
    const v = await w.reviewDisclosure(w.dave, w.ids.a!, m.two!, 'regional split', w.ids.c!);
    const r = await w.disclose(w.dave, w.ids.a!, v, 'regional split');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  });
});

describe('agent-created conversations', () => {
  it('creates an empty conversation for the sponsor, consuming one slot and starting no run', async () => {
    const g = await w.grant(w.alice, w.ids.a!, m.turn!, {
      maxSessions: 2,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    const allowance = SessionAllowanceView.parse(g.body).allowance!;
    expect(allowance).toMatchObject({
      runId: m.run,
      agentId: w.agent,
      sponsorId: w.ids.alice,
      maxSessions: 2,
      used: 0,
      state: 'active',
    });
    // Everyone in the session sees it; nobody but the sponsor changes it.
    const seen = SessionAllowanceView.parse(
      (
        await w.carol
          .get(`/v1/cowork-sessions/${w.ids.a}/turns/${m.turn}/session-allowance`, w.h)
          .expect(200)
      ).body,
    );
    expect(seen.allowance?.id).toBe(allowance.id);
    const before = await runCount();
    const client = randomUUID();
    const r = await w.asAgent(m.run!, { clientRequestId: client, title: 'Regional split notes' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const c = AgentSessionCreated.parse(r.body);
    expect(c).toMatchObject({
      projectId: w.p.analyticsProject,
      sponsorId: w.ids.alice,
      agentId: w.agent,
      runId: m.run,
      allowance: { used: 1, maxSessions: 2 },
      runsStarted: 0,
      replayed: false,
    });
    expect(await runCount()).toBe(before);
    const detail = (await w.alice.get(`/v1/cowork-sessions/${c.sessionId}`, w.h).expect(200)).body;
    expect(detail.session).toMatchObject({ title: 'Regional split notes', revision: 0 });
    await w.dave.get(`/v1/cowork-sessions/${c.sessionId}`, w.h).expect(404);
    expect((await w.lineage(w.alice, c.sessionId)).origin).toMatchObject({
      kind: 'agent',
      agentId: w.agent,
      agentName: 'Ada',
      sponsorId: w.ids.alice,
      runId: m.run,
      allowanceId: allowance.id,
      originSession: { sessionId: w.ids.a, title: 'Funnel', readable: true },
    });
    // A retry is the same conversation; another title under the same ID is refused.
    const again = await w.asAgent(m.run!, {
      clientRequestId: client,
      title: 'Regional split notes',
    });
    expect(again.status).toBe(200);
    expect(AgentSessionCreated.parse(again.body)).toMatchObject({
      sessionId: c.sessionId,
      replayed: true,
      allowance: { used: 1 },
    });
    const reused = await w.asAgent(m.run!, { clientRequestId: client, title: 'Other' });
    expect(reused.status).toBe(422);
    // The second slot, then none.
    const second = await w.asAgent(m.run!, { clientRequestId: randomUUID(), title: 'Second' });
    expect(second.status).toBe(201);
    const third = await w.asAgent(m.run!, { clientRequestId: randomUUID(), title: 'Third' });
    expect(third.status).toBe(409);
    expect(third.body.code).toBe('session_creation_allowance_exhausted');
    // A repeat grant with the same terms returns it; other terms are refused.
    const same = await w.grant(w.alice, w.ids.a!, m.turn!, {
      maxSessions: 2,
      expiresAt: allowance.expiresAt,
    });
    expect(same.status).toBe(200);
    const other = await w.grant(w.alice, w.ids.a!, m.turn!, {
      maxSessions: 3,
      expiresAt: allowance.expiresAt,
    });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('session_allowance_exists');
  });

  it('serializes two creations racing for the last slot', async () => {
    const task = await w.readyTask(w.p.analyticsProject, 'Race the slot');
    const t = await w.pinnedTurn(w.ids.a!, task, []);
    await w
      .grant(w.alice, w.ids.a!, t.turn, {
        maxSessions: 1,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      })
      .expect(201);
    const results = await Promise.all([
      w.asAgent(t.run, { clientRequestId: randomUUID(), title: 'First racer' }),
      w.asAgent(t.run, { clientRequestId: randomUUID(), title: 'Second racer' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.code).toBe(
      'session_creation_allowance_exhausted',
    );
    const view = SessionAllowanceView.parse(
      (
        await w.alice
          .get(`/v1/cowork-sessions/${w.ids.a}/turns/${t.turn}/session-allowance`, w.h)
          .expect(200)
      ).body,
    );
    expect(view.allowance).toMatchObject({ used: 1, state: 'exhausted' });
  });
});

describe('a revoked pin', () => {
  it('stales a fork reviewed before the revocation and is left out after it', async () => {
    const v = await w.reviewFork(w.alice, w.ids.a!, m.three!);
    expect(v.pins[0]!.state).toBe('qualified');
    await w.revokeGrant();
    const r = await w.fork(w.alice, w.ids.a!, v);
    expect(r.status).toBe(412);
    expect(r.body.code).toBe('session_fork_review_stale');
    const again = await w.reviewFork(w.alice, w.ids.a!, m.three!);
    expect(again.pins[0]!.state).toBe('unavailable');
    const ok = await w.fork(w.alice, w.ids.a!, again);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ForkCreated.parse(ok.body).lineage.origin).toMatchObject({ kind: 'fork', pins: [] });
  });
});
