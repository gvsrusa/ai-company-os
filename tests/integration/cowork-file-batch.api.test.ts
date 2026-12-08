import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FileBatch,
  FileBatchList,
  FolderRootList,
  FolderWriteGrant,
  FolderWriteSettings,
  type FileBatchProposedOperation,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createPool, folderWorld, grantPath, type FolderWorld } from '../support/folder-grants.js';

/**
 * Cowork 10 (ADR-0226) end to end with the real private worker on a controlled temp root:
 * staging never changes the folder; publication applies only the reviewed, confirmed operations,
 * one receipt per path, never outside the granted root; changes after review, collisions, links
 * and missing confirmations change nothing; a later outside change is caught by reconciliation.
 * Host paths and file bytes stay out of the database and logs.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let tmp: string;
let root: string;
let worker: ChildProcess | undefined;
let workerLog = '';
let apiLog = '';
let installation = '';
const handle = randomUUID();

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 45_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${workerLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Every entry under a directory, links included as links: a byte-exact picture of the tree. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string) => {
    for (const name of (await readdir(d)).sort()) {
      const p = path.join(d, name);
      const s = await lstat(p);
      const rel = path.relative(dir, p);
      if (s.isSymbolicLink()) out[rel] = `link:${await readlink(p)}`;
      else if (s.isDirectory()) {
        out[rel] = 'dir';
        await walk(p);
      } else out[rel] = await readFile(p, 'utf8');
    }
  };
  await walk(dir);
  return out;
}

const at = (...p: string[]) => path.join(root, ...p);
const writeGrant = (cap: 'stage' | 'publish') =>
  `${grantPath(w.p.analyticsProject, handle)}/write/${cap}`;
const batchesOf = () => `${grantPath(w.p.analyticsProject, handle)}/file-batches`;

async function batch(id: string) {
  return FileBatch.parse((await w.dave.get(`/v1/file-batches/${id}`, w.h).expect(200)).body);
}
/** Wait until the installation finished staging, publishing or reconciling. */
async function settled(id: string) {
  return until(`batch ${id}`, async () => {
    const b = await batch(id);
    return ['staging', 'publishing', 'reconciling'].includes(b.status) ? undefined : b;
  });
}
async function stage(title: string, operations: FileBatchProposedOperation[]) {
  const r = await w.dave.post(
    batchesOf(),
    { title, operations },
    {
      ...w.h,
      'Idempotency-Key': `stage-${randomUUID()}`,
    },
  );
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return settled(FileBatch.parse(r.body).id);
}
function publish(
  b: FileBatch,
  ids: string[],
  confirm: Record<string, string> = {},
  version = b.version,
) {
  return w.dave.post(
    `/v1/file-batches/${b.id}/publish`,
    {
      manifestDigest: b.manifestDigest,
      operations: ids,
      confirmations: Object.entries(confirm).map(([operationId, name]) => ({ operationId, name })),
    },
    { ...w.h, 'If-Match': `"${version}"`, 'Idempotency-Key': `publish-${randomUUID()}` },
  );
}
const op = (b: FileBatch, ordinal: number) => b.operations.find((o) => o.ordinal === ordinal)!;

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
    onOutput: (line) => (apiLog += line),
  });
  w = await folderWorld(api, 'batches');
  const pool = await createPool(w, 'workstation');
  tmp = await mkdtemp(path.join(tmpdir(), 'aicos-batches-'));
  root = path.join(tmp, 'root');
  await mkdir(at('docs'), { recursive: true });
  await mkdir(at('notes'));
  await mkdir(path.join(tmp, 'sibling'));
  const files: Record<string, string> = {
    'docs/a.md': 'alpha\n',
    'docs/old.txt': 'old\n',
    'docs/b.md': 'bravo\n',
    'docs/existing.md': 'existing\n',
    'docs/Report.md': 'report\n',
    'docs/c.md': 'charlie\n',
    'docs/d.md': 'delta\n',
    'docs/e.md': 'echo\n',
    'notes/1.md': 'one\n',
    'notes/2.md': 'two\n',
  };
  for (const [p, t] of Object.entries(files)) await writeFile(at(p), t);
  await writeFile(path.join(tmp, 'sibling', 'keep.txt'), 'sibling stays\n');
  await writeFile(path.join(tmp, 'outside.txt'), 'outside the root\n');
  await symlink(path.join(tmp, 'outside.txt'), at('docs', 'link.md'));
  const roots = path.join(tmp, 'roots.json');
  await writeFile(
    roots,
    JSON.stringify([{ handle, label: 'Customer docs', path: root, generation: 1, write: true }]),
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
        PRIVATE_POOL_STATE_DIR: path.join(tmp, 'state'),
        PRIVATE_POOL_FOLDER_ROOTS: roots,
        PRIVATE_POOL_FOLDER_WRITE: 'dedicated',
        AICOS_API_URL: api.server,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  worker.stdout!.on('data', (b) => (workerLog += String(b)));
  worker.stderr!.on('data', (b) => (workerLog += String(b)));
  const item = await until('the folder to register', async () => {
    const list = FolderRootList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(200)).body,
    );
    return list.items.find((i) => i.rootHandle === handle);
  });
  installation = item.installation.id;
  await w.alice
    .put(grantPath(w.p.analyticsProject, handle), { access: 'read' }, { ...w.h, 'If-Match': '"0"' })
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

describe('reviewed file batches with the real private worker (ADR-0226)', () => {
  it('refuses write grants until an owner opts the installation in as dedicated', async () => {
    const before = FolderWriteSettings.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/folder-write`, w.h).expect(200)).body,
    );
    expect(before.writeBack).toBe('available');
    expect(before.installations.find((i) => i.installationId === installation)).toMatchObject({
      dedicated: false,
      version: 0,
    });
    const refused = await w.alice.put(
      writeGrant('stage'),
      { installationId: installation },
      { ...w.h, 'If-Match': '"0"' },
    );
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('folder_write_not_dedicated');

    await w.alice
      .put(
        `/v1/companies/${w.p.company}/folder-write/installations/${installation}`,
        { dedicated: true },
        { ...w.h, 'If-Match': '"0"' },
      )
      .expect(200);
    for (const cap of ['stage', 'publish'] as const) {
      const g = await w.alice.put(
        writeGrant(cap),
        { installationId: installation },
        { ...w.h, 'If-Match': '"0"' },
      );
      expect(g.status, JSON.stringify(g.body)).toBe(200);
      expect(FolderWriteGrant.parse(g.body)).toMatchObject({ capability: cap, state: 'active' });
    }
  });

  it('stages and publishes a clean batch exactly, inside the root only', async () => {
    const before = await snapshot(root);
    const b = await stage('Tidy delta', [
      { kind: 'move', sources: ['docs/d.md'], destination: 'docs/sub/d.md' },
    ]);
    expect(b.status, JSON.stringify(b)).toBe('staged');
    expect(await snapshot(root)).toEqual(before);
    expect(op(b, 1)).toMatchObject({ check: 'ready', destinationBefore: 'absent' });
    const r = await publish(b, [op(b, 1).id]);
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const done = await settled(b.id);
    expect(done.status).toBe('published');
    expect(done.attempts.find((a) => a.kind === 'publish')!.receipts).toEqual([
      expect.objectContaining({ operationId: op(b, 1).id, status: 'applied' }),
    ]);
    expect(await readFile(at('docs', 'sub', 'd.md'), 'utf8')).toBe('delta\n');
    await expect(lstat(at('docs', 'd.md'))).rejects.toThrow();
    expect(await readFile(path.join(tmp, 'sibling', 'keep.txt'), 'utf8')).toBe('sibling stays\n');
  });

  let partial: FileBatch;

  it('stages without touching the folder and names every hazard', async () => {
    // A path that climbs out of the root never becomes an operation.
    const climb = await w.dave.post(
      batchesOf(),
      { title: 'Escape', operations: [{ kind: 'delete', sources: ['../outside.txt'] }] },
      { ...w.h, 'Idempotency-Key': 'climb-0000001' },
    );
    expect(climb.status).toBe(400);

    const before = await snapshot(root);
    const b = await stage('Reorganize docs', [
      { kind: 'move', sources: ['docs/a.md'], destination: 'archive/a.md' },
      { kind: 'delete', sources: ['docs/old.txt'] },
      { kind: 'merge', sources: ['notes/1.md', 'notes/2.md'], destination: 'notes/all.md' },
      { kind: 'move', sources: ['docs/b.md'], destination: 'docs/existing.md' },
      { kind: 'move', sources: ['docs/c.md'], destination: 'docs/report.md' },
      { kind: 'move', sources: ['docs/link.md'], destination: 'docs/l2.md' },
      { kind: 'move', sources: ['docs/nope.md'], destination: 'docs/n2.md' },
      { kind: 'move', sources: ['docs/e.md'], destination: 'docs/e2.md' },
    ]);
    expect(b.status, JSON.stringify(b)).toBe('staged');
    expect(await snapshot(root)).toEqual(before);
    expect(b.operations.map((o) => o.check)).toEqual([
      'ready',
      'delete',
      'ready',
      'overwrite',
      'collision',
      'refused',
      'source_missing',
      'ready',
    ]);
    expect(op(b, 2).confirmName).toBe('old.txt');
    expect(op(b, 4).confirmName).toBe('existing.md');
    expect(op(b, 3).output!.sizeBytes).toBe('one\ntwo\n'.length);
    expect(b.manifestDigest).toMatch(/^sha256:/);
    partial = b;
  });

  it('refuses blocked, unconfirmed, stale and mis-reviewed publications, changing nothing', async () => {
    const b = partial;
    const before = await snapshot(root);
    const blocked = await publish(b, [op(b, 5).id]);
    expect(blocked.body.code).toBe('file_batch_operation_blocked');
    const missing = await publish(b, [op(b, 4).id]);
    expect(missing.body.code).toBe('file_batch_confirmation_required');
    const wrongCase = await publish(b, [op(b, 4).id], { [op(b, 4).id]: 'Existing.md' });
    expect(wrongCase.body.code).toBe('file_batch_confirmation_required');
    const stale = await publish(b, [op(b, 1).id], {}, b.version - 1);
    expect(stale.status).toBe(412);
    const other = await w.dave.post(
      `/v1/file-batches/${b.id}/publish`,
      { manifestDigest: 'sha256:' + '0'.repeat(64), operations: [op(b, 1).id] },
      { ...w.h, 'If-Match': `"${b.version}"`, 'Idempotency-Key': 'wrong-manifest-01' },
    );
    expect(other.body.code).toBe('file_batch_manifest_changed');
    expect(await snapshot(root)).toEqual(before);
    expect((await batch(b.id)).status).toBe('staged');
  });

  it('applies only what is unchanged since review and receipts every path', async () => {
    const b = partial;
    // After review: the same name with new bytes, and a destination that appeared.
    await writeFile(at('docs', 'a.md'), 'alpha, edited\n');
    await writeFile(at('notes', 'all.md'), 'written by hand\n');
    const r = await publish(b, [op(b, 1).id, op(b, 2).id, op(b, 3).id, op(b, 4).id, op(b, 8).id], {
      [op(b, 2).id]: 'old.txt',
      [op(b, 4).id]: 'existing.md',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const done = await settled(b.id);
    expect(done.status).toBe('partial');
    const receipts = Object.fromEntries(
      done.attempts.find((a) => a.kind === 'publish')!.receipts.map((x) => [x.operationId, x]),
    );
    expect(receipts[op(b, 1).id]!.status).toBe('changed_source');
    expect(receipts[op(b, 2).id]!.status).toBe('applied');
    expect(receipts[op(b, 3).id]!.status).toBe('changed_destination');
    expect(receipts[op(b, 4).id]!.status).toBe('applied');
    expect(receipts[op(b, 8).id]!.status).toBe('applied');
    expect(receipts[op(b, 4).id]!.confirmation).toBe('existing.md');
    // On disk: exactly the applied operations.
    expect(await readFile(at('docs', 'a.md'), 'utf8')).toBe('alpha, edited\n');
    await expect(lstat(at('archive'))).rejects.toThrow();
    await expect(lstat(at('docs', 'old.txt'))).rejects.toThrow();
    expect(await readFile(at('notes', 'all.md'), 'utf8')).toBe('written by hand\n');
    expect(await readFile(at('docs', 'existing.md'), 'utf8')).toBe('bravo\n');
    await expect(lstat(at('docs', 'b.md'))).rejects.toThrow();
    expect(await readFile(at('docs', 'e2.md'), 'utf8')).toBe('echo\n');
    expect(await readFile(at('docs', 'c.md'), 'utf8')).toBe('charlie\n');
    expect(await readFile(path.join(tmp, 'outside.txt'), 'utf8')).toBe('outside the root\n');
    expect(await readFile(path.join(tmp, 'sibling', 'keep.txt'), 'utf8')).toBe('sibling stays\n');
    partial = done;
  });

  it('reconciles a later outside change as needing inspection', async () => {
    const b = partial;
    await writeFile(at('docs', 'existing.md'), 'changed outside after publication\n');
    const r = await w.dave.post(
      `/v1/file-batches/${b.id}/reconcile`,
      {},
      {
        ...w.h,
        'If-Match': `"${b.version}"`,
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const done = await settled(b.id);
    expect(done.status).toBe('reconciliation_required');
    expect(op(done, 4).latestReceipt).toBe('needs_inspection');
    expect(op(done, 8).latestReceipt).toBe('applied');
    // Reconciliation never writes.
    expect(await readFile(at('docs', 'existing.md'), 'utf8')).toBe(
      'changed outside after publication\n',
    );
    const list = FileBatchList.parse(
      (await w.dave.get(`/v1/companies/${w.p.company}/file-batches`, w.h).expect(200)).body,
    );
    expect(list.items.map((i) => i.id)).toContain(b.id);
  });

  it('refuses publication once the publish grant is revoked after staging', async () => {
    const b = await stage('Late change', [
      { kind: 'move', sources: ['docs/c.md'], destination: 'docs/c2.md' },
    ]);
    expect(b.status).toBe('staged');
    await w.alice.delete(writeGrant('publish'), { ...w.h, 'If-Match': '"1"' }).expect(200);
    const r = await publish(b, [op(b, 1).id]);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('folder_write_grant_required');
    expect(await readFile(at('docs', 'c.md'), 'utf8')).toBe('charlie\n');
    expect((await batch(b.id)).publishPermitted).toBe(false);
  });

  it('keeps host paths and file bytes out of the database and logs', async () => {
    const dump = await db.su.query<{ t: string }>(
      `SELECT concat_ws(' ',
         (SELECT string_agg(x::text, ' ') FROM file_batches x),
         (SELECT string_agg(x::text, ' ') FROM file_batch_operations x),
         (SELECT string_agg(x::text, ' ') FROM file_batch_attempts x),
         (SELECT string_agg(x::text, ' ') FROM file_batch_receipts x),
         (SELECT string_agg(x::text, ' ') FROM audit_events x),
         (SELECT string_agg(x::text, ' ') FROM outbox_events x)) AS t`,
    );
    const text = dump.rows[0]!.t;
    for (const secret of [root, 'bravo', 'charlie', 'written by hand', 'outside the root']) {
      expect(text).not.toContain(secret);
      expect(apiLog).not.toContain(secret);
    }
    expect(workerLog).not.toContain(root);
    expect(workerLog).toContain('file batches served for 1 writable folder root(s)');
  });
});
