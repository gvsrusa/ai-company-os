import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signEnvelope } from '@aicos/agent-runtime';
import {
  ForkCreated,
  SessionMessagePage,
  SessionSharing,
  type DisclosurePreview,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { TEST_ENVELOPE_KEY } from '../support/api.js';
import { LINEAGE_API_ENV, lineageWorld, type LineageWorld } from '../support/lineage.js';

/**
 * Cowork 14f (ADR-0244) security: who may fork, disclose and create conversations, and what the
 * other end of each reveals. Real PostgreSQL (RLS as app_runtime), Keycloak tokens, the Rust API
 * and real signed run envelopes. The superuser only marks tasks ready, suspends a membership and
 * removes a referenced record.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: LineageWorld;
const m: Record<string, string> = {};

// The superuser bypasses the last-active-owner trigger so the only owner can be suspended.
const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(
    `BEGIN; SET LOCAL session_replication_role = replica;
     UPDATE memberships SET state = '${state}' WHERE user_id = '${user}' AND tenant_id = '${w.tenant}';
     COMMIT;`,
  );
const count = async (sid: string) =>
  SessionMessagePage.parse(
    (await w.alice.get(`/v1/cowork-sessions/${sid}/messages?limit=100`, w.h).expect(200)).body,
  ).items.length;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { env: LINEAGE_API_ENV });
  w = await lineageWorld(api, db, 'lineage-sec');
  m.one = await w.say(w.alice, w.ids.a!, 'Alice: the totals are final.');
  m.two = await w.say(w.dave, w.ids.a!, 'Dave: the split is final.');
  m.task = await w.readyTask(w.p.analyticsProject, 'Explain the spike');
  const t = await w.pinnedTurn(w.ids.a!, m.task, []);
  m.turn = t.turn;
  m.run = t.run;
  // Another tenant's session, addressed from alice's.
  m.foreign =
    (
      await w.bob.post(
        `/v1/projects/${w.p.analyticsProject}/cowork-sessions`,
        { title: 'x', clientSessionId: randomUUID() },
        w.bh,
      )
    ).body?.session?.id ?? randomUUID();
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('tenant and session isolation', () => {
  it('refuses anonymous callers, another tenant and people outside the session', async () => {
    await api.anon
      .post(`/v1/cowork-sessions/${w.ids.a}/forks/preview`, { messageId: m.one })
      .expect(401);
    await api.anon.get(`/v1/cowork-sessions/${w.ids.a}/lineage`).expect(401);
    // bob with his own tenant header, and with alice's (he is no member there).
    for (const h of [w.bh, w.h]) {
      expect(
        (await w.bob.post(`/v1/cowork-sessions/${w.ids.a}/forks/preview`, { messageId: m.one }, h))
          .status,
      ).toBe(404);
      expect((await w.bob.get(`/v1/cowork-sessions/${w.ids.a}/lineage`, h)).status).toBe(404);
      expect(
        (
          await w.bob.post(
            `/v1/cowork-sessions/${w.ids.a}/disclosures/preview`,
            {
              messageId: m.one,
              excerpt: 'totals',
              destination: { kind: 'session', sessionId: w.ids.c },
            },
            h,
          )
        ).status,
      ).toBe(404);
      expect(
        (await w.bob.get(`/v1/cowork-sessions/${w.ids.a}/turns/${m.turn}/session-allowance`, h))
          .status,
      ).toBe(404);
    }
    // dave is not in B (alice's own).
    const own = await w.say(w.alice, w.ids.b!, 'Private to alice.');
    expect((await w.forkPreview(w.dave, w.ids.b!, own)).status).toBe(404);
    expect((await w.dave.get(`/v1/cowork-sessions/${w.ids.b}/lineage`, w.h)).status).toBe(404);
  });

  it('keeps the auditor read-only', async () => {
    expect((await w.forkPreview(w.carol, w.ids.a!, m.one!)).status).toBe(403);
    expect(
      (
        await w.discPreview(w.carol, w.ids.a!, {
          messageId: m.one,
          excerpt: 'totals',
          destination: { kind: 'session', sessionId: w.ids.c },
        })
      ).status,
    ).toBe(403);
    expect((await w.grant(w.carol, w.ids.a!, m.turn!)).status).toBe(403);
    // Reading lineage is allowed to a participant with read access.
    await w.lineage(w.carol, w.ids.a!);
  });

  it('refuses a suspended member', async () => {
    await suspend(w.ids.dave!, 'suspended');
    try {
      expect([403, 404]).toContain((await w.forkPreview(w.dave, w.ids.a!, m.two!)).status);
      expect([403, 404]).toContain(
        (await w.dave.get(`/v1/cowork-sessions/${w.ids.a}/lineage`, w.h)).status,
      );
    } finally {
      await suspend(w.ids.dave!, 'active');
    }
  });
});

describe('fork', () => {
  it('drops references the person can no longer read and hides a parent they lost', async () => {
    const gone = await w.readyTask(w.p.analyticsProject, 'Soon gone');
    const sid = await w.session(w.alice, w.p.analyticsProject, 'Shared briefly');
    await w.alice
      .put(
        `/v1/cowork-sessions/${sid}/participants/${w.ids.dave}`,
        { canManage: false },
        {
          ...w.h,
          'If-Match': '"0"',
        },
      )
      .expect(200);
    const mid = await w.say(w.alice, sid, 'See the task.', [{ kind: 'task', id: gone }]);
    await db.su.query(`DELETE FROM tasks WHERE id = $1`, [gone]);
    const v = await w.reviewFork(w.dave, sid, mid);
    expect(v.references).toEqual({ retained: 0, dropped: 1 });
    const r = await w.fork(w.dave, sid, v);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const child = ForkCreated.parse(r.body);
    expect(child.lineage.origin).toMatchObject({ kind: 'fork', referencesDropped: 1 });
    // dave leaves the parent: the child stays his, but the parent is named by ID only.
    const share = SessionSharing.parse(
      (await w.alice.get(`/v1/cowork-sessions/${sid}/sharing`, w.h).expect(200)).body,
    );
    await w.alice
      .delete(`/v1/cowork-sessions/${sid}/participants/${w.ids.dave}`, {
        ...w.h,
        'If-Match': `"${share.metadataRevision}"`,
      })
      .expect((res) => expect([200, 204]).toContain(res.status));
    const lineage = await w.lineage(w.dave, child.session.id);
    expect(lineage.origin).toMatchObject({
      kind: 'fork',
      parent: { sessionId: sid, title: null, readable: false },
    });
    expect((await w.forkPreview(w.dave, sid, mid)).status).toBe(404);
  });

  it('cannot be forged into another person’s child', async () => {
    const r = await w.alice.post(
      `/v1/cowork-sessions/${w.ids.a}/forks`,
      {
        clientRequestId: randomUUID(),
        messageId: m.one,
        messageSequence: 1,
        prefixDigest: `sha256:${'a'.repeat(64)}`,
        reviewDigest: `sha256:${'a'.repeat(64)}`,
        title: 'x',
        ownerId: w.ids.dave,
      },
      w.h,
    );
    expect(r.status).toBe(400);
  });
});

describe('@@ disclosure', () => {
  const review = (who = w.alice, mid = m.one!, dest = w.ids.c!, excerpt = 'totals') =>
    w.discPreview(who, w.ids.a!, {
      messageId: mid,
      excerpt,
      destination: { kind: 'session', sessionId: dest },
    });

  it('refuses a foreign or unknown destination and a destination in another project alike', async () => {
    for (const dest of [randomUUID(), w.ids.b!, m.foreign!]) {
      const r = await review(w.alice, m.one!, dest);
      expect(r.status, dest).toBe(409);
      expect(r.body.code).toBe('session_disclosure_destination_unavailable');
    }
    // A destination dave is not in (B is alice's own) is unavailable to him too.
    const r = await review(w.dave, m.two!, w.ids.b!, 'split');
    expect(r.body.code).toBe('session_disclosure_destination_unavailable');
  });

  it('refuses a participant sharing someone else’s message', async () => {
    const r = await review(w.dave, m.one!);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('session_disclosure_forbidden');
  });

  it('refuses delivery when the recipients changed after the review', async () => {
    const sid = await w.session(w.alice, w.p.analyticsProject, 'Recipients change');
    const v: DisclosurePreview = await w.reviewDisclosure(w.alice, w.ids.a!, m.one!, 'totals', sid);
    await w.alice
      .put(
        `/v1/cowork-sessions/${sid}/participants/${w.ids.dave}`,
        { canManage: false },
        {
          ...w.h,
          'If-Match': `"${v.destination.recipientRevision}"`,
        },
      )
      .expect(200);
    const before = await count(sid);
    const r = await w.disclose(w.alice, w.ids.a!, v, 'totals');
    expect(r.status).toBe(412);
    expect(r.body.code).toBe('session_disclosure_review_stale');
    expect(await count(sid)).toBe(before);
  });

  it('refuses an expired or altered review and an excerpt changed after it', async () => {
    const v = await w.reviewDisclosure(w.alice, w.ids.a!, m.one!, 'totals', w.ids.c!);
    const before = await count(w.ids.c!);
    const expired = await w.disclose(w.alice, w.ids.a!, v, 'totals', {
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(expired.status).toBe(412);
    expect(expired.body.code).toBe('session_disclosure_review_expired');
    const far = await w.disclose(w.alice, w.ids.a!, v, 'totals', {
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(far.status).toBe(412);
    const changed = await w.disclose(w.alice, w.ids.a!, v, 'the totals');
    expect(changed.status).toBe(412);
    expect(changed.body.code).toBe('session_disclosure_review_stale');
    expect(await count(w.ids.c!)).toBe(before);
  });

  it('stops reciprocal forwarding at the first hop', async () => {
    const v = await w.reviewDisclosure(w.alice, w.ids.a!, m.one!, 'totals are final', w.ids.c!);
    const r = await w.disclose(w.alice, w.ids.a!, v, 'totals are final');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const delivered = r.body.disclosure.destination.messageId as string;
    const back = await w.discPreview(w.alice, w.ids.c!, {
      messageId: delivered,
      excerpt: 'totals',
      destination: { kind: 'session', sessionId: w.ids.a },
    });
    expect(back.status).toBe(409);
    expect(back.body.code).toBe('session_disclosure_forwarding_refused');
    // Not even into a third conversation.
    const third = await w.session(w.alice, w.p.analyticsProject, 'Third');
    const onward = await w.discPreview(w.alice, w.ids.c!, {
      messageId: delivered,
      excerpt: 'totals',
      destination: { kind: 'session', sessionId: third },
    });
    expect(onward.body.code).toBe('session_disclosure_forwarding_refused');
  });

  it('names the other end only to a reader who can read it', async () => {
    // Session B is alice's only; she shares from it into a conversation dave reads.
    const own = await w.say(w.alice, w.ids.b!, 'Exports are late.');
    const cid = await w.session(w.alice, w.p.commerceProject, 'Commerce shared');
    await w.alice
      .put(
        `/v1/cowork-sessions/${cid}/participants/${w.ids.dave}`,
        { canManage: false },
        {
          ...w.h,
          'If-Match': '"0"',
        },
      )
      .expect(200);
    const v = await w.reviewDisclosure(w.alice, w.ids.b!, own, 'Exports are late', cid);
    const r = await w.disclose(w.alice, w.ids.b!, v, 'Exports are late');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.disclosure.id as string;
    const seen = await w.lineage(w.dave, cid);
    expect(seen.received[0]).toMatchObject({ disclosureId: id, other: null });
    const d = (await w.dave.get(`/v1/cowork-sessions/${cid}/disclosures/${id}`, w.h).expect(200))
      .body;
    expect(d.source).toBeNull();
    expect(d.excerpt).toBe('Exports are late');
    // Nor through the source end he cannot see.
    await w.dave.get(`/v1/cowork-sessions/${w.ids.b}/disclosures/${id}`, w.h).expect(404);
  });
});

describe('agent-created conversations', () => {
  it('resolves the sponsor from the run and refuses anything else', async () => {
    // No allowance yet.
    const none = await w.asAgent(m.run!, { clientRequestId: randomUUID(), title: 'Early' });
    expect(none.status).toBe(403);
    expect(none.body.code).toBe('session_creation_not_allowed');
    // Only the person who authorized the turn grants it.
    const byDave = await w.grant(w.dave, w.ids.a!, m.turn!);
    expect(byDave.status).toBe(403);
    expect(byDave.body.code).toBe('session_allowance_sponsor_required');
    await w.grant(w.alice, w.ids.a!, m.turn!).expect(201);
    // A forged sponsor, project or owner in the body is refused; nothing is created.
    for (const extra of [
      { sponsorId: w.ids.dave },
      { projectId: w.p.commerceProject },
      { ownerId: w.ids.dave },
    ]) {
      const r = await w.asAgent(m.run!, {
        clientRequestId: randomUUID(),
        title: 'Forged',
        ...extra,
      });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
    // An envelope for another run, an expired one, another tenant's and no envelope at all.
    const other = await w.asAgent(
      m.run!,
      { clientRequestId: randomUUID(), title: 'x' },
      w.envelope(randomUUID()),
    );
    expect(other.status).toBe(401);
    const expired = signEnvelope(
      { runId: m.run!, tenantId: w.tenant, exp: Math.floor(Date.now() / 1000) - 10 },
      TEST_ENVELOPE_KEY,
    );
    expect(
      (await w.asAgent(m.run!, { clientRequestId: randomUUID(), title: 'x' }, expired)).status,
    ).toBe(401);
    const foreign = await w.asAgent(
      m.run!,
      { clientRequestId: randomUUID(), title: 'x' },
      w.envelope(m.run!, randomUUID()),
    );
    // ponytail: another tenant's envelope fails in the shared service scope (no principal); only
    // assert that nothing is created, as the 14d run-envelope test does.
    expect(foreign.status).not.toBe(201);
    await api.anon
      .post(`/v1/agent-runs/${m.run}/cowork-sessions`, {
        clientRequestId: randomUUID(),
        title: 'x',
      })
      .expect(401);
    const count0 = Number(
      (await db.su.query(`SELECT count(*) AS n FROM cowork_session_lineage WHERE origin = 'agent'`))
        .rows[0].n,
    );
    expect(count0).toBe(0);
  });

  it('stops creating once the sponsor revokes the allowance or loses the origin session', async () => {
    const ok = await w.asAgent(m.run!, { clientRequestId: randomUUID(), title: 'Allowed' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    // dave cannot revoke alice's allowance.
    expect(
      (await w.dave.delete(`/v1/cowork-sessions/${w.ids.a}/turns/${m.turn}/session-allowance`, w.h))
        .status,
    ).toBe(403);
    await w.alice
      .delete(`/v1/cowork-sessions/${w.ids.a}/turns/${m.turn}/session-allowance`, w.h)
      .expect(200);
    const revoked = await w.asAgent(m.run!, {
      clientRequestId: randomUUID(),
      title: 'After revoke',
    });
    expect(revoked.status).toBe(403);
    expect(revoked.body.code).toBe('session_creation_not_allowed');
  });

  it('refuses a sponsor who is no longer an active member', async () => {
    const task = await w.readyTask(w.p.analyticsProject, 'Sponsor leaves');
    const t = await w.pinnedTurn(w.ids.a!, task, []);
    await w.grant(w.alice, w.ids.a!, t.turn).expect(201);
    await suspend(w.ids.alice!, 'suspended');
    try {
      const r = await w.asAgent(t.run, { clientRequestId: randomUUID(), title: 'No sponsor' });
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('session_creation_not_allowed');
    } finally {
      await suspend(w.ids.alice!, 'active');
    }
  });

  it('refuses a run whose turn ended', async () => {
    const task = await w.readyTask(w.p.analyticsProject, 'Turn ends');
    const t = await w.pinnedTurn(w.ids.a!, task, []);
    await w.grant(w.alice, w.ids.a!, t.turn).expect(201);
    await w.endTurn(t.turn, 'completed');
    const r = await w.asAgent(t.run, { clientRequestId: randomUUID(), title: 'Too late' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('session_creation_run_fenced');
    const g = await w.grant(w.alice, w.ids.a!, t.turn, {
      maxSessions: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(g.status).toBe(409);
  });

  it('never lets the runtime role move the counter or write agent lineage directly', async () => {
    const rows = await db.su.query(
      `SELECT has_column_privilege('app_runtime', 'cowork_session_creation_allowances', 'used', 'UPDATE') AS used,
              has_column_privilege('app_runtime', 'cowork_session_lineage', 'run_id', 'INSERT') AS run`,
    );
    expect(rows.rows[0]).toEqual({ used: false, run: false });
  });
});
