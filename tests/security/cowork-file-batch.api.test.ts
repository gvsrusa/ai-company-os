import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileBatch, FileBatchLease } from '@aicos/contracts';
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
 * ADR-0226 security negatives with real tokens, real RLS and real enrolled installations
 * answering over HTTP: another tenant, no or suspended membership, the wrong role (auditors and
 * members never decide write access; auditors never stage or publish), mismatched installations,
 * batches and operations, stale versions, reused keys, the shared pool token, and a lease that is
 * lost mid-publication all change nothing on the folder's behalf.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let a: { id: string; token: string };
let b: { id: string; token: string };
let poolToken: string;
const handle = randomUUID();
const sha = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');
const ids: Record<string, string> = {};

const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    w.tenant,
    state,
  ]);
const ifm = (v: number) => ({ ...w.h, 'If-Match': `"${v}"` });
const writeGrant = (cap: string, project = w.p.analyticsProject) =>
  `${grantPath(project, handle)}/write/${cap}`;
const batches = (project = w.p.analyticsProject) => `${grantPath(project, handle)}/file-batches`;
const optIn = (inst: string) => `/v1/companies/${w.p.company}/folder-write/installations/${inst}`;

/** The file-batch transport of one installation, with one bearer. */
function jobs(bearer: string, installation: string) {
  const base = `/v1/worker-pools/installations/${installation}/file-batch-jobs`;
  const post = (p: string, body: object) =>
    request(api.server)
      .post(base + p)
      .set('Authorization', `Bearer ${bearer}`)
      .send(body);
  return {
    lease: () => post('/lease', { waitSeconds: 0 }),
    renew: (attempt: string, leaseId: string) => post(`/${attempt}/renew`, { leaseId }),
    receipt: (attempt: string, leaseId: string, receipt: object) =>
      post(`/${attempt}/receipts`, { leaseId, receipt }),
    result: (attempt: string, leaseId: string, result: object) =>
      post(`/${attempt}/result`, { leaseId, result }),
  };
}

/** Propose deleting one file and answer the stage the way the real worker would. */
async function stagedDelete(file: string, text: string) {
  const r = await w.dave
    .post(
      batches(),
      { title: `Remove ${file}`, operations: [{ kind: 'delete', sources: [file] }] },
      { ...w.h, 'Idempotency-Key': `stage-${randomUUID()}` },
    )
    .expect(202);
  const batch = FileBatch.parse(r.body);
  const lease = FileBatchLease.parse((await jobs(a.token, a.id).lease().expect(200)).body);
  expect(lease).toMatchObject({ kind: 'stage', input: { batchId: batch.id, handle } });
  const opId = batch.operations[0]!.id;
  const manifest = sha(
    `aicos file batch manifest v1\n${batch.id}\n${handle}\n1\n` +
      `op ${opId} delete delete\nsrc ${sha(text)} ${file}\nout - -\n`,
  );
  const answer = (manifestDigest: string) => ({
    manifestDigest,
    operations: [
      {
        operationId: opId,
        sourceDigests: [sha(text)],
        destinationBefore: null,
        output: null,
        check: 'delete',
        reason: null,
      },
    ],
  });
  // A manifest digest that does not describe the facts is refused.
  await jobs(a.token, a.id)
    .result(lease.attemptId, lease.leaseId, answer('sha256:' + '1'.repeat(64)))
    .expect(400);
  await jobs(a.token, a.id).result(lease.attemptId, lease.leaseId, answer(manifest)).expect(204);
  const staged = FileBatch.parse(
    (await w.dave.get(`/v1/file-batches/${batch.id}`, w.h).expect(200)).body,
  );
  expect(staged).toMatchObject({ status: 'staged', manifestDigest: manifest });
  return staged;
}
const publishBody = (s: FileBatch, name = s.operations[0]!.confirmName!) => ({
  manifestDigest: s.manifestDigest,
  operations: [s.operations[0]!.id],
  confirmations: [{ operationId: s.operations[0]!.id, name }],
});

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, {
    env: {
      WORKER_POOLS_ENABLED: 'true',
      FOLDER_WRITE_BACK: 'enabled',
      POOL_HEARTBEAT_LIMIT_PER_MIN: '5000',
      POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000',
    },
  });
  w = await folderWorld(api, 'batch-sec');
  const pool = await createPool(w, 'batches');
  poolToken = pool.token;
  a = await enrollInstallation(api, pool.token);
  b = await enrollInstallation(api, pool.token);
  await installationCalls(api, a.token, a.id).register(handle).expect(201);
  await w.alice
    .put(grantPath(w.p.analyticsProject, handle), { access: 'read' }, ifm(0))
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

describe('reviewed file batches: security negatives (ADR-0226)', () => {
  it('lets only owners and admins opt installations in and grant write access', async () => {
    for (const who of [w.dave, w.carol]) {
      await who.get(`/v1/companies/${w.p.company}/folder-write`, w.h).expect(403);
      await who.put(optIn(a.id), { dedicated: true }, ifm(0)).expect(403);
      await who.put(writeGrant('stage'), { installationId: a.id }, ifm(0)).expect(403);
    }
    // Stale or invented versions change nothing.
    await w.alice.put(optIn(a.id), { dedicated: true }, ifm(3)).expect(412);
    await w.alice.put(optIn(a.id), { dedicated: true }, ifm(0)).expect(200);
    await w.alice.put(optIn(a.id), { dedicated: false }, ifm(0)).expect(412);
    // A grant names the folder's own installation, and needs a read grant of the project.
    const other = await w.alice.put(writeGrant('stage'), { installationId: b.id }, ifm(0));
    expect(other.body.code).toBe('installation_mismatch');
    const unread = await w.alice.put(
      writeGrant('stage', w.p.commerceProject),
      { installationId: a.id },
      ifm(0),
    );
    expect(unread.body.code).toBe('folder_grant_revoked');
    await w.alice.put(writeGrant('nope'), { installationId: a.id }, ifm(0)).expect(400);
    for (const cap of ['stage', 'publish'])
      await w.alice.put(writeGrant(cap), { installationId: a.id }, ifm(0)).expect(200);
    for (const who of [w.dave, w.carol])
      await who.delete(writeGrant('publish'), ifm(1)).expect(403);
    await w.alice.delete(writeGrant('publish'), ifm(7)).expect(412);
    await w.alice.delete(writeGrant('publish'), w.h).expect(428);
  });

  it('keeps the shared pool token and other installations out of the transport', async () => {
    const shared = await jobs(poolToken, a.id).lease();
    expect(shared.status).toBe(403);
    expect(shared.body.code).toBe('installation_required');
    const crossed = await jobs(b.token, a.id).lease();
    expect(crossed.status).toBe(409);
    expect(crossed.body.code).toBe('installation_mismatch');
    await jobs('not-a-token', a.id).lease().expect(401);
  });

  it('stages only for writers of a granted project, never for auditors', async () => {
    const body = { title: 'Nope', operations: [{ kind: 'delete', sources: ['notes.txt'] }] };
    await w.carol
      .post(batches(), body, { ...w.h, 'Idempotency-Key': 'test-only-carol-stage-01' })
      .expect(403);
    // No read grant of this project: the folder does not exist for it.
    await w.dave
      .post(batches(w.p.commerceProject), body, { ...w.h, 'Idempotency-Key': 'dave-other-01' })
      .expect(404);
    await w.dave.post(batches(), body, w.h).expect(400); // Idempotency-Key required
    const { rows } = await db.su.query(`SELECT count(*)::int AS n FROM file_batches`);
    expect(rows[0].n).toBe(0);
    // Nothing queued for any installation.
    await jobs(a.token, a.id).lease().expect(204);
  });

  it('reveals nothing to another tenant or to a suspended member', async () => {
    const s = await stagedDelete('notes.txt', 'hello\n');
    ids.batch = s.id;
    await w.bob.get(`/v1/file-batches/${s.id}`, w.bh).expect(404);
    await w.bob.get(`/v1/file-batches/${s.id}`, w.h).expect(404);
    await w.bob.get(`/v1/companies/${w.p.company}/file-batches`, w.bh).expect(404);
    await w.bob.get(`/v1/companies/${w.p.company}/folder-write`, w.bh).expect(404);
    await w.bob
      .post(`/v1/file-batches/${s.id}/publish`, publishBody(s), {
        ...w.bh,
        'If-Match': `"${s.version}"`,
        'Idempotency-Key': 'bob-publish-01',
      })
      .expect(404);
    await w.bob
      .put(writeGrant('stage'), { installationId: a.id }, { ...w.bh, 'If-Match': '"1"' })
      .expect(404);
    await suspend(ids.dave!, 'suspended');
    try {
      await w.dave.get(`/v1/file-batches/${s.id}`, w.h).expect(404);
      await w.dave
        .post(`/v1/file-batches/${s.id}/discard`, {}, { ...w.h, 'If-Match': `"${s.version}"` })
        .expect(404);
    } finally {
      await suspend(ids.dave!, 'active');
    }
    const seen = FileBatch.parse(
      (await w.carol.get(`/v1/file-batches/${s.id}`, w.h).expect(200)).body,
    );
    expect(seen).toMatchObject({ publishPermitted: false, stagePermitted: false });
  });

  it('publishes only the exact reviewed selection, at the reviewed version, once per key', async () => {
    const s = FileBatch.parse(
      (await w.dave.get(`/v1/file-batches/${ids.batch}`, w.h).expect(200)).body,
    );
    const other = await stagedDelete('other.txt', 'other\n');
    const url = `/v1/file-batches/${s.id}/publish`;
    const h = (v: number, key: string) => ({
      ...w.h,
      'If-Match': `"${v}"`,
      'Idempotency-Key': key,
    });
    await w.carol.post(url, publishBody(s), h(s.version, 'carol-publish-1')).expect(403);
    await w.dave.post(url, publishBody(s), h(s.version - 1, 'stale-publish-1')).expect(412);
    await w.dave
      .post(url, publishBody(s), { ...w.h, 'Idempotency-Key': 'no-version-01' })
      .expect(428);
    // Another batch's operation, or a confirmation of an unselected operation.
    await w.dave
      .post(
        url,
        { ...publishBody(s), operations: [other.operations[0]!.id], confirmations: [] },
        h(s.version, 'cross-batch-01'),
      )
      .expect(400);
    await w.dave
      .post(
        url,
        {
          ...publishBody(s),
          confirmations: [{ operationId: other.operations[0]!.id, name: 'other.txt' }],
        },
        h(s.version, 'cross-confirm-1'),
      )
      .expect(400);
    const wrong = await w.dave.post(
      url,
      publishBody(s, 'NOTES.TXT'),
      h(s.version, 'wrong-name-0001'),
    );
    expect(wrong.body.code).toBe('file_batch_confirmation_required');
    const { rows } = await db.su.query(
      `SELECT count(*)::int AS n FROM file_batch_attempts WHERE kind = 'publish'`,
    );
    expect(rows[0].n).toBe(0);

    const first = await w.dave
      .post(url, publishBody(s), h(s.version, 'publish-notes-01'))
      .expect(202);
    expect(FileBatch.parse(first.body).status).toBe('publishing');
    const replay = await w.dave.post(url, publishBody(s), h(s.version, 'publish-notes-01'));
    expect(replay.status).toBe(200);
    await w.dave
      .post(url, { ...publishBody(s), confirmations: [] }, h(s.version, 'publish-notes-01'))
      .expect(422);
    // A second publication while the first is in flight is refused.
    const busy = await w.dave.post(url, publishBody(s), h(s.version + 1, 'publish-notes-02'));
    expect(busy.body.code).toBe('file_batch_not_publishable');
    ids.other = other.id;
  });

  it('asks for reconciliation when a publication lease is lost, and refuses late answers', async () => {
    const calls = jobs(a.token, a.id);
    const first = FileBatchLease.parse((await calls.lease().expect(200)).body);
    expect(first).toMatchObject({ kind: 'publish', attempt: 1, input: { batchId: ids.batch } });
    expect(first.input.operations).toEqual([
      expect.objectContaining({ confirmation: 'notes.txt' }),
    ]);
    // Another installation cannot report on it.
    const crossed = await jobs(b.token, b.id).renew(first.attemptId, first.leaseId);
    expect([404, 409]).toContain(crossed.status);
    // The lease runs out: the next lease resumes the same attempt under a new lease.
    await db.su.query(
      `UPDATE file_batch_attempts SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [first.attemptId],
    );
    const second = FileBatchLease.parse((await calls.lease().expect(200)).body);
    expect(second).toMatchObject({ attemptId: first.attemptId, attempt: 2 });
    expect(second.leaseId).not.toBe(first.leaseId);
    await calls.renew(first.attemptId, first.leaseId).expect(409);
    // Lost for good: the outcome is unknown, so the batch needs reconciliation.
    await db.su.query(
      `UPDATE file_batch_attempts SET lease_expires_at = now() - interval '1 second', attempts = 3 WHERE id = $1`,
      [first.attemptId],
    );
    await calls.lease().expect(204);
    const after = FileBatch.parse(
      (await w.dave.get(`/v1/file-batches/${ids.batch}`, w.h).expect(200)).body,
    );
    expect(after.status).toBe('reconciliation_required');
    expect(after.attempts.find((x) => x.kind === 'publish')).toMatchObject({
      status: 'expired',
      receipts: [expect.objectContaining({ status: 'pending' })],
    });
    await calls
      .receipt(first.attemptId, second.leaseId, {
        operationId: after.operations[0]!.id,
        status: 'applied',
        destinationAfter: null,
        reason: null,
      })
      .expect(409);
    const again = await w.dave.post(`/v1/file-batches/${ids.batch}/publish`, publishBody(after), {
      ...w.h,
      'If-Match': `"${after.version}"`,
      'Idempotency-Key': 'test-only-publish-again-01',
    });
    expect(again.body.code).toBe('file_batch_not_publishable');
    // Reconciling is a writer's decision under the publish grant; auditors cannot.
    await w.carol
      .post(
        `/v1/file-batches/${ids.batch}/reconcile`,
        {},
        { ...w.h, 'If-Match': `"${after.version}"` },
      )
      .expect(403);
  });

  it('stops publication once the publish grant or the opt-in is withdrawn', async () => {
    const s = FileBatch.parse(
      (await w.dave.get(`/v1/file-batches/${ids.other}`, w.h).expect(200)).body,
    );
    await w.alice.put(optIn(a.id), { dedicated: false }, ifm(1)).expect(200);
    const off = await w.dave.post(`/v1/file-batches/${s.id}/publish`, publishBody(s), {
      ...w.h,
      'If-Match': `"${s.version}"`,
      'Idempotency-Key': 'publish-off-0001',
    });
    expect(off.body.code).toBe('folder_write_not_dedicated');
    await w.alice.put(optIn(a.id), { dedicated: true }, ifm(2)).expect(200);
    await w.alice.delete(writeGrant('publish'), ifm(1)).expect(200);
    const revoked = await w.dave.post(`/v1/file-batches/${s.id}/publish`, publishBody(s), {
      ...w.h,
      'If-Match': `"${s.version}"`,
      'Idempotency-Key': 'test-only-publish-revoked-1',
    });
    expect(revoked.status).toBe(403);
    expect(revoked.body.code).toBe('folder_write_grant_required');
    await w.dave
      .post(`/v1/file-batches/${s.id}/discard`, {}, { ...w.h, 'If-Match': `"${s.version}"` })
      .expect(200);
    await jobs(a.token, a.id).lease().expect(204);
  });
});
