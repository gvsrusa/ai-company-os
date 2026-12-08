import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FolderExplorer, FolderIntake, FolderIntakeLease } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import {
  createPool,
  enrollInstallation,
  folderWorld,
  grantPath,
  installationCalls,
  type FolderWorld,
} from '../support/folder-grants.js';

/**
 * Cowork 09b (ADR-0219 addendum) negative paths, with enrolled installations answering over
 * HTTP: another tenant, a suspended member, the auditor role, mismatched intake and item ids,
 * a stale explorer cursor, a reused idempotency key, the shared pool token, another installation
 * of the same pool, and a download link used by someone other than the asker.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let a: { id: string; token: string };
let b: { id: string; token: string };
let poolToken: string;
const handle = randomUUID();
const sha = (s: string | Buffer) => 'sha256:' + createHash('sha256').update(s).digest('hex');
const ids: Record<string, string> = {};
const text = 'private bytes\n';

const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    w.tenant,
    state,
  ]);
const intakes = () => `/v1/projects/${w.p.analyticsProject}/folder-intakes`;
const explorer = (q = '') => `/v1/projects/${w.p.analyticsProject}/folder-explorer${q}`;
const keyed = (k = randomUUID()) => ({ ...w.h, 'Idempotency-Key': `intake-${k}` });
const declaration = (name = 'brief.txt', body = text) => ({
  rootHandle: handle,
  intent: 'attachment',
  destination: null,
  items: [
    { name, observedType: 'text/plain', sizeBytes: Buffer.byteLength(body), digest: sha(body) },
  ],
});
const upload = (intake: string, item: string, body = text, who = w.dave, h = w.h) =>
  who.put(`/v1/folder-intakes/${intake}/items/${item}/content`, Buffer.from(body), {
    ...h,
    'Content-Type': 'application/octet-stream',
  });

/** The intake transport of one installation, with one bearer. */
function transport(bearer: string, installation: string) {
  const base = `/v1/worker-pools/installations/${installation}`;
  const r = () => request(api.server);
  const auth = (t: request.Test) => t.set('Authorization', `Bearer ${bearer}`);
  return {
    capabilities: (capabilities: string[]) =>
      auth(r().put(`${base}/folder-capabilities`)).send({ capabilities }),
    lease: () => auth(r().post(`${base}/folder-intake-jobs/lease`)).send({ waitSeconds: 0 }),
    content: (t: string, leaseId: string) =>
      auth(r().get(`${base}/folder-intake-jobs/${t}/content?leaseId=${leaseId}`)),
    result: (t: string, leaseId: string, body: string) =>
      auth(r().post(`${base}/folder-intake-jobs/${t}/result`)).send({
        leaseId,
        result: { sizeBytes: Buffer.byteLength(body), digest: sha(body) },
      }),
  };
}

async function declared(k?: string) {
  const r = await w.dave.post(intakes(), declaration(), keyed(k));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return FolderIntake.parse(r.body);
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, {
    env: {
      WORKER_POOLS_ENABLED: 'true',
      FOLDER_PREVIEW_DELIVERY: 'api-relay',
      FOLDER_WRITE_BACK: 'enabled',
      POOL_HEARTBEAT_LIMIT_PER_MIN: '5000',
      POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000',
    },
  });
  w = await folderWorld(api, 'intake-sec');
  const pool = await createPool(w, 'intake');
  poolToken = pool.token;
  a = await enrollInstallation(api, pool.token);
  b = await enrollInstallation(api, pool.token);
  await installationCalls(api, a.token, a.id).register(handle).expect(201);
  await w.alice
    .put(grantPath(w.p.analyticsProject, handle), { access: 'read' }, { ...w.h, 'If-Match': '"0"' })
    .expect(200);
  for (const [k, who] of [
    ['dave', w.dave],
    ['carol', w.carol],
  ] as const)
    ids[k] = (await who.get('/v1/me').expect(200)).body.id as string;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('file intake isolation (ADR-0219 addendum)', () => {
  it('refuses intake to an installation that never reported intake support', async () => {
    const r = await w.dave.post(intakes(), declaration(), keyed());
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('folder_worker_unsupported');
  });

  it('accepts capability reports only from the installation itself', async () => {
    await transport(poolToken, a.id).capabilities(['intake-v1']).expect(403);
    await transport(b.token, a.id).capabilities(['intake-v1']).expect(409);
    const ok = await transport(a.token, a.id).capabilities(['intake-v1', 'later-v9']).expect(200);
    expect(ok.body).toEqual({ installationId: a.id, capabilities: ['intake-v1'] });
  });

  it('reveals nothing to another tenant or to a suspended member', async () => {
    const n = await declared();
    ids.intake = n.id;
    ids.item = n.items[0]!.id;
    await w.bob.get(`/v1/folder-intakes/${n.id}`, w.bh).expect(404);
    await w.bob.get(`/v1/folder-intakes/${n.id}`, w.h).expect(404);
    await w.bob.get(explorer(), w.bh).expect(404);
    await w.bob
      .post(intakes(), declaration(), { ...w.bh, 'Idempotency-Key': 'bob-intake-1' })
      .expect(404);
    await upload(n.id, ids.item!, text, w.bob, w.bh).expect(404);
    await suspend(ids.dave!, 'suspended');
    try {
      await w.dave.get(`/v1/folder-intakes/${n.id}`, w.h).expect(404);
      await w.dave.get(explorer(), w.h).expect(404);
      await upload(n.id, ids.item!).expect(404);
    } finally {
      await suspend(ids.dave!, 'active');
    }
  });

  it('lets auditors look but never send, save or copy', async () => {
    const seen = FolderExplorer.parse((await w.carol.get(explorer(), w.h).expect(200)).body);
    expect(seen.writePermitted).toBe(false);
    expect((await w.carol.post(intakes(), declaration(), keyed())).status).toBe(403);
    expect((await upload(ids.intake!, ids.item!, text, w.carol)).status).toBe(403);
    const save = await w.carol.post(
      `/v1/folder-intakes/${ids.intake}/save`,
      { title: 'Save', destination: 'inbox' },
      keyed(),
    );
    expect(save.status).toBe(403);
    const copy = await w.carol.post(
      `/v1/projects/${w.p.analyticsProject}/folder-transfers`,
      {
        title: 'Copy',
        kind: 'copy',
        source: { rootHandle: handle, path: 'a.txt' },
        destination: { rootHandle: handle, path: 'b.txt' },
      },
      keyed(),
    );
    expect(copy.status).toBe(403);
  });

  it('never mixes intakes and items, and refuses a reused key with another declaration', async () => {
    const other = await declared();
    await upload(ids.intake!, other.items[0]!.id).expect(404);
    await upload(other.id, ids.item!).expect(404);
    const k = randomUUID();
    await w.dave.post(intakes(), declaration('one.txt'), keyed(k)).expect(201);
    const reused = await w.dave.post(intakes(), declaration('two.txt'), keyed(k));
    expect(reused.status).toBe(422);
  });

  it('refuses a cursor issued for another set of roots, and a malformed one', async () => {
    const forged = Buffer.from(`${'0'.repeat(24)}:50`).toString('base64url');
    const stale = await w.dave.get(explorer(`?q=a&cursor=${forged}`), w.h);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('folder_cursor_stale');
    expect((await w.dave.get(explorer('?q=a&cursor=%%%'), w.h)).status).toBe(400);
    expect((await w.dave.get(explorer('?cursor=abc'), w.h)).status).toBe(400);
    expect((await w.dave.get(explorer('?tenantId=x'), w.h)).status).toBe(400);
  });

  it('keeps the shared pool token and other installations out of the byte transport', async () => {
    await upload(ids.intake!, ids.item!).expect(202);
    await transport(poolToken, a.id).lease().expect(403);
    expect((await transport(b.token, b.id).lease()).status).toBe(204);
    const lease = FolderIntakeLease.parse(
      (await transport(a.token, a.id).lease().expect(200)).body,
    );
    expect(lease.input).toMatchObject({ direction: 'upload', handle, itemId: ids.item });
    const t = lease.transferId;
    expect((await transport(b.token, a.id).content(t, lease.leaseId)).status).toBe(409);
    expect((await transport(b.token, b.id).content(t, lease.leaseId)).status).toBe(409);
    expect((await transport(a.token, a.id).content(t, randomUUID())).status).toBe(409);
    expect((await transport(b.token, b.id).result(t, lease.leaseId, text)).status).toBe(409);
    const got = await transport(a.token, a.id).content(t, lease.leaseId).buffer(true);
    expect(got.status).toBe(200);
    await transport(a.token, a.id).result(t, lease.leaseId, text).expect(204);
    // A late second answer changes nothing.
    expect((await transport(a.token, a.id).result(t, lease.leaseId, text)).status).toBe(409);
    const n = FolderIntake.parse(
      (await w.dave.get(`/v1/folder-intakes/${ids.intake}`, w.h).expect(200)).body,
    );
    expect(n.items[0]).toMatchObject({ state: 'pinned', receivedDigest: sha(text) });
  });

  it('gives a download only to the member who asked for it', async () => {
    const asked = await w.dave
      .post(`/v1/folder-intakes/${ids.intake}/items/${ids.item}/downloads`, {}, w.h)
      .expect(202);
    const t = asked.body.id as string;
    await w.bob.get(`/v1/folder-intake-transfers/${t}`, w.bh).expect(404);
    await w.alice.get(`/v1/folder-intake-transfers/${t}/content`, w.h).expect(404);
    await w.carol
      .post(`/v1/folder-intakes/${ids.intake}/items/${ids.item}/downloads`, {}, w.h)
      .expect(403);
  });
});
