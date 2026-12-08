import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FolderReadResult,
  FolderRootList,
  ProjectFolderGrant,
  ProjectFolderGrantList,
  TaskFolderPin,
  TaskFolderPinList,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createPool, folderWorld, grantPath, type FolderWorld } from '../support/folder-grants.js';

/**
 * Cowork 09 (ADR-0219) end to end with the real private worker binary: it enrolls as an
 * installation, registers a temp-dir root by handle, and answers listing, preview and pinned
 * reads through real RLS and real Keycloak tokens. The host path and file bytes never reach the
 * database, the API's logs or activity; a pin outlives a change to the file on disk.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let root: string;
let worker: ChildProcess | undefined;
let workerLog = '';
let apiLog = '';
const handle = randomUUID();
const readme = '# Customer notes\n\nRenewal is due in March.\n';
const sha = (s: string | Buffer) => 'sha256:' + createHash('sha256').update(s).digest('hex');

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${workerLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
const reads = (project: string) => `${grantPath(project, handle)}/reads`;
async function settle(id: string, who = w.dave) {
  return until(`read ${id}`, async () => {
    const r = FolderReadResult.parse(
      (await who.get(`/v1/folder-reads/${id}`, w.h).expect(200)).body,
    );
    return ['pending', 'offline'].includes(r.disposition) ? undefined : r;
  });
}
async function ask(body: object, who = w.dave) {
  const r = await who.post(reads(w.p.analyticsProject), body, w.h);
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return settle(r.body.id, who);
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
    onOutput: (line) => (apiLog += line),
  });
  w = await folderWorld(api, 'folders');
  const pool = await createPool(w, 'laptop');
  const tmp = await mkdtemp(path.join(tmpdir(), 'aicos-folders-'));
  root = path.join(tmp, 'root');
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'docs', 'readme.md'), readme);
  await writeFile(path.join(root, 'docs', 'logo.bin'), Buffer.from([0, 1, 2, 3]));
  await writeFile(path.join(tmp, 'outside.txt'), 'outside the root');
  await symlink(path.join(tmp, 'outside.txt'), path.join(root, 'docs', 'escape.txt'));
  await mkdir(path.join(root, 'empty'));
  const roots = path.join(tmp, 'roots.json');
  await writeFile(
    roots,
    JSON.stringify([{ handle, label: 'Customer docs', path: root, generation: 1 }]),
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
        AICOS_API_URL: api.server,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  worker.stdout!.on('data', (b) => (workerLog += String(b)));
  worker.stderr!.on('data', (b) => (workerLog += String(b)));
  await until('the folder to register', async () => {
    const list = FolderRootList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(200)).body,
    );
    return list.items.find((i) => i.rootHandle === handle);
  });
}, 180_000);

afterAll(async () => {
  if (worker?.exitCode === null) {
    const exited = once(worker, 'exit');
    worker.kill('SIGTERM');
    await exited;
  }
  if (root) await rm(path.dirname(root), { recursive: true, force: true });
  await api?.close();
  await db?.drop();
});

describe('private folder grants with the real private worker (ADR-0219)', () => {
  let task: string;
  let pin: TaskFolderPin;

  it('lists the registered folder by handle for owners, with no host path', async () => {
    const list = FolderRootList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(200)).body,
    );
    const item = list.items.find((i) => i.rootHandle === handle)!;
    expect(item).toMatchObject({ label: 'Customer docs', generation: 1, state: 'active' });
    expect(item.installation.online).toBe(true);
    expect(list.previewDelivery).toBe('available');
    expect(JSON.stringify(list)).not.toContain(root);
  });

  it('grants the folder to one project, visible to its members', async () => {
    const g = await w.alice.put(
      grantPath(w.p.analyticsProject, handle),
      { access: 'read' },
      { ...w.h, 'If-Match': '"0"' },
    );
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    expect(g.headers.etag).toBe('"1"');
    expect(ProjectFolderGrant.parse(g.body)).toMatchObject({ state: 'active', version: 1 });
    const seen = ProjectFolderGrantList.parse(
      (await w.dave.get(`/v1/projects/${w.p.analyticsProject}/folder-grants`, w.h).expect(200))
        .body,
    );
    expect(seen).toMatchObject({ changePermitted: false, pinPermitted: true });
    expect(seen.items.map((i) => i.rootHandle)).toEqual([handle]);
  });

  it('lists, descends and previews one file through the worker', async () => {
    const top = await ask({ kind: 'manifest' });
    expect(top.disposition).toBe('ready');
    expect(top.manifest!.entries.map((e) => [e.name, e.kind])).toEqual([
      ['docs', 'directory'],
      ['empty', 'directory'],
    ]);
    const docsEntry = top.manifest!.entries[0]!;
    const docs = await ask({
      kind: 'manifest',
      manifestId: top.manifest!.id,
      entryId: docsEntry.id,
    });
    // The symlink is not listed; binary and text files are.
    expect(docs.manifest!.entries.map((e) => e.name)).toEqual(['docs/logo.bin', 'docs/readme.md']);
    const empty = await ask({
      kind: 'manifest',
      manifestId: top.manifest!.id,
      entryId: top.manifest!.entries[1]!.id,
    });
    expect(empty.disposition).toBe('empty');
    const file = docs.manifest!.entries.find((e) => e.name === 'docs/readme.md')!;
    const preview = await ask({ kind: 'preview', manifestId: docs.manifest!.id, entryId: file.id });
    expect(preview.disposition).toBe('ready');
    expect(preview.preview).toMatchObject({
      name: 'docs/readme.md',
      sizeBytes: Buffer.byteLength(readme),
      digest: sha(readme),
      truncated: false,
      delivered: true,
      text: readme,
    });
    const binary = docs.manifest!.entries.find((e) => e.name === 'docs/logo.bin')!;
    const refused = await ask({
      kind: 'preview',
      manifestId: docs.manifest!.id,
      entryId: binary.id,
    });
    expect(refused.disposition).toBe('unsupported');
    expect(refused.preview).toBeNull();

    // Pin the reviewed revision, once per key.
    task = (
      await w.alice
        .post(
          `/v1/projects/${w.p.analyticsProject}/tasks`,
          { title: 'Summarize the notes', description: 'Use them.', acceptanceCriteria: ['Done'] },
          w.h,
        )
        .expect(201)
    ).body.id;
    const body = { readId: preview.id, entryId: file.id, digest: sha(readme) };
    const key = { ...w.h, 'Idempotency-Key': 'pin-readme-0001' };
    const created = await w.dave.post(`/v1/tasks/${task}/folder-pins`, body, key);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    pin = TaskFolderPin.parse(created.body);
    expect(pin).toMatchObject({ name: 'docs/readme.md', sourceState: 'current' });
    const replay = await w.dave.post(`/v1/tasks/${task}/folder-pins`, body, key).expect(200);
    expect(replay.body.id).toBe(pin.id);
    const reuse = await w.dave.post(
      `/v1/tasks/${task}/folder-pins`,
      { ...body, entryId: binary.id },
      key,
    );
    expect(reuse.status).toBe(422);
    const twice = await w.dave.post(`/v1/tasks/${task}/folder-pins`, body, {
      ...w.h,
      'Idempotency-Key': 'pin-readme-0002',
    });
    expect(twice.body.code).toBe('folder_pin_exists');
    const listed = TaskFolderPinList.parse(
      (await w.carol.get(`/v1/tasks/${task}/folder-pins`, w.h).expect(200)).body,
    );
    expect(listed.items.map((i) => i.id)).toEqual([pin.id]);
    expect(listed.pinPermitted).toBe(false);
  });

  it('reopens the pinned revision after the file changed, and notices the change', async () => {
    await writeFile(path.join(root, 'docs', 'readme.md'), readme + 'Edited later.\n');
    const pinned = await ask({ kind: 'pinned', pinId: pin.id });
    expect(pinned.disposition).toBe('ready');
    expect(pinned.preview).toMatchObject({ digest: sha(readme), text: readme });
    // A fresh preview from the old listing sees the size change.
    const listings = await db.su.query<{ id: string; entries: { id: string; name: string }[] }>(
      `SELECT id::text, entries FROM folder_manifests WHERE directory = 'docs' ORDER BY created_at DESC LIMIT 1`,
    );
    const m = listings.rows[0]!;
    const entry = m.entries.find((e) => e.name === 'docs/readme.md')!;
    const stale = await ask({ kind: 'preview', manifestId: m.id, entryId: entry.id });
    expect(stale.disposition).toBe('changed');
  });

  it('keeps the host path and file text out of the database and logs', async () => {
    const dump = await db.su.query<{ t: string }>(
      `SELECT concat_ws(' ',
         (SELECT string_agg(f::text, ' ') FROM folder_roots f),
         (SELECT string_agg(m::text, ' ') FROM folder_manifests m),
         (SELECT string_agg(r::text, ' ') FROM folder_reads r),
         (SELECT string_agg(p::text, ' ') FROM task_folder_pins p),
         (SELECT string_agg(a::text, ' ') FROM audit_events a),
         (SELECT string_agg(o::text, ' ') FROM outbox_events o)) AS t`,
    );
    const text = dump.rows[0]!.t;
    expect(text).not.toContain(root);
    expect(text).not.toContain('Renewal is due');
    expect(apiLog).not.toContain(root);
    expect(apiLog).not.toContain('Renewal is due');
    expect(workerLog).not.toContain(root);
    expect(workerLog).toContain(`folder root ${handle} registered`);
  });

  it('withdraws access on revoke; the pin record stays', async () => {
    await w.alice
      .delete(grantPath(w.p.analyticsProject, handle), { ...w.h, 'If-Match': '"1"' })
      .expect(200);
    await w.dave.post(reads(w.p.analyticsProject), { kind: 'manifest' }, w.h).expect(404);
    const pins = TaskFolderPinList.parse(
      (await w.dave.get(`/v1/tasks/${task}/folder-pins`, w.h).expect(200)).body,
    );
    expect(pins.items[0]).toMatchObject({ id: pin.id, sourceState: 'grant_revoked' });
  });
});
