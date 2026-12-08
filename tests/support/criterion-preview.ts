import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { expect } from 'vitest';
import {
  Agent,
  AgentRun,
  CriterionEvidence,
  InvitationCreated,
  MemberList,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from './db.js';
import { startRustApi, type RustTestApi } from './native-api.js';
import { createTenant, type ApiClient } from './api.js';
import { seedPortfolio, type Portfolio } from './catalog.js';

/**
 * Cowork 22a fixture: a tenant with an owner (alice, creates work), a member reviewer (dave), an
 * auditor (carol) and an outsider owning another tenant (bob). Real PostgreSQL under app_runtime
 * and real Keycloak tokens; tasks, runs and acceptances go through the public API. What only a
 * worker writes (a run's committed file writes and their artifacts, the evidence it records) is
 * arranged directly, as the acceptance-receipt tests do.
 */
export interface PreviewWorld {
  db: TestDatabase;
  api: RustTestApi;
  alice: ApiClient;
  dave: ApiClient;
  carol: ApiClient;
  bob: ApiClient;
  tenant: string;
  other: string;
  p: Portfolio;
  h: Record<string, string>;
  ids: Record<string, string>;
  agent: Agent;
}

export const sha = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Buffer) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (kind: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(kind, 'ascii'), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
/** A real 8-bit RGB PNG; `declared` overrides the IHDR size (with a valid CRC) for bound tests. */
export function png(w: number, h: number, declared?: [number, number]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(declared?.[0] ?? w, 0);
  ihdr.writeUInt32BE(declared?.[1] ?? h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x40);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export async function previewWorld(name: string): Promise<PreviewWorld> {
  const db = await createTestDatabase();
  const api = await startRustApi(db, { taskQueue: `test-${name}-${randomUUID()}` });
  const alice = await api.as('alice@alpha.test');
  const carol = await api.as('carol@alpha.test');
  const dave = await api.as('dave@alpha.test');
  const bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, `${name}-tenant`);
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  const p = await seedPortfolio(alice, tenant);
  const h = { 'X-Tenant-Id': tenant };
  const ids: Record<string, string> = {
    alice: (await alice.get('/v1/me').expect(200)).body.id,
    dave: (await dave.get('/v1/me').expect(200)).body.id,
  };
  const agent = Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'builder',
            name: 'Builder',
            roleTitle: 'Engineer',
            instructions: 'Build it.',
            allowedTools: ['task_details'],
            modelRoute: 'ollama:qwen3:4b',
          },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .post(
      `/v1/applications/${p.analyticsApp}/repositories`,
      { url: 'https://github.com/acme/insights' },
      h,
    )
    .expect(201);
  const other = await createTenant(bob, `${name}-other`);
  return { db, api, alice, dave, carol, bob, tenant, other, p, h, ids, agent };
}

export const CRITERIA = ['Totals match', 'Totals match', 'Report renders'];

/** A task with `criteria` in review after one succeeded run (made by alice, reviewed by dave). */
export async function reviewed(w: PreviewWorld, title: string, criteria = CRITERIA) {
  const ifm = (v: number) => ({ ...w.h, 'If-Match': `"${v}"` });
  const t = Task.parse(
    (
      await w.alice
        .post(
          `/v1/projects/${w.p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: criteria },
          w.h,
        )
        .expect(201)
    ).body,
  );
  await w.alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const run = AgentRun.parse(
    (
      await w.alice
        .post(
          `/v1/tasks/${t.id}/runs`,
          { agentId: w.agent.id },
          { ...w.h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  );
  await w.db.su.query(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [run.id],
  );
  await w.db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  const d = TaskDetail.parse((await w.alice.get(`/v1/tasks/${t.id}`, w.h).expect(200)).body);
  return { task: t, run, version: d.task.version };
}

/** A stored artifact, as a worker stores one (owned by `run` when given). */
export async function artifact(
  w: PreviewWorld,
  bytes: Buffer,
  opts: { run?: string; type?: string; kind?: string } = {},
) {
  const r = await w.db.su.query<{ id: string }>(
    `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [
      w.tenant,
      w.p.company,
      opts.kind ?? 'file_content',
      opts.type ?? 'text/plain; charset=utf-8',
      sha(bytes),
      bytes.length,
      bytes,
      opts.run ?? null,
    ],
  );
  return r.rows[0]!.id;
}

/** A committed write of `path` at `seq`, holding `bytes` in a run artifact (as the worker records). */
export async function write(w: PreviewWorld, run: string, seq: number, path: string, text: string) {
  const bytes = Buffer.from(text);
  const id = await artifact(w, bytes, { run });
  await w.db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     VALUES ($1,$2,$3,$4,'TOOL_SUCCEEDED',$5)`,
    [
      w.tenant,
      w.p.company,
      run,
      seq,
      JSON.stringify({
        tool: 'workspace_write',
        path,
        sha256: sha(bytes),
        bytes: bytes.length,
        artifactId: id,
      }),
    ],
  );
  return { id, digest: sha(bytes) };
}

/** Evidence of a task, run or pull request, naming `uri` and the digest it recorded. */
export async function evidence(
  w: PreviewWorld,
  subjectType: 'task' | 'run' | 'pull_request',
  subjectId: string,
  uri: string | null,
  digest: string | null,
  evidenceType = 'run_artifact',
) {
  const r = await w.db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
     VALUES ($1,$2,$3,$4,$5,'sandbox:report',$6,$7,'{}',$8) RETURNING id`,
    [w.tenant, w.p.company, subjectType, subjectId, evidenceType, uri, digest, w.ids.alice],
  );
  return r.rows[0]!.id;
}

/** The criterion-evidence projection URL for a live or recorded selection. */
export function previewPath(
  task: string,
  q: {
    position: number;
    criterion: string;
    taskVersion?: number;
    transitionId?: string;
    evidenceId?: string;
    sha256?: string;
  },
  png = false,
) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) s.set(k, String(v));
  return `/v1/tasks/${task}/criterion-evidence${png ? '/png' : ''}?${s}`;
}

export async function preview(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  q: Parameters<typeof previewPath>[1],
) {
  const res = await who.get(previewPath(task, q), w.h).expect(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  return CriterionEvidence.parse(res.body);
}

export function accept(
  w: PreviewWorld,
  task: string,
  version: number,
  body: Record<string, unknown>,
  who: ApiClient = w.dave,
) {
  return who.post(
    `/v1/tasks/${task}/transitions`,
    { to: 'accepted', reason: 'Checked against the evidence', ...body },
    { ...w.h, 'If-Match': `"${version}"` },
  );
}

export async function memberVersion(w: PreviewWorld, userId: string) {
  return MemberList.parse(
    (await w.alice.get(`/v1/tenants/${w.tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}
