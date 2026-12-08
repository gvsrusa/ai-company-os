import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FolderReadLease,
  FolderReadResult,
  ProjectFolderGrant,
  type TaskFolderPin,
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
 * ADR-0219 security negatives with real tokens, real RLS and real enrolled installations
 * answering over HTTP: another tenant, no or suspended membership, the wrong role, mismatched
 * ids (another installation, project, read or entry) and stale versions change and reveal
 * nothing.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let a: { id: string; token: string };
let b: { id: string; token: string };
let poolToken: string;
const handle = randomUUID();
const text = 'hello private world\n';
const digest = 'sha256:' + createHash('sha256').update(text).digest('hex');
const ids: Record<string, string> = {};

const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    w.tenant,
    state,
  ]);
const ifm = (v: number) => ({ ...w.h, 'If-Match': `"${v}"` });
const reads = (project: string) => `${grantPath(project, handle)}/reads`;

/** Installation A answers its next leased read the way the real worker would. */
async function answerNext(body: (lease: FolderReadLease) => object) {
  const r = await installationCalls(api, a.token, a.id).lease().expect(200);
  const lease = FolderReadLease.parse(r.body);
  await installationCalls(api, a.token, a.id)
    .result(lease.readId, lease.leaseId, body(lease))
    .expect(204);
  return lease;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, {
    env: {
      WORKER_POOLS_ENABLED: 'true',
      FOLDER_PREVIEW_DELIVERY: 'api-relay',
      POOL_HEARTBEAT_LIMIT_PER_MIN: '5000',
      POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000',
    },
  });
  w = await folderWorld(api, 'folder-sec');
  const pool = await createPool(w, 'folders');
  poolToken = pool.token;
  a = await enrollInstallation(api, pool.token);
  b = await enrollInstallation(api, pool.token);
  await installationCalls(api, a.token, a.id).register(handle).expect(201);
  const g = ProjectFolderGrant.parse(
    (
      await w.alice
        .put(grantPath(w.p.analyticsProject, handle), { access: 'read' }, ifm(0))
        .expect(200)
    ).body,
  );
  expect(g.version).toBe(1);
  for (const [k, who] of [
    ['dave', w.dave],
    ['carol', w.carol],
  ] as const)
    ids[k] = (await who.get('/v1/me').expect(200)).body.id as string;
  // A reviewed preview of the member's, ready to pin.
  const m = await w.dave.post(reads(w.p.analyticsProject), { kind: 'manifest' }, w.h).expect(202);
  await answerNext(() => ({
    directory: '',
    truncated: false,
    entries: [
      { name: 'notes.txt', kind: 'file', sizeBytes: Buffer.byteLength(text) },
      { name: 'docs', kind: 'directory', sizeBytes: null },
    ],
  }));
  const listing = FolderReadResult.parse(
    (await w.dave.get(`/v1/folder-reads/${m.body.id}`, w.h).expect(200)).body,
  );
  ids.manifest = listing.manifest!.id;
  ids.file = listing.manifest!.entries.find((e) => e.name === 'notes.txt')!.id;
  ids.dir = listing.manifest!.entries.find((e) => e.name === 'docs')!.id;
  const pv = await w.dave
    .post(
      reads(w.p.analyticsProject),
      { kind: 'preview', manifestId: ids.manifest, entryId: ids.file },
      w.h,
    )
    .expect(202);
  ids.preview = pv.body.id;
  await answerNext(() => ({
    digest,
    sizeBytes: Buffer.byteLength(text),
    previewBytes: Buffer.byteLength(text),
    truncated: false,
    text,
  }));
  ids.task = (
    await w.alice
      .post(
        `/v1/projects/${w.p.analyticsProject}/tasks`,
        { title: 'Use the notes', description: 'Read them.', acceptanceCriteria: ['Read'] },
        w.h,
      )
      .expect(201)
  ).body.id;
  ids.otherTask = (
    await w.alice
      .post(
        `/v1/projects/${w.p.commerceProject}/tasks`,
        { title: 'Elsewhere', description: 'Other project.', acceptanceCriteria: ['Done'] },
        w.h,
      )
      .expect(201)
  ).body.id;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('private folder grants: security negatives (ADR-0219)', () => {
  it('reveals nothing to another tenant', async () => {
    await w.bob.get(`/v1/companies/${w.p.company}/folder-roots`, w.bh).expect(404);
    await w.bob.get(`/v1/projects/${w.p.analyticsProject}/folder-grants`, w.bh).expect(404);
    await w.bob
      .put(
        grantPath(w.p.analyticsProject, handle),
        { access: 'read' },
        { ...w.bh, 'If-Match': '"1"' },
      )
      .expect(404);
    await w.bob.post(reads(w.p.analyticsProject), { kind: 'manifest' }, w.bh).expect(404);
    await w.bob.get(`/v1/folder-reads/${ids.preview}`, w.bh).expect(404);
    await w.bob.get(`/v1/tasks/${ids.task}/folder-pins`, w.bh).expect(404);
    // Naming the other tenant in the header discloses nothing.
    await w.bob.get(`/v1/projects/${w.p.analyticsProject}/folder-grants`, w.h).expect(404);
  });

  it('treats a suspended member as a non-member (404), then serves them again once reinstated', async () => {
    await suspend(ids.dave!, 'suspended');
    try {
      await w.dave.get(`/v1/projects/${w.p.analyticsProject}/folder-grants`, w.h).expect(404);
      await w.dave.post(reads(w.p.analyticsProject), { kind: 'manifest' }, w.h).expect(404);
      await w.dave.get(`/v1/folder-reads/${ids.preview}`, w.h).expect(404);
    } finally {
      await suspend(ids.dave!, 'active');
    }
    await w.dave.get(`/v1/folder-reads/${ids.preview}`, w.h).expect(200);
  });

  it('lets only owners and admins grant, and only writers pin', async () => {
    await w.dave.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(403);
    await w.carol.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(403);
    for (const who of [w.dave, w.carol]) {
      await who.put(grantPath(w.p.commerceProject, handle), { access: 'read' }, ifm(0)).expect(403);
      await who.delete(grantPath(w.p.analyticsProject, handle), ifm(1)).expect(403);
    }
    const list = (
      await w.carol.get(`/v1/projects/${w.p.analyticsProject}/folder-grants`, w.h).expect(200)
    ).body;
    expect(list).toMatchObject({ changePermitted: false, pinPermitted: false });
    await w.carol
      .post(
        `/v1/tasks/${ids.task}/folder-pins`,
        { readId: ids.preview, entryId: ids.file, digest },
        { ...w.h, 'Idempotency-Key': 'carol-pin-0001' },
      )
      .expect(403);
    // Reads belong to their asker: the owner cannot open or pin the member's preview.
    await w.alice.get(`/v1/folder-reads/${ids.preview}`, w.h).expect(404);
    await w.alice
      .post(
        `/v1/tasks/${ids.task}/folder-pins`,
        { readId: ids.preview, entryId: ids.file, digest },
        { ...w.h, 'Idempotency-Key': 'alice-pin-0001' },
      )
      .expect(404);
    // Nothing was written by the refused calls.
    const { rows } = await db.su.query(`SELECT count(*)::int AS n FROM task_folder_pins`);
    expect(rows[0].n).toBe(0);
  });

  it('keeps installations, projects, reads and entries apart', async () => {
    const callsB = installationCalls(api, b.token, b.id);
    // B cannot register on A's path, take A's handle, or see A's reads.
    await installationCalls(api, b.token, a.id).register(handle).expect(409);
    const taken = await callsB.register(handle);
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('folder_root_handle_taken');
    await installationCalls(api, poolToken, a.id).register(handle).expect(403);
    const m = await w.dave.post(reads(w.p.analyticsProject), { kind: 'manifest' }, w.h).expect(202);
    await callsB.lease().expect(204);
    await installationCalls(api, b.token, a.id).lease().expect(409);
    const lease = FolderReadLease.parse(
      (await installationCalls(api, a.token, a.id).lease().expect(200)).body,
    );
    expect(lease.readId).toBe(m.body.id);
    expect(lease.input).toMatchObject({ handle, path: '', kind: 'manifest' });
    const wrong = await installationCalls(api, b.token, a.id).result(
      lease.readId,
      lease.leaseId,
      {},
    );
    expect(wrong.status).toBe(409);
    const stolen = await callsB.result(lease.readId, lease.leaseId, {
      directory: '',
      truncated: false,
      entries: [],
    });
    expect(stolen.status).toBe(409);
    expect(stolen.body.code).toBe('installation_mismatch');
    // A traversal or an entry outside the directory read is refused outright.
    const bad = await installationCalls(api, a.token, a.id).result(lease.readId, lease.leaseId, {
      directory: '',
      truncated: false,
      entries: [{ name: '../etc/passwd', kind: 'file', sizeBytes: 1 }],
    });
    expect(bad.status).toBe(400);
    await installationCalls(api, a.token, a.id).fail(lease.readId, lease.leaseId, 'refused');
    // The project without a grant asks nothing.
    await w.dave.post(reads(w.p.commerceProject), { kind: 'manifest' }, w.h).expect(404);
    // A directory entry cannot be previewed, and a file is not listed.
    await w.dave
      .post(
        reads(w.p.analyticsProject),
        { kind: 'preview', manifestId: ids.manifest, entryId: ids.dir },
        w.h,
      )
      .expect(400);
    // Pins: another project's task, another entry, another digest.
    const pin = (task: string, body: object, key: string) =>
      w.dave.post(`/v1/tasks/${task}/folder-pins`, body, { ...w.h, 'Idempotency-Key': key });
    const cross = await pin(
      ids.otherTask!,
      { readId: ids.preview, entryId: ids.file, digest },
      'cross-project-1',
    );
    expect(cross.status).toBe(409);
    expect(cross.body.code).toBe('folder_pin_mismatch');
    const entry = await pin(
      ids.task!,
      { readId: ids.preview, entryId: ids.dir, digest },
      'wrong-entry-001',
    );
    expect(entry.body.code).toBe('folder_pin_mismatch');
    const other = await pin(
      ids.task!,
      { readId: ids.preview, entryId: ids.file, digest: 'sha256:' + '0'.repeat(64) },
      'wrong-digest-01',
    );
    expect(other.body.code).toBe('folder_pin_mismatch');
    await pin(ids.task!, { readId: ids.preview, entryId: ids.file, digest }, 'no').expect(400);
    // Header missing entirely.
    await w.dave
      .post(
        `/v1/tasks/${ids.task}/folder-pins`,
        { readId: ids.preview, entryId: ids.file, digest },
        w.h,
      )
      .expect(400);
  });

  it('refuses stale or missing versions and pins only under the reviewed grant version', async () => {
    const path = grantPath(w.p.analyticsProject, handle);
    await w.alice.put(path, { access: 'read' }, w.h).expect(428);
    const stale = await w.alice.put(path, { access: 'read' }, ifm(0));
    expect(stale.status).toBe(412);
    await w.alice.delete(path, ifm(7)).expect(412);
    await w.alice.delete(path, w.h).expect(428);
    // Revoke and re-grant: the version moves on, so the earlier preview no longer pins.
    const revoked = ProjectFolderGrant.parse((await w.alice.delete(path, ifm(1)).expect(200)).body);
    expect(revoked).toMatchObject({ version: 2, state: 'revoked' });
    const again = await w.alice.delete(path, ifm(2));
    expect(again.body.code).toBe('folder_grant_revoked');
    await w.dave.get(`/v1/folder-reads/${ids.preview}`, w.h).expect(200);
    const read = FolderReadResult.parse(
      (await w.dave.get(`/v1/folder-reads/${ids.preview}`, w.h).expect(200)).body,
    );
    expect(read.disposition).toBe('revoked');
    expect(read.preview).toBeNull();
    await w.alice.put(path, { access: 'read' }, ifm(2)).expect(200);
    const changed = await w.dave.post(
      `/v1/tasks/${ids.task}/folder-pins`,
      { readId: ids.preview, entryId: ids.file, digest },
      { ...w.h, 'Idempotency-Key': 'after-regrant-1' },
    );
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('folder_grant_changed');
    const { rows } = await db.su.query(`SELECT count(*)::int AS n FROM task_folder_pins`);
    expect(rows[0].n).toBe(0);
  });

  it('stops reads and grants once the installation is revoked', async () => {
    const pools = await db.su.query(
      `SELECT pool_id::text, version FROM worker_installations WHERE id = $1`,
      [a.id],
    );
    const { pool_id, version } = pools.rows[0];
    await w.alice
      .post(`/v1/worker-pools/${pool_id}/installations/${a.id}/revoke`, undefined, ifm(version))
      .expect(200);
    const r = await w.dave.post(reads(w.p.analyticsProject), { kind: 'manifest' }, w.h);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('folder_root_inactive');
    await installationCalls(api, a.token, a.id).lease().expect(401);
    // The pin endpoint has nothing to attach; earlier answers stay withdrawn.
    const pins = (await w.dave.get(`/v1/tasks/${ids.task}/folder-pins`, w.h).expect(200)).body;
    expect(pins.items.map((x: TaskFolderPin) => x.id)).toEqual([]);
  });
});
