import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemberList, type ChannelBinding } from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { telegramWorld, type TelegramWorld } from '../support/telegram.js';
import { PNG, pairingHelpers, sha } from '../support/channel-pairing.js';

/**
 * Cowork 20b security negatives (ADR-0232 addendum), real Keycloak principals and RLS under
 * app_runtime: unauthenticated, auditor, another member, foreign tenant, another company's file,
 * replayed and spoofed updates, command scope, stale version and binding revision, membership
 * loss between review and send, and proof that bytes reach only the pinned chat (no caller URL,
 * no sibling conversation). Nothing reaches Telegram: the adapter talks to a loopback stand-in.
 */
let w: TelegramWorld;
let h: ReturnType<typeof pairingHelpers>;
const eve = { id: 9001, username: 'eve_tg' };
const mallory = { id: 9002, username: 'mallory_tg' };
const peggy = { id: 9003, username: 'peggy_tg' };
let binding: ChannelBinding;
let report = '';
const bytes = Buffer.from('private numbers\n');
const version = async (user: string) =>
  MemberList.parse(
    (await w.alice.get(`/v1/tenants/${w.tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === user)!.version;

beforeAll(async () => {
  w = await telegramWorld('tg-pair-sec');
  h = pairingHelpers(w);
  report = await h.artifact(bytes);
  binding = await w.bind(w.dave, eve, ['status', 'file']);
  await w.bind(w.bob, peggy, ['status']);
  await h.credentialTest();
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 20b access', () => {
  it('refuses unauthenticated callers', async () => {
    const { id } = await h.fileRequest(eve, 'x');
    await w.api.anon.get(`/v1/companies/${w.p.company}/channels/pairing`, w.h).expect(401);
    await w.api.anon.get(`/v1/channel-return-requests/${id}`, w.h).expect(401);
    await w.api.anon.post(`/v1/channel-return-requests/${id}/confirm`, {}, w.h).expect(401);
    await w.api.anon.post(`${w.base}/tests`, { operation: 'credential' }, w.h).expect(401);
  });

  it('an auditor reads nothing private and changes nothing', async () => {
    const { id } = await h.fileRequest(eve, 'audit');
    const o = await h.overview(w.carol);
    expect(o.returns).toEqual([]);
    expect(o.pairings).toEqual([]);
    expect(o.viewer).toMatchObject({ canTestCredentials: false, canReview: false });
    await w.carol.get(`/v1/channel-return-requests/${id}`, w.h).expect(404);
    await w.carol
      .post(
        `/v1/channel-return-requests/${id}/confirm`,
        { artifactId: report, sha256: sha(bytes), bindingRevision: 1, expectedVersion: 1 },
        w.h,
      )
      .expect(403);
    await w.carol.post(`${w.base}/tests`, { operation: 'credential' }, w.h).expect(403);
    await w.carol
      .post(`/v1/channel-return-requests/${id}/reject`, { expectedVersion: 1 }, w.h)
      .expect(403);
  });

  it('another member neither sees nor reviews the request; members cannot test credentials', async () => {
    const { id } = await h.fileRequest(eve, 'mine');
    await w.bob.get(`/v1/channel-return-requests/${id}`, w.h).expect(404);
    await w.bob.get(`/v1/channel-return-requests/${id}/sources`, w.h).expect(404);
    await w.bob
      .get(`/v1/channel-return-requests/${id}/preview?artifactId=${report}`, w.h)
      .expect(404);
    await w.bob
      .post(`/v1/channel-return-requests/${id}/reject`, { expectedVersion: 1 }, w.h)
      .expect(404);
    await w.dave.post(`${w.base}/tests`, { operation: 'credential' }, w.h).expect(403);
    // A send test goes only to the caller's own binding.
    await w.bob
      .post(`${w.base}/tests`, { operation: 'text_send', bindingId: binding.id }, w.h)
      .expect(404);
  });

  it('a foreign tenant sees nothing', async () => {
    const { id } = await h.fileRequest(eve, 'foreign');
    const other = await createTenant(w.bob, `tg-pair-foreign-${Date.now()}`);
    const fh = { 'X-Tenant-Id': other };
    await w.bob.get(`/v1/channel-return-requests/${id}`, fh).expect(404);
    await w.bob.get(`/v1/companies/${w.p.company}/channels/pairing`, fh).expect(404);
    await w.bob
      .post(
        `/v1/channel-return-requests/${id}/confirm`,
        { artifactId: report, sha256: sha(bytes), bindingRevision: 1, expectedVersion: 1 },
        fh,
      )
      .expect(404);
  });
});

describe('Cowork 20b inbound', () => {
  it('a replayed update makes one request; a spoofed sender or wrong secret makes none', async () => {
    const before = (await w.q('SELECT 1 FROM channel_return_requests')).length;
    const u = w.nextUpdate();
    await h.fileRequest(eve, 'once', { updateId: u });
    const dup = await w.deliver(w.message(eve, '/file once', { updateId: u })).expect(200);
    expect(dup.body.disposition).toBe('duplicate');
    // Someone else writing into eve's conversation, and a wrong webhook secret.
    const spoof = await w.deliver(w.message(mallory, '/file all', { chatId: eve.id })).expect(200);
    expect(spoof.body.disposition).toBe('not_private');
    await w.deliver(w.message(eve, '/file all'), 'wrong-secret').expect(401);
    expect((await w.q('SELECT 1 FROM channel_return_requests')).length).toBe(before + 1);
  });

  it('a binding without the file command cannot ask for files', async () => {
    const r = await w.deliver(w.message(peggy, '/file everything')).expect(200);
    expect(r.body.disposition).toBe('command_not_allowed');
    expect(
      (await w.q('SELECT 1 FROM channel_return_requests WHERE external_user_id=$1', [peggy.id]))
        .length,
    ).toBe(0);
  });
});

describe('Cowork 20b review integrity', () => {
  it('refuses a file of another company, a data export and a changed digest', async () => {
    const other = (
      await w.alice
        .post(`/v1/tenants/${w.tenant}/companies`, { slug: 'globex', name: 'Globex' }, w.h)
        .expect(201)
    ).body.id as string;
    const foreign = await h.artifact(Buffer.from('other company\n'), { company: other });
    const exported = await h.artifact(Buffer.from('a,b\n'), {
      kind: 'data_export',
      type: 'text/csv; charset=utf-8',
    });
    const { id } = await h.fileRequest(eve, 'scopes');
    for (const a of [foreign, exported]) {
      const p = await h.preview(w.alice, id!, a);
      expect(p.blockers).toContain('source_not_authorized');
      expect(p.ready).toBe(false);
      const r = await w.alice
        .post(
          `/v1/channel-return-requests/${id}/confirm`,
          {
            artifactId: a,
            sha256: sha(Buffer.from('a,b\n')),
            bindingRevision: 1,
            expectedVersion: 1,
          },
          w.h,
        )
        .expect(409);
      expect(r.body.code).toBe('channel_return_source_ineligible');
    }
    const wrongDigest = await w.dave
      .post(
        `/v1/channel-return-requests/${id}/confirm`,
        { artifactId: report, sha256: sha(PNG), bindingRevision: 1, expectedVersion: 1 },
        w.h,
      )
      .expect(409);
    expect(wrongDigest.body.code).toBe('channel_return_source_ineligible');
  });

  it('refuses a stale version, a different binding revision and any destination field', async () => {
    const { id } = await h.fileRequest(eve, 'stale');
    const body = { artifactId: report, sha256: sha(bytes), bindingRevision: 1, expectedVersion: 1 };
    const stale = await w.dave
      .post(`/v1/channel-return-requests/${id}/confirm`, { ...body, expectedVersion: 2 }, w.h)
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    const moved = await w.dave
      .post(`/v1/channel-return-requests/${id}/confirm`, { ...body, bindingRevision: 2 }, w.h)
      .expect(409);
    expect(moved.body.code).toBe('channel_return_destination_changed');
    for (const extra of [{ chatId: mallory.id }, { url: 'https://example.com/upload' }])
      await w.dave
        .post(`/v1/channel-return-requests/${id}/confirm`, { ...body, ...extra }, w.h)
        .expect(400);
    await w.dave
      .get(
        `/v1/channel-return-requests/${id}/preview?artifactId=${report}&chatId=${mallory.id}`,
        w.h,
      )
      .expect(400);
    // Nothing was selected or sent by any of these.
    expect((await h.request(w.dave, id!)).state).toBe('pending');
  });

  it('every byte went only to the pinned chat through the stand-in bot API', async () => {
    const { id } = await h.fileRequest(eve, 'where');
    await h.confirm(w.dave, id!, report);
    const files = w.standIn.sends.filter((s) => s.file);
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((s) => s.chatId === eve.id && s.file!.bytes.equals(bytes))).toBe(true);
    expect(w.standIn.sends.some((s) => s.chatId === mallory.id)).toBe(false);
  });
});

describe('Cowork 20b revocation between review and send', () => {
  it('a suspended requester fences the queued return; nothing is sent', async () => {
    const { id } = await h.fileRequest(eve, 'revoked');
    w.standIn.next.push('429');
    await h.confirm(w.dave, id!, report);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await version(w.ids.dave!)}"` },
      )
      .expect(200);
    try {
      await h.clearBackoff();
      const sends = w.standIn.sends.length;
      await h.retry();
      const rows = await w.q<{ state: string; reason: string }>(
        'SELECT state, reason FROM channel_return_attempts WHERE request_id=$1',
        [id],
      );
      expect(rows).toEqual([{ state: 'fenced', reason: 'person_ineligible' }]);
      expect(w.standIn.sends.length).toBe(sends);
      // A suspended member cannot review either.
      expect([403, 404]).toContain(
        (await w.dave.get(`/v1/companies/${w.p.company}/channels/pairing`, w.h)).status,
      );
    } finally {
      await w.alice
        .post(
          `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
          { reason: 'Back' },
          { 'If-Match': `"${await version(w.ids.dave!)}"` },
        )
        .expect(200);
    }
  });

  it('the database refuses a selection for a disconnected binding or a decided request', async () => {
    const { id } = await h.fileRequest(eve, 'db');
    await w.dave
      .post(`/v1/channel-return-requests/${id}/reject`, { expectedVersion: 1 }, w.h)
      .expect(200);
    await expect(
      w.q(`UPDATE channel_return_requests SET state='selected', version=3 WHERE id=$1`, [id]),
    ).rejects.toThrow(/decided once/);
    await expect(w.q(`UPDATE channel_pairing_decisions SET decision='approved'`)).rejects.toThrow();
  });
});
