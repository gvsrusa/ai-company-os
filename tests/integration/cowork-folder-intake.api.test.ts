import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FileBatch,
  FolderBatchStaged,
  FolderExplorer,
  FolderIntake,
  FolderIntakePreview,
  FolderIntakeTransfer,
  FolderReadResult,
  FolderRootList,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createPool, folderWorld, grantPath, type FolderWorld } from '../support/folder-grants.js';

/**
 * Cowork 09b (ADR-0219 addendum) end to end with the real private worker serving two roots of one
 * installation: the multi-root explorer, declared and verified intake pinned in the installation's
 * own state (never the root), the asker's download of a pinned file, Save to project folder as a
 * reviewed import batch, and a reviewed cross-root copy that never changes its source.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let tmp: string;
let docs: string;
let refs: string;
let worker: ChildProcess | undefined;
let workerLog = '';
let apiLog = '';
let installation = '';
const docsHandle = randomUUID();
const refsHandle = randomUUID();
const secret = 'intake bytes never stored by the platform\n';

const sha = (b: Buffer | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const key = (k: string) => ({ ...w.h, 'Idempotency-Key': `${k}-${randomUUID()}` });

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 45_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${workerLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** The response body as raw bytes. */
const bytes = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const s = res as unknown as NodeJS.ReadableStream;
    const parts: Buffer[] = [];
    s.on('data', (d: Buffer) => parts.push(d));
    s.on('end', () => cb(null, Buffer.concat(parts)));
  });

const intakeOf = async (id: string) =>
  FolderIntake.parse((await w.dave.get(`/v1/folder-intakes/${id}`, w.h).expect(200)).body);
const upload = (intake: string, item: string, body: Buffer, who = w.dave) =>
  who.put(`/v1/folder-intakes/${intake}/items/${item}/content`, body, {
    ...w.h,
    'Content-Type': 'application/octet-stream',
  });
const pinned = (id: string) =>
  until(`intake ${id}`, async () => {
    const n = await intakeOf(id);
    return n.items.every((i) => i.state !== 'pending') ? n : undefined;
  });
const batch = async (id: string) =>
  FileBatch.parse((await w.dave.get(`/v1/file-batches/${id}`, w.h).expect(200)).body);
const settled = (id: string) =>
  until(`batch ${id}`, async () => {
    const b = await batch(id);
    return ['staging', 'publishing', 'reconciling'].includes(b.status) ? undefined : b;
  });
const publish = (b: FileBatch) =>
  w.dave.post(
    `/v1/file-batches/${b.id}/publish`,
    {
      manifestDigest: b.manifestDigest,
      operations: b.operations.map((o) => o.id),
      confirmations: [],
    },
    { ...w.h, 'If-Match': `"${b.version}"`, 'Idempotency-Key': `publish-${randomUUID()}` },
  );
const explorer = async (q?: string) =>
  FolderExplorer.parse(
    (
      await w.dave
        .get(
          `/v1/projects/${w.p.analyticsProject}/folder-explorer${q ? `?q=${encodeURIComponent(q)}` : ''}`,
          w.h,
        )
        .expect(200)
    ).body,
  );

function declare(intent: 'attachment' | 'project_save', name: string, body: Buffer) {
  return {
    rootHandle: docsHandle,
    intent,
    destination: intent === 'project_save' ? 'inbox' : null,
    items: [{ name, observedType: 'text/plain', sizeBytes: body.length, digest: sha(body) }],
  };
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
    onOutput: (line) => (apiLog += line),
  });
  w = await folderWorld(api, 'intake');
  const pool = await createPool(w, 'workstation');
  tmp = await mkdtemp(path.join(tmpdir(), 'aicos-intake-'));
  docs = path.join(tmp, 'docs');
  refs = path.join(tmp, 'refs');
  await mkdir(path.join(docs, 'notes'), { recursive: true });
  await mkdir(refs);
  await writeFile(path.join(docs, 'notes', 'alpha.md'), 'alpha\n');
  await writeFile(path.join(docs, 'readme.md'), 'readme\n');
  await writeFile(path.join(refs, 'glossary.md'), 'glossary from refs\n');
  const roots = path.join(tmp, 'roots.json');
  await writeFile(
    roots,
    JSON.stringify([
      { handle: docsHandle, label: 'Customer docs', path: docs, generation: 1, write: true },
      { handle: refsHandle, label: 'Reference', path: refs, generation: 1, write: false },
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
  const item = await until('both folders to register', async () => {
    const list = FolderRootList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(200)).body,
    );
    return list.items.filter((i) => [docsHandle, refsHandle].includes(i.rootHandle)).length === 2
      ? list.items.find((i) => i.rootHandle === docsHandle)
      : undefined;
  });
  installation = item.installation.id;
  for (const h of [docsHandle, refsHandle])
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
  for (const cap of ['stage', 'publish'])
    await w.alice
      .put(
        `${grantPath(w.p.analyticsProject, docsHandle)}/write/${cap}`,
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

describe('file intake and multi-root navigation with the real private worker (ADR-0219)', () => {
  it('lists every granted root with what its installation supports', async () => {
    const e = await until('capabilities', async () => {
      const x = await explorer();
      return x.roots.every((r) => r.intakeSupported && r.batchOpsSupported) ? x : undefined;
    });
    expect(e.roots.map((r) => [r.label, r.state, r.stagePermitted])).toEqual([
      ['Customer docs', 'active', true],
      ['Reference', 'active', false],
    ]);
    expect(e.delivery).toBe('available');
    expect(e.matches).toEqual([]);
  });

  it('searches the names of listed folders across roots', async () => {
    for (const h of [docsHandle, refsHandle]) {
      const r = await w.dave.post(
        `${grantPath(w.p.analyticsProject, h)}/reads`,
        { kind: 'manifest' },
        w.h,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      await until('listing', async () => {
        const x = FolderReadResult.parse(
          (await w.dave.get(`/v1/folder-reads/${r.body.id}`, w.h).expect(200)).body,
        );
        return ['pending', 'offline'].includes(x.disposition) ? undefined : x;
      });
    }
    const e = await explorer('GLOSS');
    expect(e.matches).toEqual([
      expect.objectContaining({ rootHandle: refsHandle, path: 'glossary.md', kind: 'file' }),
    ]);
    expect((await explorer('readme')).matches.map((m) => m.label)).toEqual(['Customer docs']);
    expect(e.nextCursor).toBeNull();
  });

  it('previews collisions, sizes and names before anything is sent', async () => {
    const r = await w.dave
      .post(
        `/v1/projects/${w.p.analyticsProject}/folder-intakes/preview`,
        {
          rootHandle: docsHandle,
          intent: 'attachment',
          destination: null,
          items: [
            { name: 'a.txt', observedType: 'text/plain', sizeBytes: 3, digest: sha('abc') },
            { name: 'A.TXT', observedType: 'text/plain', sizeBytes: 3, digest: sha('abc') },
            { name: 'big.bin', observedType: '', sizeBytes: 17 * 1024 * 1024, digest: sha('x') },
            { name: '../up.txt', observedType: '', sizeBytes: 1, digest: sha('y') },
          ],
        },
        w.h,
      )
      .expect(200);
    const p = FolderIntakePreview.parse(r.body);
    expect(p.items.map((i) => i.check)).toEqual([
      'collision',
      'collision',
      'too_large',
      'invalid_name',
    ]);
    expect(p).toMatchObject({ acceptable: false, intakeSupported: true, saveAvailable: true });
  });

  it('pins verified bytes on the installation only, and returns them to the asker', async () => {
    const body = Buffer.from(secret);
    const k = key('attach');
    const decl = declare('attachment', 'brief.txt', body);
    const created = await w.dave.post(
      `/v1/projects/${w.p.analyticsProject}/folder-intakes`,
      decl,
      k,
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const n = FolderIntake.parse(created.body);
    const replay = await w.dave.post(
      `/v1/projects/${w.p.analyticsProject}/folder-intakes`,
      decl,
      k,
    );
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(n.id);
    const item = n.items[0]!;
    expect(item.state).toBe('pending');

    const wrong = await upload(n.id, item.id, Buffer.from(secret.toUpperCase()));
    expect(wrong.status).toBe(422);
    expect(wrong.body.code).toBe('folder_intake_digest_mismatch');
    const sent = await upload(n.id, item.id, body);
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const done = await pinned(n.id);
    expect(done.items[0]).toMatchObject({
      state: 'pinned',
      receivedDigest: sha(body),
      cleanup: 'kept',
    });
    const hex = sha(body).slice('sha256:'.length);
    const pin = path.join(tmp, 'state', 'folder-intake', docsHandle, item.id, hex);
    expect(await readFile(pin, 'utf8')).toBe(secret);
    await expect(lstat(path.join(docs, 'brief.txt'))).rejects.toThrow();
    // Sending again changes nothing.
    expect((await upload(n.id, item.id, body)).status).toBe(200);

    const asked = await w.dave
      .post(`/v1/folder-intakes/${n.id}/items/${item.id}/downloads`, {}, w.h)
      .expect(202);
    const t = FolderIntakeTransfer.parse(asked.body);
    await until('the download', async () => {
      const x = FolderIntakeTransfer.parse(
        (await w.dave.get(`/v1/folder-intake-transfers/${t.id}`, w.h).expect(200)).body,
      );
      return x.contentReady ? x : undefined;
    });
    const got = await bytes(w.dave.get(`/v1/folder-intake-transfers/${t.id}/content`, w.h));
    expect(got.status).toBe(200);
    expect(Buffer.from(got.body as Buffer).toString()).toBe(secret);
  });

  it('saves pinned files to the project folder only through a reviewed import batch', async () => {
    const body = Buffer.from('meeting notes\n');
    const created = await w.dave
      .post(
        `/v1/projects/${w.p.analyticsProject}/folder-intakes`,
        declare('project_save', 'notes.txt', body),
        key('save'),
      )
      .expect(201);
    const n = FolderIntake.parse(created.body);
    await upload(n.id, n.items[0]!.id, body).expect(202);
    await pinned(n.id);
    const moved = await w.dave.post(
      `/v1/folder-intakes/${n.id}/save`,
      { title: 'File notes', destination: 'elsewhere' },
      key('save-batch'),
    );
    expect(moved.status).toBe(409);
    expect(moved.body.code).toBe('folder_intake_destination_changed');
    const s = await w.dave.post(
      `/v1/folder-intakes/${n.id}/save`,
      { title: 'File notes', destination: 'inbox' },
      key('save-batch'),
    );
    expect(s.status, JSON.stringify(s.body)).toBe(202);
    const staged = FolderBatchStaged.parse(s.body);
    const b = await settled(staged.batchId);
    expect(b.status, JSON.stringify(b)).toBe('staged');
    expect(b.operations[0]).toMatchObject({
      kind: 'import',
      check: 'ready',
      destination: 'inbox/notes.txt',
    });
    await expect(lstat(path.join(docs, 'inbox'))).rejects.toThrow();
    expect((await publish(b)).status).toBe(202);
    expect((await settled(b.id)).status).toBe('published');
    expect(await readFile(path.join(docs, 'inbox', 'notes.txt'), 'utf8')).toBe('meeting notes\n');
    const again = await w.dave.post(
      `/v1/folder-intakes/${n.id}/save`,
      { title: 'File notes', destination: 'inbox' },
      key('save-batch'),
    );
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('folder_intake_saved');
  });

  it('copies across roots of one installation without changing the source', async () => {
    const r = await w.dave.post(
      `/v1/projects/${w.p.analyticsProject}/folder-transfers`,
      {
        title: 'Bring glossary',
        kind: 'copy',
        source: { rootHandle: refsHandle, path: 'glossary.md' },
        destination: { rootHandle: docsHandle, path: 'notes/glossary.md' },
      },
      key('copy'),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const b = await settled(FolderBatchStaged.parse(r.body).batchId);
    expect(b.operations[0]).toMatchObject({ kind: 'copy', check: 'ready' });
    expect((await publish(b)).status).toBe(202);
    expect((await settled(b.id)).status).toBe('published');
    expect(await readFile(path.join(docs, 'notes', 'glossary.md'), 'utf8')).toBe(
      'glossary from refs\n',
    );
    expect(await readFile(path.join(refs, 'glossary.md'), 'utf8')).toBe('glossary from refs\n');
  });

  it('keeps host paths and file bytes out of the database and logs', async () => {
    const dump = await db.su.query<{ t: string }>(
      `SELECT concat_ws(' ',
         (SELECT string_agg(x::text, ' ') FROM folder_intakes x),
         (SELECT string_agg(x::text, ' ') FROM folder_intake_items x),
         (SELECT string_agg(x::text, ' ') FROM folder_intake_transfers x),
         (SELECT string_agg(x::text, ' ') FROM file_batch_operations x),
         (SELECT string_agg(x::text, ' ') FROM audit_events x),
         (SELECT string_agg(x::text, ' ') FROM outbox_events x)) AS t`,
    );
    const text = dump.rows[0]!.t;
    for (const s of [docs, refs, secret.trim(), 'meeting notes', 'glossary from refs']) {
      expect(text).not.toContain(s);
      expect(apiLog).not.toContain(s);
    }
    expect(workerLog).not.toContain(docs);
  });
});
