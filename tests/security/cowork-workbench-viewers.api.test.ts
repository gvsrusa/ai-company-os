import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionSharing } from '@aicos/contracts';
import {
  artifact,
  CRITERIA,
  evidence,
  memberVersion,
  previewWorld,
  reviewed,
  sha,
  write,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import type { Selection } from '../support/artifact-derivatives.js';
import {
  attachBody,
  conversation,
  excerptPreview,
  excerptPreviewPath,
  viewerPath,
} from '../support/workbench-viewers.js';

/**
 * Cowork 22e security: viewer profiles and HTML excerpts reach evidence only through a criterion
 * selection the caller may read now, and an excerpt reaches only a conversation the caller can
 * write in, in the task's own project. Another tenant, a suspended member, an auditor, a foreign
 * criterion, a destination in another project or tenant, a revoked destination, a stale digest,
 * a stale task version and a duplicate attach all fail without writing anything.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let htmlId: string;
let htmlEv: string;
let mathEv: string;
let bEv: string;
let sid: string;
const HTML = Buffer.from(
  '<html><body><h1>Totals</h1><form><input name="pin" value="9911"></form><p>North 1,200</p></body></html>',
);
const liveA = (evidenceId: string, extra: Partial<Selection> = {}): Selection => ({
  position: 2,
  criterion: CRITERIA[2]!,
  taskVersion: a.version,
  evidenceId,
  ...extra,
});
const range = { start: 0, end: 1 };
const attachPath = (s: string) => `/v1/cowork-sessions/${s}/html-excerpts`;
const messageCount = async (s: string) =>
  (
    await w.db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM cowork_session_messages WHERE session_id = $1`,
      [s],
    )
  ).rows[0]!.n;

beforeAll(async () => {
  w = await previewWorld('workbench-viewers-sec');
  a = await reviewed(w, 'Task A');
  b = await reviewed(w, 'Task B');
  htmlId = await artifact(w, HTML, { run: a.run.id, type: 'text/html; charset=utf-8' });
  htmlEv = await evidence(w, 'run', a.run.id, `artifact:${htmlId}`, sha(HTML));
  const m = await write(w, a.run.id, 7, 'f.math', 'x^2');
  mathEv = await evidence(w, 'run', a.run.id, `artifact:${m.id}`, m.digest);
  const body = Buffer.from('<p>task b</p>');
  const bid = await artifact(w, body, { run: b.run.id, type: 'text/html; charset=utf-8' });
  bEv = await evidence(w, 'run', b.run.id, `artifact:${bid}`, sha(body));
  sid = await conversation(w, w.dave, w.p.analyticsProject, 'Dave notes');
}, 180_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

describe('who may view and attach', () => {
  it('requires a token and a tenant', async () => {
    expect(
      (await w.api.anon.post(viewerPath(a.task.id, 'math-v1', liveA(mathEv)), undefined, w.h))
        .status,
    ).toBe(401);
    expect(
      (await w.api.anon.post(excerptPreviewPath(a.task.id, liveA(htmlEv)), {}, w.h)).status,
    ).toBe(401);
    expect((await w.api.anon.post(attachPath(sid), {}, w.h)).status).toBe(401);
  });

  it('hides everything from another tenant, whatever tenant header it sends', async () => {
    const v = await excerptPreview(w, w.dave, a.task.id, liveA(htmlEv), range, sid);
    for (const h of [w.h, { 'X-Tenant-Id': w.other }]) {
      expect([403, 404]).toContain(
        (await w.bob.post(viewerPath(a.task.id, 'math-v1', liveA(mathEv)), undefined, h)).status,
      );
      expect([403, 404]).toContain(
        (
          await w.bob.post(
            excerptPreviewPath(a.task.id, liveA(htmlEv)),
            { range, destination: { kind: 'session', sessionId: sid } },
            h,
          )
        ).status,
      );
      expect([403, 404, 409]).toContain(
        (await w.bob.post(attachPath(sid), attachBody(a.task.id, liveA(htmlEv), v), h)).status,
      );
    }
    expect(await messageCount(sid)).toBe(0);
  });

  it('lets an auditor read a viewer but neither render it nor disclose an excerpt', async () => {
    await w.carol.post(viewerPath(a.task.id, 'math-v1', liveA(mathEv)), undefined, w.h).expect(403);
    await w.carol.get(viewerPath(a.task.id, 'math-v1', liveA(mathEv)), w.h).expect(200);
    const carolSid = sid; // carol cannot see dave's conversation either; the role refuses first.
    await w.carol
      .post(
        excerptPreviewPath(a.task.id, liveA(htmlEv)),
        { range, destination: { kind: 'session', sessionId: carolSid } },
        w.h,
      )
      .expect(403);
    const v = await excerptPreview(w, w.dave, a.task.id, liveA(htmlEv), range, sid);
    await w.carol.post(attachPath(sid), attachBody(a.task.id, liveA(htmlEv), v), w.h).expect(403);
    expect(await messageCount(sid)).toBe(0);
  });

  it('stops a suspended member, and resumes after reinstatement', async () => {
    const v = await excerptPreview(w, w.dave, a.task.id, liveA(htmlEv), range, sid);
    const body = attachBody(a.task.id, liveA(htmlEv), v);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
      )
      .expect(200);
    try {
      expect([403, 404]).toContain((await w.dave.post(attachPath(sid), body, w.h)).status);
      expect([403, 404]).toContain(
        (await w.dave.post(viewerPath(a.task.id, 'math-v1', liveA(mathEv)), undefined, w.h)).status,
      );
      expect(await messageCount(sid)).toBe(0);
    } finally {
      await w.alice
        .post(
          `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
          { reason: 'Back' },
          { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
        )
        .expect(200);
    }
    await w.dave.post(attachPath(sid), body, w.h).expect(201);
    // A duplicate attach returns the first message; nothing is attached twice.
    await w.dave.post(attachPath(sid), body, w.h).expect(200);
    expect(await messageCount(sid)).toBe(1);
    const text = await w.db.su.query(
      `SELECT body FROM cowork_session_messages WHERE session_id = $1`,
      [sid],
    );
    expect(text.rows).toEqual([{ body: 'Totals\n\nNorth 1,200' }]);
  });
});

describe('what may be addressed', () => {
  it('refuses a foreign criterion: evidence of another task, an unknown one, changed text', async () => {
    for (const q of [liveA(bEv), liveA(randomUUID()), liveA(htmlEv, { criterion: 'Other' })]) {
      const r = await w.dave.post(
        excerptPreviewPath(a.task.id, q),
        { range, destination: { kind: 'session', sessionId: sid } },
        w.h,
      );
      // Unknown or foreign evidence is not found; changed criterion text is a refused selection.
      expect([400, 404]).toContain(r.status);
      expect(r.body.excerpt).toBeUndefined();
      expect([400, 404]).toContain(
        (await w.dave.post(viewerPath(a.task.id, 'math-v1', q), undefined, w.h)).status,
      );
    }
  });

  it('refuses a destination in another project or tenant, or one the caller cannot see', async () => {
    const commerce = await conversation(w, w.dave, w.p.commerceProject, 'Elsewhere');
    const alices = await conversation(w, w.alice, w.p.analyticsProject, 'Alice private');
    // An ID from no conversation here (another tenant's, or none) is the same refusal.
    for (const dest of [commerce, alices, randomUUID()]) {
      const r = await w.dave.post(
        excerptPreviewPath(a.task.id, liveA(htmlEv)),
        { range, destination: { kind: 'session', sessionId: dest } },
        w.h,
      );
      expect(r.status, dest).toBe(409);
      expect(r.body.code).toBe('html_excerpt_destination_unavailable');
      expect(JSON.stringify(r.body)).not.toContain('Alice private');
    }
    // Company and project ids are never accepted from the body.
    const extra = await w.dave.post(
      excerptPreviewPath(a.task.id, liveA(htmlEv)),
      {
        range,
        destination: { kind: 'session', sessionId: sid, projectId: w.p.commerceProject },
      },
      w.h,
    );
    expect(extra.status).toBe(400);
    expect(await messageCount(commerce)).toBe(0);
  });

  it('refuses a destination revoked after the review, and changed recipients', async () => {
    const shared = await conversation(w, w.alice, w.p.analyticsProject, 'Shared');
    await w.alice
      .put(
        `/v1/cowork-sessions/${shared}/participants/${w.ids.dave}`,
        { canManage: false },
        {
          ...w.h,
          'If-Match': '"0"',
        },
      )
      .expect(200);
    const v = await excerptPreview(w, w.dave, a.task.id, liveA(htmlEv), range, shared);
    expect(v.destination.recipients).toEqual(
      expect.arrayContaining([
        { userId: w.ids.alice, role: 'owner' },
        { userId: w.ids.dave, role: 'participant' },
      ]),
    );
    const sharing = SessionSharing.parse(
      (await w.alice.get(`/v1/cowork-sessions/${shared}/sharing`, w.h).expect(200)).body,
    );
    await w.alice
      .delete(`/v1/cowork-sessions/${shared}/participants/${w.ids.dave}`, {
        ...w.h,
        'If-Match': `"${sharing.metadataRevision}"`,
      })
      .expect(204);
    const r = await w.dave.post(attachPath(shared), attachBody(a.task.id, liveA(htmlEv), v), w.h);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('html_excerpt_destination_unavailable');
    // Added back: the people changed since the review, so it must be reviewed again.
    const now = SessionSharing.parse(
      (await w.alice.get(`/v1/cowork-sessions/${shared}/sharing`, w.h).expect(200)).body,
    );
    await w.alice
      .put(
        `/v1/cowork-sessions/${shared}/participants/${w.ids.dave}`,
        { canManage: false },
        {
          ...w.h,
          'If-Match': `"${now.metadataRevision}"`,
        },
      )
      .expect(200);
    const stale = await w.dave.post(
      attachPath(shared),
      attachBody(a.task.id, liveA(htmlEv), v),
      w.h,
    );
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe('html_excerpt_review_stale');
    expect(await messageCount(shared)).toBe(0);
  });

  it('refuses a stale digest: the stored bytes changed after the review', async () => {
    const bytes = Buffer.from('<p>First</p><p>Second</p>');
    const id = await artifact(w, bytes, { run: a.run.id, type: 'text/html; charset=utf-8' });
    const ev = await evidence(w, 'run', a.run.id, `artifact:${id}`, sha(bytes));
    const v = await excerptPreview(w, w.dave, a.task.id, liveA(ev), range, sid);
    const before = await messageCount(sid);
    // Artifacts are immutable to every role; only a storage fault (simulated with triggers off)
    // could change the bytes under a recorded digest.
    const forged = Buffer.from('<p>Forgd</p><p>Second</p>').toString('hex');
    await w.db.su.query(
      `BEGIN; SET LOCAL session_replication_role = replica;
       UPDATE artifacts SET bytes = decode('${forged}', 'hex') WHERE id = '${id}'; COMMIT;`,
    );
    const r = await w.dave.post(attachPath(sid), attachBody(a.task.id, liveA(ev), v), w.h);
    expect(r.status).toBe(412);
    expect(r.body.code).toBe('html_excerpt_source_stale');
    expect(await messageCount(sid)).toBe(before);
  });

  it('refuses a stale task version', async () => {
    const r = await w.dave.post(
      excerptPreviewPath(a.task.id, liveA(htmlEv, { taskVersion: a.version + 5 })),
      { range, destination: { kind: 'session', sessionId: sid } },
      w.h,
    );
    expect([404, 409, 412]).toContain(r.status);
    expect(r.body.excerpt).toBeUndefined();
  });

  it('never accepts client text or HTML', async () => {
    const r = await w.dave.post(
      excerptPreviewPath(a.task.id, liveA(htmlEv)),
      { range, destination: { kind: 'session', sessionId: sid }, excerpt: '<script>x</script>' },
      w.h,
    );
    expect(r.status).toBe(400);
    const v = await excerptPreview(w, w.dave, a.task.id, liveA(htmlEv), range, sid);
    const bad = await w.dave.post(
      attachPath(sid),
      { ...attachBody(a.task.id, liveA(htmlEv), v), excerpt: 'forged' },
      w.h,
    );
    expect(bad.status).toBe(400);
  });
});
