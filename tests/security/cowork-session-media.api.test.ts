import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionMediaList } from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import { usageWorld, type UsageWorld } from '../support/session-usage.js';
import { content, intake, mediaBase, png, preview, stage } from '../support/session-media.js';

/**
 * Cowork 14g negatives: another tenant, no or suspended membership, a role without send
 * authority (auditor), another person's or another session's media handle, and direct database
 * access as app_runtime. Real PostgreSQL and Keycloak; nothing about tenant isolation is mocked.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let u: UsageWorld;
let a: string;
let b: string;
let staged: string;
let sent: string;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  w = await folderWorld(api, 'session-media-sec');
  u = await usageWorld(w);
  a = u.ids.a!;
  b = u.ids.b!;
  staged = (await stage(w.alice, w.h, a, intake(png()))).id;
  const s = await stage(w.alice, w.h, a, intake(png(2, 2)));
  const p = await preview(w.alice, w.h, a, s.id);
  const rev = (await db.su.query(`SELECT revision FROM cowork_sessions WHERE id = $1`, [a])).rows[0]
    .revision as number;
  await w.alice
    .post(
      `${mediaBase(a)}/${s.id}/send`,
      {
        clientMessageId: randomUUID(),
        expectedRevision: rev,
        body: 'Shared',
        consentDigest: p.send.consentDigest,
      },
      w.h,
    )
    .expect(201);
  sent = s.id;
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork 14g: tenant and membership', () => {
  it('another tenant sees nothing, with its own or the victim tenant header', async () => {
    for (const h of [w.bh, w.h]) {
      expect((await w.bob.get(mediaBase(a), h)).status).toBe(404);
      expect((await content(w.bob, h, a, sent)).status).toBe(404);
      expect((await w.bob.post(mediaBase(a), intake(png()), h)).status).toBe(404);
      expect(
        (await w.bob.delete(`${mediaBase(a)}/${sent}`, { ...h, 'If-Match': '"2"' })).status,
      ).toBe(404);
    }
  });

  it('a suspended member loses the attachment at once', async () => {
    await content(w.dave, w.h, a, sent).expect(200);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id = $2`,
      [w.tenant, u.ids.dave],
    );
    try {
      expect((await content(w.dave, w.h, a, sent)).status).toBe(404);
      expect((await w.dave.get(mediaBase(a), w.h)).status).toBe(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE tenant_id = $1 AND user_id = $2`,
        [w.tenant, u.ids.dave],
      );
    }
    await content(w.dave, w.h, a, sent).expect(200);
  });
});

describe('Cowork 14g: authority and handles', () => {
  it('an auditor reads attachments but cannot stage, review, transcribe or send', async () => {
    const l = SessionMediaList.parse((await w.carol.get(mediaBase(a), w.h).expect(200)).body);
    expect(l.canSend).toBe(false);
    expect(l.items.map((x) => x.id)).toEqual([sent]);
    await content(w.carol, w.h, a, sent).expect(200);
    expect((await w.carol.post(mediaBase(a), intake(png()), w.h)).status).toBe(403);
    expect((await w.carol.post(`${mediaBase(a)}/${staged}/preview`, {}, w.h)).status).toBe(403);
    expect(
      (
        await w.carol.post(
          `${mediaBase(a)}/${staged}/transcriptions`,
          { clientAttemptId: randomUUID(), consentDigest: `sha256:${'0'.repeat(64)}` },
          w.h,
        )
      ).status,
    ).toBe(403);
    expect(
      (await w.carol.delete(`${mediaBase(a)}/${sent}`, { ...w.h, 'If-Match': '"3"' })).status,
    ).toBe(403);
  });

  it('a foreign upload handle is not usable: another person, another session', async () => {
    // Dave holds a role on session a but the staged item is Alice's.
    expect((await w.dave.post(`${mediaBase(a)}/${staged}/preview`, {}, w.h)).status).toBe(404);
    expect(
      (
        await w.dave.post(
          `${mediaBase(a)}/${staged}/send`,
          {
            clientMessageId: randomUUID(),
            expectedRevision: 0,
            body: 'Mine now',
            consentDigest: `sha256:${'0'.repeat(64)}`,
          },
          w.h,
        )
      ).status,
    ).toBe(404);
    // Alice's own handle addressed through another session (another project) is not found.
    expect((await w.alice.post(`${mediaBase(b)}/${staged}/preview`, {}, w.h)).status).toBe(404);
    expect((await content(w.alice, w.h, b, sent)).status).toBe(404);
    // Dave is no role holder of session b at all.
    expect((await w.dave.get(mediaBase(b), w.h)).status).toBe(404);
  });

  it('a bad consent digest sends nothing', async () => {
    const r = await w.alice.post(
      `${mediaBase(a)}/${staged}/send`,
      {
        clientMessageId: randomUUID(),
        expectedRevision: 0,
        body: 'Unreviewed',
        consentDigest: `sha256:${'0'.repeat(64)}`,
      },
      w.h,
    );
    expect(r.status).toBe(412);
    expect(r.body.code).toBe('session_media_consent_stale');
  });
});

describe('Cowork 14g: the database as app_runtime', () => {
  it('row security hides staged media and its bytes from everyone but the uploader', async () => {
    const seen = (userId: string, tenantId = w.tenant) =>
      asRuntime(db.runtimeUrl, { userId, tenantId }, async (c) => ({
        media: (await c.query(`SELECT id FROM cowork_session_media WHERE id = $1`, [staged]))
          .rowCount,
        bytes: (
          await c.query(`SELECT 1 FROM cowork_session_media_bytes WHERE media_id = $1`, [staged])
        ).rowCount,
        sent: (
          await c.query(`SELECT 1 FROM cowork_session_media_bytes WHERE media_id = $1`, [sent])
        ).rowCount,
      }));
    expect(await seen(u.ids.alice!)).toEqual({ media: 1, bytes: 1, sent: 1 });
    expect(await seen(u.ids.dave!)).toEqual({ media: 0, bytes: 0, sent: 1 });
    const bobId = (await w.bob.get('/v1/me').expect(200)).body.id as string;
    expect(await seen(bobId)).toEqual({ media: 0, bytes: 0, sent: 0 });
  });

  it('disposal happens only through the custody functions', async () => {
    await asRuntime(db.runtimeUrl, { userId: u.ids.alice!, tenantId: w.tenant }, async (c) => {
      await expect(
        c.query(`UPDATE cowork_session_media SET state = 'discarded' WHERE id = $1`, [staged]),
      ).rejects.toThrow(/custody/);
    });
    await asRuntime(db.runtimeUrl, { userId: u.ids.alice!, tenantId: w.tenant }, async (c) => {
      await expect(
        c.query(`DELETE FROM cowork_session_media_bytes WHERE media_id = $1`, [staged]),
      ).rejects.toThrow(/permission denied/);
    });
    await asRuntime(db.runtimeUrl, { userId: u.ids.dave!, tenantId: w.tenant }, async (c) => {
      const r = await c.query(
        `SELECT code FROM public.cowork_session_media_discard($1, 1, 'discarded')`,
        [staged],
      );
      expect(r.rows).toEqual([{ code: 'missing' }]);
    });
    // The sweeper answers only a count; nothing of any tenant's media comes back.
    await asRuntime(db.runtimeUrl, {}, async (c) => {
      const r = await c.query(`SELECT auth.cowork_session_media_expire(10) AS n`);
      expect(Object.keys(r.rows[0])).toEqual(['n']);
    });
  });
});
