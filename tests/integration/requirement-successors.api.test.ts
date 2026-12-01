import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  Requirement,
  RequirementList,
  RequirementSupersedeResult,
  RequirementTrace,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0111: replacing or dropping a requirement with a reason, and criterion coverage on the
 * requirement trace. Real Keycloak users and PostgreSQL with RLS; acceptances go through the
 * public API (what only a run produces, its outcome and evidence, is arranged directly).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeDave: ApiClient;
let alice: ApiClient; // owner
let dave: ApiClient; // member: reviews and supersedes
let carol: ApiClient; // auditor: reads only
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let bobReq: Requirement;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const digest = (c: string) => `sha256:${c.repeat(64)}`;

const requirement = async (statement: string, project = p.commerceProject) =>
  Requirement.parse(
    (await alice.post(`/v1/projects/${project}/requirements`, { statement }, h).expect(201)).body,
  );
const agree = async (r: Requirement) =>
  Requirement.parse(
    (
      await alice
        .patch(`/v1/requirements/${r.id}`, { status: 'agreed' }, ifm(r.version))
        .expect(200)
    ).body,
  );
const trace = async (id: string, c: ApiClient = carol) =>
  RequirementTrace.parse(
    await compareApiRead(c.at(native.publicUrl), c, `/v1/requirements/${id}/trace`, h),
  );
const supersede = (id: string, version: number, body: Record<string, unknown>, c = nativeDave) =>
  c.post(`/v1/requirements/${id}/supersede`, body, ifm(version));
const replace = (id: string, version: number, statement = 'The replacement statement') =>
  supersede(id, version, { kind: 'replace', reason: 'Scope narrowed', statement });
const successorsOf = async (id: string) =>
  (
    await db.su.query<{ id: string }>('SELECT id FROM requirements WHERE replaces_id = $1', [id])
  ).rows.map((r) => r.id);
const count = async (project = p.commerceProject) =>
  Number(
    (
      await db.su.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM requirements WHERE project_id = $1',
        [project],
      )
    ).rows[0]!.n,
  );
const link = (req: string, task: string) =>
  alice
    .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId: task }, h)
    .expect(201);

/**
 * A task with the given criteria in review. Evidence is recorded on the task itself (what only
 * a run or CI produces is arranged directly); the acceptance goes through the public API.
 */
async function reviewed(title: string, acceptanceCriteria: string[]) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.commerceProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  await db.su.query(`UPDATE tasks SET state = 'running' WHERE id = $1`, [t.id]);
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  const version = TaskDetail.parse((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body).task
    .version;
  return { task: t, version };
}
async function evidence(taskId: string, c: string) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, content_sha256, summary, verifier_id)
     VALUES ($1,$2,'task',$3,'ci_check','github',$4,'{"conclusion":"success"}',$5) RETURNING id`,
    [tenant, p.company, taskId, digest(c), ids.alice],
  );
  return r.rows[0]!.id;
}
const accept = (taskId: string, version: number, body: Record<string, unknown>) =>
  dave.post(
    `/v1/tasks/${taskId}/transitions`,
    { to: 'accepted', reason: 'Looks right', ...body },
    ifm(version),
  );
const a = (
  position: number,
  criterion: string,
  assessment: 'supported' | 'unassessed',
  evidenceIds: string[] = [],
) => ({ position, criterion, assessment, evidenceIds });

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `test-req-successors-${randomUUID()}` });
  native = await startNative(db.runtimeUrl);
  nativeDave = client(native.publicUrl, 'dave@alpha.test');
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'req-successors');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  bobTenant = await createTenant(bob, 'req-successors-other');
  bh = { 'X-Tenant-Id': bobTenant };
  const company = (
    await bob
      .post(`/v1/tenants/${bobTenant}/companies`, { slug: 'other', name: 'Other' }, bh)
      .expect(201)
  ).body.id as string;
  const project = (
    await bob
      .post(`/v1/companies/${company}/projects`, { slug: 'theirs', name: 'Theirs' }, bh)
      .expect(201)
  ).body.id as string;
  bobReq = Requirement.parse(
    (
      await bob
        .post(`/v1/projects/${project}/requirements`, { statement: 'Theirs' }, bh)
        .expect(201)
    ).body,
  );
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('superseding with a reason: negative cases first (ADR-0111)', () => {
  it('refuses the wrong role (403), another tenant (404), a missing If-Match (428), and a body that names a project (400)', async () => {
    const r = await requirement('Negative cases');
    await supersede(r.id, r.version, { kind: 'drop', reason: 'x' }, carol).expect(403);
    // Bob is not a member of this tenant; and his own requirement is not reachable from here.
    await bob
      .post(`/v1/requirements/${r.id}/supersede`, { kind: 'drop', reason: 'x' }, ifm(r.version))
      .expect(404);
    await supersede(bobReq.id, 1, { kind: 'drop', reason: 'x' }).expect(404);
    await dave
      .post(`/v1/requirements/${r.id}/supersede`, { kind: 'drop', reason: 'x' }, h)
      .expect(428);
    // The successor's project is always the predecessor's: none can be supplied.
    const foreign = await supersede(r.id, r.version, {
      kind: 'replace',
      reason: 'x',
      statement: 'Elsewhere',
      projectId: p.analyticsProject,
    }).expect(400);
    expect(foreign.body.code).toBe('validation_failed');
    await supersede(r.id, r.version, { kind: 'drop', reason: '  ' }).expect(400);
    await supersede(r.id, r.version, { kind: 'replace', reason: 'x' }).expect(400);
    await supersede(r.id, r.version, { kind: 'retire', reason: 'x' }).expect(400);
    const after = await trace(r.id);
    expect(after.requirement).toMatchObject({ status: 'draft', version: r.version });
    expect(await successorsOf(r.id)).toEqual([]);
  });

  it('no longer supersedes through a bare status change', async () => {
    const r = await agree(await requirement('Bare status'));
    const res = await dave
      .patch(`/v1/requirements/${r.id}`, { status: 'superseded' }, ifm(r.version))
      .expect(409);
    expect(res.body.detail).toContain('Replace or drop');
    expect((await trace(r.id)).requirement.status).toBe('agreed');
  });

  it('a stale version refuses the replacement and creates nothing', async () => {
    const r = await agree(await requirement('Stale replacement'));
    const before = await count();
    await replace(r.id, r.version - 1).expect(412);
    expect(await count()).toBe(before);
    expect(await successorsOf(r.id)).toEqual([]);
    expect((await trace(r.id)).requirement).toMatchObject({ status: 'agreed', supersession: null });
  });

  it('two replacements racing on one version: one successor, the other refused, no orphan', async () => {
    const r = await agree(await requirement('Raced replacement'));
    const before = await count();
    const results = await Promise.all([
      replace(r.id, r.version, 'First replacement'),
      supersede(
        r.id,
        r.version,
        { kind: 'replace', reason: 'Scope narrowed', statement: 'Second replacement' },
        dave,
      ),
    ]);
    const statuses = results.map((x) => x.status).sort();
    expect(statuses[0]).toBe(200);
    expect([409, 412]).toContain(statuses[1]);
    expect(await successorsOf(r.id)).toHaveLength(1);
    expect(await count()).toBe(before + 1);
    // Across the database: every successor's predecessor is superseded as replaced, and every
    // replaced requirement has exactly one successor.
    const orphans = await db.su.query(
      `SELECT s.id FROM requirements s JOIN requirements p ON p.id = s.replaces_id
        WHERE p.status <> 'superseded' OR p.supersession IS DISTINCT FROM 'replaced'
       UNION ALL
       SELECT p.id FROM requirements p
        WHERE p.supersession = 'replaced'
          AND (SELECT count(*) FROM requirements s WHERE s.replaces_id = p.id) <> 1`,
    );
    expect(orphans.rows).toEqual([]);
  });

  it('the database refuses a successor from another project or tenant, and a half-recorded one', async () => {
    const r = await requirement('Database rules');
    const other = await requirement('Analytics side', p.analyticsProject);
    const insert = (project: string, company: string, replaces: string) =>
      db.su.query(
        `INSERT INTO requirements (tenant_id, company_id, project_id, statement, created_by, replaces_id)
         VALUES ($1,$2,$3,'x',$4,$5)`,
        [tenant, company, project, ids.alice, replaces],
      );
    await expect(insert(p.analyticsProject, p.company, r.id)).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert(p.commerceProject, p.company, bobReq.id)).rejects.toMatchObject({
      code: '23514',
    });
    // A successor whose predecessor is not superseded fails at commit.
    await expect(insert(p.commerceProject, p.company, r.id)).rejects.toMatchObject({
      code: '23514',
    });
    // A dropped requirement cannot get a successor; a replaced one needs one.
    await expect(
      db.su.query(
        `UPDATE requirements SET status = 'superseded', supersession = 'replaced', supersession_reason = 'x' WHERE id = $1`,
        [other.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.su.query(`UPDATE requirements SET supersession = 'dropped' WHERE id = $1`, [other.id]),
    ).rejects.toMatchObject({ code: '23514' });
    expect((await trace(other.id)).requirement.status).toBe('draft');
  });
});

describe('replacing and dropping (ADR-0111)', () => {
  it('replaces with a new draft of the same project, linked both ways, leaving links and receipts on the predecessor', async () => {
    const r = await agree(await requirement('Totals include tax'));
    const { task, version } = await reviewed('Tax totals', ['Tax is added']);
    const ev = await evidence(task.id, 'a');
    await accept(task.id, version, {
      evidenceIds: [ev],
      criterionAssessments: [a(0, 'Tax is added', 'supported', [ev])],
    }).expect(200);
    await link(r.id, task.id);
    const receipt = (await trace(r.id)).tasks[0]!.acceptance;
    expect(receipt).not.toBeNull();

    const input = {
      kind: 'replace',
      reason: 'Tax rules changed for EU',
      statement: 'Totals include VAT by country',
      rationale: 'EU rules',
    };
    const key = randomUUID();
    const res = RequirementSupersedeResult.parse(
      (await supersede(r.id, r.version, input).set('Idempotency-Key', key).expect(200)).body,
    );
    const replay = await supersede(r.id, r.version, input, dave)
      .set('Idempotency-Key', key)
      .expect(200);
    expect(replay.body).toEqual(res);
    const next = res.successor!;
    expect(res.requirement).toMatchObject({
      id: r.id,
      status: 'superseded',
      supersession: 'replaced',
      supersessionReason: 'Tax rules changed for EU',
      version: r.version + 1,
    });
    expect(next).toMatchObject({
      projectId: r.projectId,
      status: 'draft',
      statement: 'Totals include VAT by country',
      rationale: 'EU rules',
      replacesId: r.id,
      supersession: null,
    });
    expect(next.key).not.toBe(r.key);
    expect(next.key).toMatch(/^REQ-\d+$/);

    const old = await trace(r.id);
    expect(old.successor).toEqual({
      id: next.id,
      key: next.key,
      statement: next.statement,
      status: 'draft',
    });
    expect(old.predecessor).toBeNull();
    // The old trace and receipt are untouched; nothing moved to the successor.
    expect(old.tasks.map((t) => t.id)).toEqual([task.id]);
    expect(old.tasks[0]!.acceptance).toEqual(receipt);
    const fresh = await trace(next.id);
    expect(fresh.predecessor).toMatchObject({ id: r.id, key: r.key, status: 'superseded' });
    expect(fresh.successor).toBeNull();
    expect(fresh).toMatchObject({ status: 'unverified', tasks: [], evidence: [] });
    const links = await db.su.query<{ requirement_id: string }>(
      `SELECT requirement_id FROM requirement_links WHERE subject_id = $1`,
      [task.id],
    );
    expect(links.rows).toEqual([{ requirement_id: r.id }]);
    const receipts = await db.su.query(
      'SELECT count(*)::int AS n FROM task_acceptance_receipts WHERE task_id = $1',
      [task.id],
    );
    expect(receipts.rows).toEqual([{ n: 1 }]);

    const list = RequirementList.parse(
      (await carol.get(`/v1/projects/${p.commerceProject}/requirements`, h).expect(200)).body,
    );
    expect(list.items.find((x) => x.id === r.id)?.replacedBy).toMatchObject({ id: next.id });
    expect(list.items.find((x) => x.id === next.id)?.replacedBy).toBeNull();
    // The successor needs its own agreement; the predecessor is closed.
    await agree(next);
    await replace(r.id, res.requirement.version).expect(409);
    await link(next.id, task.id);
    const audit = await db.su.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE resource_id IN ($1, $2) AND action IN ('requirement.superseded','requirement.created') ORDER BY action`,
      [r.id, next.id],
    );
    expect(audit.rows.map((x) => x.action)).toEqual(
      expect.arrayContaining(['requirement.created', 'requirement.superseded']),
    );
  });

  it('drops with a reason and no successor; a dropped requirement cannot be replaced later', async () => {
    const r = await requirement('Legacy CSV export');
    const res = RequirementSupersedeResult.parse(
      (await supersede(r.id, r.version, { kind: 'drop', reason: 'Nobody uses CSV' }).expect(200))
        .body,
    );
    expect(res.successor).toBeNull();
    expect(res.requirement).toMatchObject({
      status: 'superseded',
      supersession: 'dropped',
      supersessionReason: 'Nobody uses CSV',
    });
    expect(await successorsOf(r.id)).toEqual([]);
    const tr = await trace(r.id);
    expect(tr.successor).toBeNull();
    await replace(r.id, res.requirement.version).expect(409);
    expect(await successorsOf(r.id)).toEqual([]);
  });

  it('a supersession from before reasons were kept stays explicitly unspecified', async () => {
    const r = await requirement('Old supersession');
    await db.su.query(`UPDATE requirements SET status = 'superseded' WHERE id = $1`, [r.id]);
    const tr = await trace(r.id);
    expect(tr.requirement).toMatchObject({
      status: 'superseded',
      supersession: 'unspecified',
      supersessionReason: null,
    });
    expect(tr.successor).toBeNull();
  });
});

describe('criterion coverage on the requirement trace (ADR-0111)', () => {
  it('counts supported and unassessed per acceptance in three presentations, keeping the citation metric', async () => {
    const reqA = await requirement('Coverage A');
    const reqB = await requirement('Coverage B');

    // One supported (by a record that also supports another criterion), one unassessed.
    const mixed = await reviewed('Mixed', ['Totals match', 'Export documented', 'Fast enough']);
    const shared = await evidence(mixed.task.id, 'b');
    await accept(mixed.task.id, mixed.version, {
      evidenceIds: [shared],
      criterionAssessments: [
        a(0, 'Totals match', 'supported', [shared]),
        a(1, 'Export documented', 'unassessed'),
        a(2, 'Fast enough', 'supported', [shared]),
      ],
    }).expect(200);
    // Every criterion left unassessed.
    const none = await reviewed('Unassessed', ['One', 'Two']);
    const ev = await evidence(none.task.id, 'c');
    await accept(none.task.id, none.version, {
      evidenceIds: [ev],
      criterionAssessments: [a(0, 'One', 'unassessed'), a(1, 'Two', 'unassessed')],
    }).expect(200);
    // A receipt with no assessment, and an acceptance from before receipts.
    const legacy = await reviewed('Legacy', ['Anything']);
    await accept(legacy.task.id, legacy.version, { noEvidenceCited: true }).expect(200);
    const historical = await reviewed('Historical', ['Old']);
    await db.su.query('BEGIN');
    await db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [historical.task.id]);
    await db.su.query(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       VALUES ($1,$2,$3,'in_review','accepted','human',$4,'old',$5)`,
      [tenant, p.company, historical.task.id, ids.alice, randomUUID()],
    );
    await db.su.query('COMMIT');

    for (const t of [mixed, none, legacy, historical]) await link(reqA.id, t.task.id);
    await link(reqB.id, mixed.task.id);

    const tr = await trace(reqA.id);
    const by = (id: string) => tr.tasks.find((t) => t.id === id)!.acceptance!;
    expect(by(mixed.task.id).criterionCoverage).toEqual({
      state: 'unassessed',
      criteria: 3,
      supported: 2,
      unassessed: 1,
    });
    // The shared record counts once for each criterion it supports.
    expect(by(mixed.task.id).criterionAssessments!.map((x) => x.evidenceIds)).toEqual([
      [shared],
      [],
      [shared],
    ]);
    expect(by(none.task.id).criterionCoverage).toEqual({
      state: 'unassessed',
      criteria: 2,
      supported: 0,
      unassessed: 2,
    });
    expect(by(legacy.task.id).criterionCoverage.state).toBe('not_recorded');
    expect(by(historical.task.id)).toMatchObject({
      kind: 'historical',
      criterionCoverage: { state: 'not_recorded' },
    });
    expect(tr.criterionCoverage).toEqual({
      acceptances: 4,
      fullyAssessed: 0,
      withUnassessed: 2,
      notRecorded: 2,
      criteriaSupported: 2,
      criteriaUnassessed: 3,
    });
    // The task-level citation metric is unchanged alongside.
    expect(tr.acceptanceCitations).toMatchObject({
      acceptedTasks: 4,
      acceptedWithCitedEvidence: 2,
      acceptedNoneCited: 1,
      acceptedHistorical: 1,
    });
    // Evidence named for a criterion is only ever a citation of the same receipt.
    for (const t of tr.tasks) {
      const cited = new Set(t.acceptance!.citedEvidenceIds);
      for (const x of t.acceptance!.criterionAssessments ?? [])
        for (const e of x.evidenceIds) expect(cited.has(e)).toBe(true);
    }

    // The same receipt, attributed to the same reviewer, on both requirements' traces.
    const other = await trace(reqB.id);
    expect(other.tasks[0]!.acceptance).toEqual(by(mixed.task.id));
    expect(other.criterionCoverage).toMatchObject({ acceptances: 1, withUnassessed: 1 });

    // A fully assessed acceptance.
    const full = await reviewed('Full', ['Only']);
    const fev = await evidence(full.task.id, 'd');
    await accept(full.task.id, full.version, {
      evidenceIds: [fev],
      criterionAssessments: [a(0, 'Only', 'supported', [fev])],
    }).expect(200);
    await link(reqB.id, full.task.id);
    expect((await trace(reqB.id)).criterionCoverage).toEqual({
      acceptances: 2,
      fullyAssessed: 1,
      withUnassessed: 1,
      notRecorded: 0,
      criteriaSupported: 3,
      criteriaUnassessed: 1,
    });

    // Another tenant sees none of it.
    await bob.get(`/v1/requirements/${reqA.id}/trace`, h).expect(404);
    await bob.get(`/v1/requirements/${reqA.id}/trace`, bh).expect(404);
  });
});
