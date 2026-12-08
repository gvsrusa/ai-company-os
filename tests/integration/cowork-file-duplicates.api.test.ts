import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FileBatch,
  FileDuplicateCleanup,
  FileDuplicateCleanupPreview,
  FileDuplicateScan,
  FileDuplicateScanLease,
  FolderRootList,
  type FileDuplicateGroup,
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
 * Cowork 10b end to end with the real private worker on controlled temp roots: identical bytes
 * under different names are grouped across two roots of one installation, same names with other
 * bytes never are, hard links are recognised, a copy on another installation stays inspectable
 * only, and each guarded removal is rechecked against the copy to keep on the machine. Host paths
 * and bytes never reach the platform.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let tmp: string;
let worker: ChildProcess | undefined;
let workerLog = '';
let far: { id: string; token: string };
const docs = randomUUID();
const copies = randomUUID();
const remote = randomUUID();
const SAME = 'identical bytes\n';
const sha = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');
const at = (...p: string[]) => path.join(tmp, ...p);

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 45_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${workerLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const scans = () => `/v1/projects/${w.p.analyticsProject}/file-duplicate-scans`;
async function scan(id: string) {
  return FileDuplicateScan.parse(
    (await w.dave.get(`/v1/file-duplicate-scans/${id}`, w.h).expect(200)).body,
  );
}
async function scanned(roots: string[]) {
  const r = await until('the scan to be accepted', async () => {
    const res = await w.dave.post(scans(), { rootHandles: roots }, w.h);
    // The worker reports its capabilities shortly after it starts.
    return res.status === 202 ? res : undefined;
  });
  return FileDuplicateScan.parse(r.body);
}
async function settledScan(id: string) {
  return until(`scan ${id}`, async () => {
    const s = await scan(id);
    return s.state === 'scanning' ? undefined : s;
  });
}
async function batch(id: string) {
  return FileBatch.parse((await w.dave.get(`/v1/file-batches/${id}`, w.h).expect(200)).body);
}
async function settledBatch(id: string) {
  return until(`batch ${id}`, async () => {
    const b = await batch(id);
    return ['staging', 'publishing', 'reconciling'].includes(b.status) ? undefined : b;
  });
}
function publish(b: FileBatch) {
  return w.dave.post(
    `/v1/file-batches/${b.id}/publish`,
    {
      manifestDigest: b.manifestDigest,
      operations: b.operations.map((o) => o.id),
      confirmations: b.operations
        .filter((o) => o.confirmName)
        .map((o) => ({ operationId: o.id, name: o.confirmName })),
    },
    { ...w.h, 'If-Match': `"${b.version}"`, 'Idempotency-Key': `publish-${randomUUID()}` },
  );
}
const ref = (rootHandle: string, p: string) => ({ rootHandle, path: p });
const groupOf = (s: FileDuplicateScan, digest: string) =>
  s.groups.find((g) => g.digest === digest) as FileDuplicateGroup;

async function cleanup(
  scanId: string,
  survivor: { rootHandle: string; path: string },
  removals: { rootHandle: string; path: string }[],
) {
  const p = await w.dave.post(
    `/v1/file-duplicate-scans/${scanId}/cleanup-preview`,
    { survivor, removals },
    w.h,
  );
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  const preview = FileDuplicateCleanupPreview.parse(p.body);
  const confirmations = preview.batches.flatMap((b) =>
    b.removals.map((r) => ({ rootHandle: b.rootHandle, path: r.path, name: r.confirmName })),
  );
  const c = await w.dave.post(
    `/v1/file-duplicate-scans/${scanId}/cleanups`,
    { survivor, removals, reviewDigest: preview.reviewDigest, confirmations },
    { ...w.h, 'Idempotency-Key': `cleanup-${randomUUID()}` },
  );
  expect(c.status, JSON.stringify(c.body)).toBe(202);
  return FileDuplicateCleanup.parse(c.body);
}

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
  w = await folderWorld(api, 'duplicates');
  const pool = await createPool(w, 'workstation');
  tmp = await mkdtemp(path.join(tmpdir(), 'aicos-dups-'));
  await mkdir(at('docs', 'sub'), { recursive: true });
  await mkdir(at('copies'));
  await writeFile(at('docs', 'keep.txt'), SAME);
  await writeFile(at('docs', 'sub', 'second.txt'), SAME);
  await writeFile(at('docs', 'third.txt'), SAME);
  await link(at('docs', 'keep.txt'), at('docs', 'alias.txt'));
  await writeFile(at('docs', 'name.txt'), 'AAAA\n');
  await writeFile(at('copies', 'keep.txt'), SAME);
  await writeFile(at('copies', 'name.txt'), 'BBBB\n'); // same name and size, other bytes
  const roots = at('roots.json');
  await writeFile(
    roots,
    JSON.stringify([
      { handle: docs, label: 'Docs', path: at('docs'), generation: 1, write: true },
      { handle: copies, label: 'Copies', path: at('copies'), generation: 1, write: true },
    ]),
  );
  worker = spawn(
    process.env.AICOS_PRIVATE_WORKER_BIN ?? path.resolve('target/debug/aicos-private-worker'),
    [],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: tmp,
        NODE_ENV: 'test',
        LOG_LEVEL: 'debug',
        POOL_CONCURRENCY: '1',
        WORKER_HEALTH_PORT: String(20000 + Math.floor(Math.random() * 20000)),
        PRIVATE_POOL_TOKEN: pool.token,
        PRIVATE_POOL_STATE_DIR: at('state'),
        PRIVATE_POOL_FOLDER_ROOTS: roots,
        PRIVATE_POOL_FOLDER_WRITE: 'dedicated',
        AICOS_API_URL: api.server,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  worker.stdout!.on('data', (b) => (workerLog += String(b)));
  worker.stderr!.on('data', (b) => (workerLog += String(b)));
  const list = await until('both folders to register', async () => {
    const l = FolderRootList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(200)).body,
    );
    return l.items.filter((i) => i.rootHandle === docs || i.rootHandle === copies).length === 2
      ? l
      : undefined;
  });
  const installation = list.items.find((i) => i.rootHandle === docs)!.installation.id;
  // Another installation, answered by the test, holding one more copy of docs/name.txt.
  far = await enrollInstallation(api, pool.token);
  await installationCalls(api, far.token, far.id).register(remote, 1, 'Laptop').expect(201);
  await request(api.server)
    .put(`/v1/worker-pools/installations/${far.id}/folder-capabilities`)
    .set('Authorization', `Bearer ${far.token}`)
    .send({ capabilities: ['intake-v1', 'dedup-guard-v1'] })
    .expect(200);
  for (const h of [docs, copies, remote])
    await w.alice
      .put(grantPath(w.p.analyticsProject, h), { access: 'read' }, { ...w.h, 'If-Match': '"0"' })
      .expect(200);
  await w.alice
    .put(
      `/v1/companies/${w.p.company}/folder-write/installations/${installation}`,
      { dedicated: true },
      { ...w.h, 'If-Match': '"0"' },
    )
    .expect(200);
  for (const h of [docs, copies])
    for (const cap of ['stage', 'publish'])
      await w.alice
        .put(
          `${grantPath(w.p.analyticsProject, h)}/write/${cap}`,
          { installationId: installation },
          { ...w.h, 'If-Match': '"0"' },
        )
        .expect(200);
}, 180_000);

afterAll(async () => {
  if (worker?.exitCode === null) {
    const exited = once(worker, 'exit');
    worker.kill('SIGTERM');
    await exited;
  }
  if (tmp) await rm(tmp, { recursive: true, force: true });
  await api?.close();
  await db?.drop();
});

describe('find identical files and remove copies against a survivor (Cowork 10b)', () => {
  let scanId = '';

  it('groups verified identical bytes across roots and installations, never same names', async () => {
    const s = await scanned([docs, copies, remote]);
    scanId = s.id;
    expect(s.state).toBe('scanning');
    // The other installation hashes its root and answers with its own copy.
    const lease = FileDuplicateScanLease.parse(
      (
        await request(api.server)
          .post(`/v1/worker-pools/installations/${far.id}/file-duplicate-jobs/lease`)
          .set('Authorization', `Bearer ${far.token}`)
          .send({ waitSeconds: 0 })
          .expect(200)
      ).body,
    );
    expect(lease.input.roots).toEqual([{ handle: remote, generation: 1 }]);
    await request(api.server)
      .post(`/v1/worker-pools/installations/${far.id}/file-duplicate-jobs/${lease.scanId}/result`)
      .set('Authorization', `Bearer ${far.token}`)
      .send({
        leaseId: lease.leaseId,
        result: {
          files: [
            {
              rootHandle: remote,
              path: 'far/name.txt',
              sizeBytes: 5,
              digest: sha('AAAA\n'),
              fileId: 'f'.repeat(32),
            },
          ],
          coverage: {
            entries: 1,
            hashedBytes: 5,
            skippedLarge: 0,
            unreadable: 0,
            entryLimit: false,
            byteLimit: false,
            timeLimit: false,
            resultsTruncated: false,
          },
        },
      })
      .expect(204);
    const done = await settledScan(scanId);
    expect(done.state, JSON.stringify(done)).toBe('complete');
    expect(done.unscanned).toEqual([]);
    const same = groupOf(done, sha(SAME));
    expect(same.cleanup).toBe('available');
    expect(same.members.map((m) => `${m.label}:${m.path}`)).toEqual([
      'Copies:keep.txt',
      'Docs:alias.txt',
      'Docs:keep.txt',
      'Docs:sub/second.txt',
      'Docs:third.txt',
    ]);
    const id = (p: string) => same.members.find((m) => m.label === 'Docs' && m.path === p)!.fileId;
    expect(id('alias.txt')).toBe(id('keep.txt')); // a hard link
    expect(id('third.txt')).not.toBe(id('keep.txt'));
    // Same name and size, other bytes: never a group. A copy on another machine: inspect only.
    expect(done.groups.some((g) => g.digest === sha('BBBB\n'))).toBe(false);
    const cross = groupOf(done, sha('AAAA\n'));
    expect(cross.cleanup).toBe('cross_installation');
    expect(cross.members.every((m) => !m.removable)).toBe(true);
    // Nothing about the host reaches the platform.
    const { rows } = await db.su.query(`SELECT result::text AS r FROM file_duplicate_scans`);
    for (const r of rows) expect(r.r).not.toContain(tmp);
  });

  it('refuses aliases, the survivor itself, other installations and unconfirmed removals', async () => {
    const preview = (survivor: object, removals: object[]) =>
      w.dave.post(
        `/v1/file-duplicate-scans/${scanId}/cleanup-preview`,
        { survivor, removals },
        w.h,
      );
    const alias = await preview(ref(docs, 'keep.txt'), [ref(docs, 'alias.txt')]);
    expect(alias.body.code).toBe('file_duplicate_selection_invalid');
    const self = await preview(ref(docs, 'keep.txt'), [ref(docs, 'keep.txt')]);
    expect(self.body.code).toBe('file_duplicate_selection_invalid');
    const other = await preview(ref(docs, 'name.txt'), [ref(remote, 'far/name.txt')]);
    expect(other.body.code).toBe('file_duplicate_selection_invalid');
    const differs = await preview(ref(docs, 'keep.txt'), [ref(copies, 'name.txt')]);
    expect(differs.body.code).toBe('file_duplicate_selection_invalid');
    const ok = FileDuplicateCleanupPreview.parse(
      (await preview(ref(docs, 'keep.txt'), [ref(docs, 'third.txt')]).expect(200)).body,
    );
    const confirm = (body: object, key = `c-${randomUUID()}`) =>
      w.dave.post(`/v1/file-duplicate-scans/${scanId}/cleanups`, body, {
        ...w.h,
        'Idempotency-Key': key,
      });
    const base = { survivor: ref(docs, 'keep.txt'), removals: [ref(docs, 'third.txt')] };
    const unconfirmed = await confirm({
      ...base,
      reviewDigest: ok.reviewDigest,
      confirmations: [],
    });
    expect(unconfirmed.body.code).toBe('file_batch_confirmation_required');
    const wrong = await confirm({
      ...base,
      reviewDigest: ok.reviewDigest,
      confirmations: [{ ...ref(docs, 'third.txt'), name: 'Third.txt' }],
    });
    expect(wrong.body.code).toBe('file_batch_confirmation_required');
    const stale = await confirm({
      ...base,
      reviewDigest: 'sha256:' + '0'.repeat(64),
      confirmations: [{ ...ref(docs, 'third.txt'), name: 'third.txt' }],
    });
    expect(stale.body.code).toBe('file_duplicate_review_changed');
    const { rows } = await db.su.query(`SELECT count(*)::int AS n FROM file_batches`);
    expect(rows[0].n).toBe(0);
  });

  it('stages one guarded batch per root and removes only what the survivor still guards', async () => {
    const result = await cleanup(scanId, ref(docs, 'keep.txt'), [
      ref(docs, 'sub/second.txt'),
      ref(copies, 'keep.txt'),
    ]);
    expect(result.batches.map((b) => b.label).sort()).toEqual(['Copies', 'Docs']);
    const byLabel = (l: string) => result.batches.find((b) => b.label === l)!.batchId;
    const copiesBatch = await settledBatch(byLabel('Copies'));
    const docsBatch = await settledBatch(byLabel('Docs'));
    for (const b of [copiesBatch, docsBatch]) {
      expect(b.status, JSON.stringify(b)).toBe('staged');
      expect(b.operations.map((o) => o.check)).toEqual(['delete']);
    }
    // The guard is bound to the staged manifest.
    const { rows } = await db.su.query(
      `SELECT batch_id::text AS b, manifest_digest AS m FROM file_batch_survivor_guards`,
    );
    for (const b of [copiesBatch, docsBatch])
      expect(rows.find((r) => r.b === b.id)?.m).toBe(b.manifestDigest);

    // A removal in another root: the survivor holds, the copy goes.
    expect((await publish(copiesBatch)).status).toBe(202);
    const published = await settledBatch(copiesBatch.id);
    expect(published.status, workerLog).toBe('published');
    await expect(stat(at('copies', 'keep.txt'))).rejects.toThrow();

    // The survivor changes after review: the next removal is refused and nothing goes.
    await writeFile(at('docs', 'keep.txt'), 'IDENTICAL BYTES\n');
    expect((await publish(docsBatch)).status).toBe(202);
    const refused = await settledBatch(docsBatch.id);
    const receipt = refused.attempts.find((a) => a.kind === 'publish')!.receipts[0]!;
    expect(receipt.status).toBe('refused');
    expect(await readFile(at('docs', 'sub', 'second.txt'), 'utf8')).toBe(SAME);
    await writeFile(at('docs', 'keep.txt'), SAME);

    // Per-path outcomes are reported with the scan.
    const after = await scan(scanId);
    const outcomes = after.cleanups.flatMap((c) =>
      c.removals.map((r) => `${c.label}:${r.outcome}`),
    );
    expect(outcomes.sort()).toEqual(['Copies:confirmed', 'Docs:refused']);
  });

  it('never removes a target replaced after review, nor reuses a key for another cleanup', async () => {
    const s = await settledScan((await scanned([docs])).id);
    const survivor = ref(docs, 'keep.txt');
    const removals = [ref(docs, 'third.txt')];
    const p = FileDuplicateCleanupPreview.parse(
      (
        await w.dave
          .post(`/v1/file-duplicate-scans/${s.id}/cleanup-preview`, { survivor, removals }, w.h)
          .expect(200)
      ).body,
    );
    const key = `race-${randomUUID()}`;
    const body = {
      survivor,
      removals,
      reviewDigest: p.reviewDigest,
      confirmations: [{ ...removals[0]!, name: 'third.txt' }],
    };
    // The file is replaced by other bytes of the same size while the confirmation is in flight.
    const [res] = await Promise.all([
      w.dave.post(`/v1/file-duplicate-scans/${s.id}/cleanups`, body, {
        ...w.h,
        'Idempotency-Key': key,
      }),
      writeFile(at('docs', 'third.txt'), 'IDENTICAL BYTES\n'),
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const staged = await settledBatch(FileDuplicateCleanup.parse(res.body).batches[0]!.batchId);
    // The machine rechecked the bytes: not a copy any more, so nothing can be published.
    expect(staged.operations[0]!.check).toBe('refused');
    const blocked = await publish(staged);
    expect(blocked.body.code).toBe('file_batch_operation_blocked');
    expect(await readFile(at('docs', 'third.txt'), 'utf8')).toBe('IDENTICAL BYTES\n');
    // The same key replays; another cleanup under it is refused.
    const replay = await w.dave.post(`/v1/file-duplicate-scans/${s.id}/cleanups`, body, {
      ...w.h,
      'Idempotency-Key': key,
    });
    expect(replay.status).toBe(200);
    const reused = await w.dave.post(
      `/v1/file-duplicate-scans/${s.id}/cleanups`,
      { ...body, reviewDigest: 'sha256:' + '1'.repeat(64) },
      { ...w.h, 'Idempotency-Key': key },
    );
    expect(reused.status).toBe(422);
  });
});
