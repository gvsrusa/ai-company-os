import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FileBatch,
  FileBatchLease,
  FileDuplicateCleanup,
  FileDuplicateCleanupPreview,
  FileDuplicateScan,
  FileDuplicateScanLease,
} from '@aicos/contracts';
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
 * Cowork 10b security negatives with real tokens, real RLS and enrolled installations answering
 * over HTTP: other tenants, suspended members, auditors, folders the project may not read,
 * installations that cannot prove the survivor guard, forged scan answers, and every guarded
 * publication (including a re-lease after a lost lease) carrying the guard and its v2 digest.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let a: { id: string; token: string };
let b: { id: string; token: string };
let poolToken: string;
const keep = randomUUID(); // survivor folder on installation a
const tidy = randomUUID(); // removal folder on installation a
const older = randomUUID(); // folder on installation b (no dedup-guard-v1)
const SAME = 'same bytes\n';
const sha = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');
const ifm = (v: number) => ({ ...w.h, 'If-Match': `"${v}"` });
let daveId = '';

function machine(bearer: string, installation: string, area: string) {
  const base = `/v1/worker-pools/installations/${installation}/${area}`;
  const post = (p: string, body: object) =>
    request(api.server)
      .post(base + p)
      .set('Authorization', `Bearer ${bearer}`)
      .send(body);
  return {
    lease: () => post('/lease', { waitSeconds: 0 }),
    result: (id: string, leaseId: string, result: object) =>
      post(`/${id}/result`, { leaseId, result }),
  };
}
const capabilities = (inst: { id: string; token: string }, caps: string[]) =>
  request(api.server)
    .put(`/v1/worker-pools/installations/${inst.id}/folder-capabilities`)
    .set('Authorization', `Bearer ${inst.token}`)
    .send({ capabilities: caps })
    .expect(200);
const coverage = {
  entries: 2,
  hashedBytes: 22,
  skippedLarge: 0,
  unreadable: 0,
  entryLimit: false,
  byteLimit: false,
  timeLimit: false,
  resultsTruncated: false,
};
const file = (rootHandle: string, path: string, fileId: string) => ({
  rootHandle,
  path,
  sizeBytes: SAME.length,
  digest: sha(SAME),
  fileId,
});
const scans = (project = w.p.analyticsProject) => `/v1/projects/${project}/file-duplicate-scans`;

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
  w = await folderWorld(api, 'dups-sec');
  const pool = await createPool(w, 'dups');
  poolToken = pool.token;
  a = await enrollInstallation(api, pool.token);
  b = await enrollInstallation(api, pool.token);
  await installationCalls(api, a.token, a.id).register(keep, 1, 'Keep').expect(201);
  await installationCalls(api, a.token, a.id).register(tidy, 1, 'Tidy').expect(201);
  await installationCalls(api, b.token, b.id).register(older, 1, 'Older').expect(201);
  await capabilities(a, ['intake-v1', 'batch-ops-v2', 'dedup-guard-v1']);
  await capabilities(b, ['intake-v1', 'batch-ops-v2']);
  for (const h of [keep, tidy, older])
    await w.alice.put(grantPath(w.p.analyticsProject, h), { access: 'read' }, ifm(0)).expect(200);
  await w.alice
    .put(
      `/v1/companies/${w.p.company}/folder-write/installations/${a.id}`,
      { dedicated: true },
      ifm(0),
    )
    .expect(200);
  for (const cap of ['stage', 'publish'])
    await w.alice
      .put(
        `${grantPath(w.p.analyticsProject, tidy)}/write/${cap}`,
        { installationId: a.id },
        ifm(0),
      )
      .expect(200);
  daveId = (await w.dave.get('/v1/me').expect(200)).body.id as string;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('duplicate cleanup: security negatives (Cowork 10b)', () => {
  let scanId = '';

  it('scans only folders the project may read, on installations that support it', async () => {
    await w.bob.post(scans(), { rootHandles: [keep] }, w.bh).expect(404);
    await w.bob.post(scans(), { rootHandles: [keep] }, w.h).expect(404);
    // Not granted to this project: the folder does not exist for it.
    await w.dave.post(scans(w.p.commerceProject), { rootHandles: [keep] }, w.h).expect(404);
    await w.dave.post(scans(), { rootHandles: [keep, keep] }, w.h).expect(400);
    await w.dave.post(scans(), { rootHandles: [keep], extra: 1 }, w.h).expect(400);
    const older1 = await w.dave.post(scans(), { rootHandles: [older] }, w.h);
    expect(older1.body.code).toBe('file_duplicate_scan_unsupported');
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [daveId, w.tenant],
    );
    try {
      await w.dave.post(scans(), { rootHandles: [keep] }, w.h).expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [daveId, w.tenant],
      );
    }
    // A scan changes nothing, so an auditor may look.
    const s = FileDuplicateScan.parse(
      (await w.carol.post(scans(), { rootHandles: [keep, tidy] }, w.h).expect(202)).body,
    );
    scanId = s.id;
    expect(s.unscanned).toContainEqual(
      expect.objectContaining({ rootHandle: older, reason: 'unsupported' }),
    );
  });

  it('keeps the shared token, other installations and forged answers out of the scan transport', async () => {
    const shared = await machine(poolToken, a.id, 'file-duplicate-jobs').lease();
    expect(shared.body.code).toBe('installation_required');
    const crossed = await machine(b.token, a.id, 'file-duplicate-jobs').lease();
    expect(crossed.body.code).toBe('installation_mismatch');
    await machine(b.token, b.id, 'file-duplicate-jobs').lease().expect(204);
    const lease = FileDuplicateScanLease.parse(
      (await machine(a.token, a.id, 'file-duplicate-jobs').lease().expect(200)).body,
    );
    const jobs = machine(a.token, a.id, 'file-duplicate-jobs');
    // A file outside the scan's folders, a host path or an extra key is refused.
    for (const forged of [
      { files: [file(older, 'x.txt', 'a'.repeat(32))], coverage },
      { files: [file(keep, '/etc/passwd', 'a'.repeat(32))], coverage },
      { files: [{ ...file(keep, 'x.txt', 'a'.repeat(32)), hostPath: '/home/x' }], coverage },
    ])
      await jobs.result(lease.scanId, lease.leaseId, forged).expect(400);
    await machine(b.token, a.id, 'file-duplicate-jobs')
      .result(lease.scanId, lease.leaseId, { files: [], coverage })
      .expect(409);
    await jobs
      .result(lease.scanId, lease.leaseId, {
        files: [
          file(keep, 'keep.txt', 'a'.repeat(32)),
          file(keep, 'alias.txt', 'a'.repeat(32)),
          file(tidy, 'copy.txt', 'b'.repeat(32)),
        ],
        coverage,
      })
      .expect(204);
    const done = FileDuplicateScan.parse(
      (await w.dave.get(`/v1/file-duplicate-scans/${scanId}`, w.h).expect(200)).body,
    );
    expect(done.state).toBe('complete');
    expect(done.groups[0]!.cleanup).toBe('available');
    await w.bob.get(`/v1/file-duplicate-scans/${scanId}`, w.bh).expect(404);
    // An auditor sees the group but may not remove anything.
    const seen = FileDuplicateScan.parse(
      (await w.carol.get(`/v1/file-duplicate-scans/${scanId}`, w.h).expect(200)).body,
    );
    expect(seen.groups[0]!.cleanup).toBe('not_permitted');
  });

  let staged: FileBatch;

  it('stages a guarded removal only for writers, and the lease carries the guard', async () => {
    const body = {
      survivor: { rootHandle: keep, path: 'keep.txt' },
      removals: [{ rootHandle: tidy, path: 'copy.txt' }],
    };
    await w.carol.post(`/v1/file-duplicate-scans/${scanId}/cleanup-preview`, body, w.h).expect(403);
    await w.bob.post(`/v1/file-duplicate-scans/${scanId}/cleanup-preview`, body, w.bh).expect(404);
    // The survivor's own folder has no write grant: removing there is not permitted.
    const inKeep = await w.dave.post(
      `/v1/file-duplicate-scans/${scanId}/cleanup-preview`,
      {
        survivor: { rootHandle: tidy, path: 'copy.txt' },
        removals: [{ rootHandle: keep, path: 'keep.txt' }],
      },
      w.h,
    );
    expect(inKeep.status).toBe(403);
    expect(inKeep.body.code).toBe('folder_write_grant_required');
    const p = FileDuplicateCleanupPreview.parse(
      (
        await w.dave
          .post(`/v1/file-duplicate-scans/${scanId}/cleanup-preview`, body, w.h)
          .expect(200)
      ).body,
    );
    const confirm = {
      ...body,
      reviewDigest: p.reviewDigest,
      confirmations: [{ rootHandle: tidy, path: 'copy.txt', name: 'copy.txt' }],
    };
    await w.carol
      .post(`/v1/file-duplicate-scans/${scanId}/cleanups`, confirm, {
        ...w.h,
        'Idempotency-Key': 'carol-cleanup',
      })
      .expect(403);
    await w.dave.post(`/v1/file-duplicate-scans/${scanId}/cleanups`, confirm, w.h).expect(400);
    const c = FileDuplicateCleanup.parse(
      (
        await w.dave
          .post(`/v1/file-duplicate-scans/${scanId}/cleanups`, confirm, {
            ...w.h,
            'Idempotency-Key': 'dave-cleanup-01',
          })
          .expect(202)
      ).body,
    );
    const guard = {
      handle: keep,
      generation: 1,
      path: 'keep.txt',
      digest: sha(SAME),
      sizeBytes: SAME.length,
    };
    const jobs = machine(a.token, a.id, 'file-batch-jobs');
    const lease = FileBatchLease.parse((await jobs.lease().expect(200)).body);
    expect(lease.kind).toBe('stage');
    expect((lease.input as Record<string, unknown>).survivorGuard).toEqual(guard);
    const batch = FileBatch.parse(
      (await w.dave.get(`/v1/file-batches/${c.batches[0]!.batchId}`, w.h).expect(200)).body,
    );
    const opId = batch.operations[0]!.id;
    const manifest = sha(
      `aicos file batch manifest v1\n${batch.id}\n${tidy}\n1\n` +
        `op ${opId} delete delete\nsrc ${sha(SAME)} copy.txt\nout - -\n`,
    );
    await jobs
      .result(lease.attemptId, lease.leaseId, {
        manifestDigest: manifest,
        operations: [
          {
            operationId: opId,
            sourceDigests: [sha(SAME)],
            destinationBefore: null,
            output: null,
            check: 'delete',
            reason: null,
          },
        ],
      })
      .expect(204);
    staged = FileBatch.parse(
      (await w.dave.get(`/v1/file-batches/${batch.id}`, w.h).expect(200)).body,
    );
    expect(staged.status).toBe('staged');
  });

  it('publishes a guarded batch only with its guard and v2 digest, including after a lost lease', async () => {
    const opId = staged.operations[0]!.id;
    const publish = () =>
      w.dave.post(
        `/v1/file-batches/${staged.id}/publish`,
        {
          manifestDigest: staged.manifestDigest,
          operations: [opId],
          confirmations: [{ operationId: opId, name: 'copy.txt' }],
        },
        { ...ifm(staged.version), 'Idempotency-Key': `publish-${randomUUID()}` },
      );
    // The installation stops proving the guard: no direct publication either.
    await capabilities(a, ['intake-v1', 'batch-ops-v2']);
    const refused = await publish();
    expect(refused.body.code).toBe('file_duplicate_guard_unavailable');
    await capabilities(a, ['intake-v1', 'batch-ops-v2', 'dedup-guard-v1']);
    expect((await publish()).status).toBe(202);
    const v2 = sha(
      `aicos file batch selection v2\n${staged.id}\n${staged.manifestDigest}\n` +
        `survivor ${keep} 1 ${sha(SAME)} ${SAME.length} keep.txt\n${opId} copy.txt\n`,
    );
    const v1 = sha(
      `aicos file batch selection v1\n${staged.id}\n${staged.manifestDigest}\n${opId} copy.txt\n`,
    );
    const jobs = machine(a.token, a.id, 'file-batch-jobs');
    const first = FileBatchLease.parse((await jobs.lease().expect(200)).body);
    const input = first.input as Record<string, unknown>;
    expect(input.selectionDigest).toBe(v2);
    expect(input.selectionDigest).not.toBe(v1);
    expect(input.survivorGuard).toMatchObject({ handle: keep, path: 'keep.txt' });
    // The lease is lost: the re-lease still carries the guard.
    await db.su.query(
      `UPDATE file_batch_attempts SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [first.attemptId],
    );
    const again = FileBatchLease.parse((await jobs.lease().expect(200)).body);
    expect(again.attemptId).toBe(first.attemptId);
    expect(again.attempt).toBe(2);
    expect((again.input as Record<string, unknown>).survivorGuard).toEqual(input.survivorGuard);
    expect((again.input as Record<string, unknown>).selectionDigest).toBe(v2);
    // The survivor's read grant is revoked: the next lease cancels the attempt.
    await db.su.query(
      `UPDATE file_batch_attempts SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [first.attemptId],
    );
    const grant = await w.alice
      .get(`/v1/projects/${w.p.analyticsProject}/folder-grants`, w.h)
      .expect(200);
    const kept = (grant.body.items as { rootHandle: string; version: number }[]).find(
      (g) => g.rootHandle === keep,
    )!;
    await w.alice.delete(grantPath(w.p.analyticsProject, keep), ifm(kept.version)).expect(200);
    await jobs.lease().expect(204);
    const { rows } = await db.su.query(
      `SELECT status, outcome FROM file_batch_attempts WHERE id = $1`,
      [first.attemptId],
    );
    expect(rows[0]).toEqual({ status: 'cancelled', outcome: 'revoked' });
  });

  it('keeps guards immutable for the runtime role', async () => {
    const { rows } = await db.su.query(
      `SELECT has_table_privilege('app_runtime', 'file_batch_survivor_guards', 'UPDATE') AS u,
              has_table_privilege('app_runtime', 'file_batch_survivor_guards', 'DELETE') AS d,
              relrowsecurity AS rls, relforcerowsecurity AS force
         FROM pg_class WHERE relname = 'file_batch_survivor_guards'`,
    );
    expect(rows[0]).toEqual({ u: false, d: false, rls: true, force: true });
  });
});
