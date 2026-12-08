import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitChangePreview, GitIndexAttempt, GitIndexLease } from '@aicos/contracts';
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
 * Cowork 10c security negatives with real tokens, real RLS and enrolled installations answering
 * over HTTP: other tenants, suspended members, auditors, projects without the folder,
 * installations without `git-index-v1`, the shared pool token, forged answers and receipts,
 * stale reviews, reused keys, a lost lease, and grants revoked between review and effect.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let a: { id: string; token: string };
let b: { id: string; token: string };
let poolToken: string;
let daveId = '';
let grantVersion = 0;
const code = randomUUID(); // on installation a (git-index-v1)
const plain = randomUUID(); // on installation b (no git-index-v1)
const ifm = (v: number) => ({ ...w.h, 'If-Match': `"${v}"` });
const blob = (n: string) => `100644 sha1:${n.repeat(40)}`;
const digest = (n: string) => `sha256:${n.repeat(64)}`;
const inspections = (handle = code, project = w.p.analyticsProject) =>
  `${grantPath(project, handle)}/git-inspections`;

function machine(bearer: string, installation: string) {
  const base = `/v1/worker-pools/installations/${installation}/git-index-jobs`;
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

const diff = {
  added: 1,
  removed: 0,
  truncated: false,
  minimal: true,
  hunks: [
    {
      oldStart: 1,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      lines: [
        { op: 'add', oldLine: null, newLine: 1, text: 'x', clipped: false, noNewline: false },
      ],
    },
  ],
};
const entry = (path: string, extra: object = {}) => ({
  path,
  staged: null,
  unstaged: 'M',
  head: blob('1'),
  index: blob('1'),
  working: digest('2'),
  stagedDiff: null,
  unstagedDiff: diff,
  unsupported: null,
  ...extra,
});
const worktreeId = 'a'.repeat(32);
const inspection = (entries: object[]) => ({
  worktrees: [
    {
      id: worktreeId,
      path: 'repo',
      repositoryId: 'b'.repeat(32),
      head: { state: 'commit', oid: 'c'.repeat(40), branch: 'main' },
      indexChecksum: digest('3'),
      entries,
      truncated: false,
    },
  ],
});

/** A completed inspection of `code`, answered by installation a. */
async function inspected(
  entries: object[] = [
    entry('a.txt'),
    entry('bin.dat', { unstagedDiff: null, unsupported: 'binary' }),
  ],
) {
  const r = await w.dave.post(inspections(), {}, w.h).expect(202);
  const lease = GitIndexLease.parse((await machine(a.token, a.id).lease().expect(200)).body);
  expect(lease.kind).toBe('inspect');
  await machine(a.token, a.id)
    .result(lease.attemptId, lease.leaseId, inspection(entries))
    .expect(204);
  return r.body.id as string;
}
const preview = (id: string, paths = ['a.txt'], action = 'stage') =>
  w.dave.post(`/v1/git-index-attempts/${id}/mutation-preview`, { worktreeId, action, paths }, w.h);
const confirm = (id: string, reviewDigest: string, key: string, paths = ['a.txt']) =>
  w.dave.post(
    `/v1/git-index-attempts/${id}/mutations`,
    { worktreeId, action: 'stage', paths, reviewDigest, confirmations: [] },
    { ...w.h, 'Idempotency-Key': key },
  );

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
  w = await folderWorld(api, 'git-sec');
  const pool = await createPool(w, 'git');
  poolToken = pool.token;
  a = await enrollInstallation(api, pool.token);
  b = await enrollInstallation(api, pool.token);
  await installationCalls(api, a.token, a.id).register(code, 1, 'Code').expect(201);
  await installationCalls(api, b.token, b.id).register(plain, 1, 'Plain').expect(201);
  await capabilities(a, ['intake-v1', 'git-index-v1']);
  await capabilities(b, ['intake-v1']);
  for (const h of [code, plain])
    await w.alice.put(grantPath(w.p.analyticsProject, h), { access: 'read' }, ifm(0)).expect(200);
  await w.alice
    .put(
      `/v1/companies/${w.p.company}/folder-write/installations/${a.id}`,
      { dedicated: true },
      ifm(0),
    )
    .expect(200);
  daveId = (await w.dave.get('/v1/me').expect(200)).body.id as string;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Git changes: security negatives (Cowork 10c)', () => {
  let inspectionId = '';

  it('inspects only folders the project may read, on installations that support it', async () => {
    await w.bob.post(inspections(), {}, w.bh).expect(404);
    await w.bob.post(inspections(), {}, w.h).expect(404);
    await w.dave.post(inspections(code, w.p.commerceProject), {}, w.h).expect(404);
    await w.dave.post(inspections(), { path: '/etc' }, w.h).expect(400);
    const unsupported = await w.dave.post(inspections(plain), {}, w.h);
    expect(unsupported.body.code).toBe('git_inspection_unsupported');
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [daveId, w.tenant],
    );
    try {
      await w.dave.post(inspections(), {}, w.h).expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [daveId, w.tenant],
      );
    }
    // An inspection changes nothing, so an auditor may look.
    const r = await w.carol.post(inspections(), {}, w.h).expect(202);
    inspectionId = r.body.id as string;
  });

  it('keeps the shared token, other installations and forged answers out of the transport', async () => {
    expect((await machine(poolToken, a.id).lease()).body.code).toBe('installation_required');
    expect((await machine(b.token, a.id).lease()).body.code).toBe('installation_mismatch');
    await machine(b.token, b.id).lease().expect(204);
    const lease = GitIndexLease.parse((await machine(a.token, a.id).lease().expect(200)).body);
    expect(lease.attemptId).toBe(inspectionId);
    expect(lease.input).toMatchObject({ kind: 'inspect', handle: code, generation: 1 });
    const jobs = machine(a.token, a.id);
    for (const forged of [
      inspection([entry('/etc/passwd')]),
      inspection([entry('a.txt', { working: '/home/me/a.txt' })]),
      inspection([{ ...entry('a.txt'), hostPath: '/home/me' }]),
      { ...inspection([]), extra: 1 },
    ])
      await jobs.result(lease.attemptId, lease.leaseId, forged).expect(400);
    await machine(b.token, a.id).result(lease.attemptId, lease.leaseId, inspection([])).expect(409);
    await jobs.result(lease.attemptId, lease.leaseId, inspection([entry('a.txt')])).expect(204);
    await w.bob.get(`/v1/git-index-attempts/${inspectionId}`, w.bh).expect(404);
    const seen = GitIndexAttempt.parse(
      (await w.carol.get(`/v1/git-index-attempts/${inspectionId}`, w.h).expect(200)).body,
    );
    expect(seen.inspection!.worktrees[0]!.entries).toHaveLength(1);
    expect(seen.mutationAvailability).toBe('not_permitted');
  });

  it('reviews changes only for writers with a publish grant, exactly and freshly', async () => {
    const id = await inspected();
    await w.carol
      .post(
        `/v1/git-index-attempts/${id}/mutation-preview`,
        { worktreeId, action: 'stage', paths: ['a.txt'] },
        w.h,
      )
      .expect(403);
    const noGrant = await preview(id);
    expect(noGrant.status).toBe(403);
    expect(noGrant.body.code).toBe('folder_write_grant_required');
    await w.alice
      .put(
        `${grantPath(w.p.analyticsProject, code)}/write/publish`,
        { installationId: a.id },
        ifm(0),
      )
      .expect(200);
    expect((await preview(id, ['bin.dat'])).body.code).toBe('git_change_unsupported');
    expect((await preview(id, ['a.txt'], 'unstage')).body.code).toBe('git_change_unsupported');
    expect((await preview(id, ['missing.txt'])).body.code).toBe('git_change_unsupported');
    await preview(id, ['../x']).expect(400);
    const p = GitChangePreview.parse((await preview(id).expect(200)).body);
    expect(p.paths[0]).toMatchObject({ before: blob('1'), after: digest('2') });
    await w.carol
      .post(
        `/v1/git-index-attempts/${id}/mutations`,
        {
          worktreeId,
          action: 'stage',
          paths: ['a.txt'],
          reviewDigest: p.reviewDigest,
          confirmations: [],
        },
        { ...w.h, 'Idempotency-Key': 'carol-git-01' },
      )
      .expect(403);
    expect((await confirm(id, digest('9'), 'stale-git-01')).body.code).toBe(
      'git_change_review_changed',
    );
    await w.dave
      .post(
        `/v1/git-index-attempts/${id}/mutations`,
        {
          worktreeId,
          action: 'stage',
          paths: ['a.txt'],
          reviewDigest: p.reviewDigest,
          confirmations: [],
        },
        w.h,
      )
      .expect(400);
    // A mutation is not a source of further changes.
    const c = await confirm(id, p.reviewDigest, 'dave-git-01').expect(202);
    expect((await preview(c.body.id as string)).body.code).toBe('git_inspection_not_ready');
    expect((await confirm(id, p.reviewDigest, 'dave-git-01')).status).toBe(200);
    expect((await confirm(id, digest('8'), 'dave-git-01')).status).toBe(422);
  });

  it('leases the reviewed instruction, fences receipts and ends a lost change as reconciliation', async () => {
    const jobs = machine(a.token, a.id);
    const first = GitIndexLease.parse((await jobs.lease().expect(200)).body);
    expect(first.kind).toBe('mutate');
    expect(first.input).toMatchObject({
      installationId: a.id,
      action: 'stage',
      worktreeId,
      worktree: 'repo',
      head: 'c'.repeat(40),
      indexChecksum: digest('3'),
      paths: [
        {
          reference: '0001',
          path: 'a.txt',
          head: blob('1'),
          index: blob('1'),
          working: digest('2'),
        },
      ],
    });
    const receipt = (reference: string) => ({
      reference,
      outcome: 'confirmed',
      status: 'staged',
      observed: digest('2'),
      reason: null,
    });
    // Receipts name exactly the reviewed paths.
    await jobs
      .result(first.attemptId, first.leaseId, { receipts: [], indexChecksum: digest('4') })
      .expect(400);
    await jobs
      .result(first.attemptId, first.leaseId, {
        receipts: [receipt('0001'), receipt('0002')],
        indexChecksum: digest('4'),
      })
      .expect(400);
    // The lease is lost: the same instruction is leased again.
    await db.su.query(
      `UPDATE git_index_attempts SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [first.attemptId],
    );
    await jobs
      .result(first.attemptId, first.leaseId, {
        receipts: [receipt('0001')],
        indexChecksum: digest('4'),
      })
      .expect(409);
    const again = GitIndexLease.parse((await jobs.lease().expect(200)).body);
    expect(again.attemptId).toBe(first.attemptId);
    expect(again.attempt).toBe(2);
    expect(again.input).toEqual(first.input);
    // The publish grant is revoked while the change is out: its effect is unknown.
    await db.su.query(
      `UPDATE git_index_attempts SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [first.attemptId],
    );
    const revoked = await w.alice
      .delete(`${grantPath(w.p.analyticsProject, code)}/write/publish`, ifm(1))
      .expect(200);
    grantVersion = revoked.body.version as number;
    await jobs.lease().expect(204);
    const ended = GitIndexAttempt.parse(
      (await w.dave.get(`/v1/git-index-attempts/${first.attemptId}`, w.h).expect(200)).body,
    );
    expect([ended.status, ended.outcome]).toEqual(['failed', 'reconciliation']);
  });

  it('cancels a change never handed out when a grant changes, and keeps records immutable', async () => {
    await w.alice
      .put(
        `${grantPath(w.p.analyticsProject, code)}/write/publish`,
        { installationId: a.id },
        ifm(grantVersion),
      )
      .expect(200);
    const id = await inspected();
    const p = GitChangePreview.parse((await preview(id).expect(200)).body);
    const c = await confirm(id, p.reviewDigest, `queued-${randomUUID()}`).expect(202);
    await capabilities(a, ['intake-v1']);
    await machine(a.token, a.id).lease().expect(204);
    const ended = GitIndexAttempt.parse(
      (await w.dave.get(`/v1/git-index-attempts/${c.body.id as string}`, w.h).expect(200)).body,
    );
    expect([ended.status, ended.outcome]).toEqual(['cancelled', 'revoked']);
    const { rows } = await db.su.query(
      `SELECT relname, has_table_privilege('app_runtime', oid, 'UPDATE') AS u,
              has_table_privilege('app_runtime', oid, 'DELETE') AS d,
              relrowsecurity AS rls, relforcerowsecurity AS force
         FROM pg_class WHERE relname IN ('git_index_attempts', 'git_index_receipts')
        ORDER BY relname`,
    );
    for (const r of rows) expect(r).toMatchObject({ u: false, d: false, rls: true, force: true });
    expect(rows).toHaveLength(2);
  });
});
