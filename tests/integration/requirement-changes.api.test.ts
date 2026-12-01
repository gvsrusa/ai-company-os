import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChangesPage,
  InvitationCreated,
  Requirement,
  RequirementSupersedeResult,
  RequirementTrace,
  Task,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0126: requirement decisions in the company "Changes since" feed. Agreeing, replacing (one
 * entry naming the successor) and dropping a requirement are read from the immutable decision
 * record; carrying tasks forward from the carry-forward record (ADR-0121). Each entry carries the
 * person who decided, when, the project and the recorded versions, and uses the feed's window,
 * project filter and `(at, source type, id)` paging. Real Keycloak users and PostgreSQL with RLS;
 * timestamps are moved with the superuser only where a test needs entries at one instant.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner: decides
let dave: ApiClient; // member: the colleague who reads the feed
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let aliceId: string;
const since = new Date(Date.now() - 60_000).toISOString();
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

type Page = ReturnType<typeof ChangesPage.parse>;
type Item = Page['items'][number];
const REQ = new Set(['requirement_decision', 'requirement_carry_forward']);

const requirement = async (statement: string, project = p.commerceProject) =>
  Requirement.parse(
    (await alice.post(`/v1/projects/${project}/requirements`, { statement }, h).expect(201)).body,
  );
const agree = async (r: { id: string; version: number }) =>
  Requirement.parse(
    (
      await alice
        .patch(`/v1/requirements/${r.id}`, { status: 'agreed' }, ifm(r.version))
        .expect(200)
    ).body,
  );
const traceOf = async (id: string, as: ApiClient = alice) =>
  RequirementTrace.parse((await as.get(`/v1/requirements/${id}/trace`, h).expect(200)).body);
const supersede = async (id: string, body: Record<string, unknown>) =>
  alice.post(
    `/v1/requirements/${id}/supersede`,
    body,
    ifm((await traceOf(id)).requirement.version),
  );
const newTask = async (title: string, project = p.commerceProject) =>
  Task.parse((await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body);
const link = (req: string, task: string) =>
  alice
    .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId: task }, h)
    .expect(201);
const url = (q: Record<string, string | string[]> = {}) => {
  const sp = new URLSearchParams({ since });
  for (const [k, v] of Object.entries(q)) for (const x of [v].flat()) sp.append(k, x);
  return `/v1/companies/${p.company}/changes?${sp}`;
};
const changes = async (q: Record<string, string | string[]> = {}, as: ApiClient = dave) =>
  ChangesPage.parse((await as.at(native.publicUrl).get(url(q), h).expect(200)).body);
/** Every requirement entry of one session, page by page. */
const walk = async (q: Record<string, string | string[]>, limit = 100) => {
  const out: Item[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await changes({ ...q, limit: String(limit), ...(cursor ? { cursor } : {}) });
    expect(page.items.length).toBeLessThanOrEqual(limit);
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
};
const decisions = async (q: Record<string, string | string[]> = {}) =>
  (await walk(q)).filter((i) => REQ.has(i.source.type));
const about = (items: Item[], requirementId: string) =>
  items.filter((i) => i.subject.id === requirementId);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `test-req-changes-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'req-changes');
  h = { 'X-Tenant-Id': tenant };
  for (const [c, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await c.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  aliceId = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('requirement decisions in "Changes since" (ADR-0126)', () => {
  it('a colleague sees a replacement, the successor’s agreement and one carry forward of two tasks as three decisions', async () => {
    const old = await requirement('Paginate the orders list by page number.');
    const a = await newTask('Paginate the list');
    const b = await newTask('Document paging');
    await link(old.id, a.id);
    await link(old.id, b.id);
    const replaced = RequirementSupersedeResult.parse(
      (
        await supersede(old.id, {
          kind: 'replace',
          reason: 'Cursors scale better',
          statement: 'Paginate the orders list with cursors.',
        })
      ).body,
    );
    const next = await agree(replaced.successor!);
    await alice
      .post(
        `/v1/requirements/${next.id}/carry-forward`,
        { taskIds: [a.id, b.id] },
        ifm(next.version),
      )
      .expect(200);
    // Opening the feed changes nothing it reads.
    const state = () =>
      db.su
        .query(
          `SELECT id, status, version, updated_at FROM requirements WHERE tenant_id = $1
           UNION ALL SELECT id, state::text, version, updated_at FROM tasks WHERE tenant_id = $1
           ORDER BY id`,
          [tenant],
        )
        .then((r) => r.rows);
    const before = await state();
    const all = await decisions({ project: p.commerceProject });
    expect(await state()).toEqual(before);

    const mine = [...about(all, old.id), ...about(all, next.id)];
    expect(mine.map((i) => i.kind)).toEqual([
      'requirement_replaced',
      'requirement_agreed',
      'requirement_tasks_carried',
    ]);
    // In feed order (at, source type, id).
    const order = all.map((i) => `${i.source.type}:${i.source.id}`);
    expect(order.indexOf(`${mine[0]!.source.type}:${mine[0]!.source.id}`)).toBeLessThan(
      order.indexOf(`${mine[1]!.source.type}:${mine[1]!.source.id}`),
    );
    for (const i of mine)
      expect(i).toMatchObject({
        actorType: 'human',
        actorId: aliceId,
        project: { id: p.commerceProject },
        counterpartProject: null,
        task: null,
      });
    const [rep, agr, car] = mine;
    expect(rep).toMatchObject({
      source: { type: 'requirement_decision' },
      subject: { type: 'requirement', id: old.id, title: old.statement },
      detail: {
        kind: 'requirement_replaced',
        key: old.key,
        successor: { id: next.id, key: next.key },
        reason: 'Cursors scale better',
        fromVersion: old.version,
        toVersion: replaced.requirement.version,
      },
    });
    expect(agr).toMatchObject({
      subject: { type: 'requirement', id: next.id },
      detail: {
        kind: 'requirement_agreed',
        key: next.key,
        fromVersion: replaced.successor!.version,
        toVersion: next.version,
      },
    });
    expect(car).toMatchObject({
      source: { type: 'requirement_carry_forward' },
      subject: { type: 'requirement', id: next.id },
      detail: {
        kind: 'requirement_tasks_carried',
        predecessor: { id: old.id, key: old.key, version: replaced.requirement.version },
        successor: { id: next.id, key: next.key, version: next.version },
      },
    });
    if (car!.detail.kind !== 'requirement_tasks_carried') throw new Error('kind');
    expect(car!.detail.tasks.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
    // The successor's creation is part of the replacement: no separate entry for it.
    expect(all.filter((i) => i.kind === 'requirement_agreed' && i.subject.id === old.id)).toEqual(
      [],
    );
    // Both traces the entry names open for the colleague.
    await traceOf(old.id, dave);
    await traceOf(next.id, dave);
    // The auditor reads the same entries; the times are the records'.
    const audited = (await decisions({ project: p.commerceProject })).map((i) => i.source.id);
    expect(audited).toEqual(all.map((i) => i.source.id));
    const at = await db.su.query<{ created_at: Date }>(
      `SELECT created_at FROM requirement_decisions WHERE id = $1`,
      [rep!.source.id],
    );
    expect(rep!.at).toBe(at.rows[0]!.created_at.toISOString());
  });

  it('a dropped requirement has no successor; history without a reason omits it', async () => {
    const r = await agree(await requirement('Export orders as CSV.'));
    await supersede(r.id, { kind: 'drop', reason: 'No longer needed' }).then((x) =>
      expect(x.status).toBe(200),
    );
    const dropped = about(await decisions(), r.id);
    expect(dropped.map((i) => i.kind)).toEqual(['requirement_agreed', 'requirement_dropped']);
    expect(dropped[1]!.detail).toEqual({
      kind: 'requirement_dropped',
      key: r.key,
      reason: 'No longer needed',
      fromVersion: r.version,
      toVersion: (await traceOf(r.id)).requirement.version,
    });
    // A supersession recorded before reasons were kept (as backfilled from the audit trail).
    const old = await agree(await requirement('Show legacy totals.'));
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(
        `UPDATE requirements SET status = 'superseded', supersession = 'dropped',
                supersession_reason = 'x' WHERE id = $1`,
        [old.id],
      );
      await db.su.query(
        `INSERT INTO requirement_decisions (tenant_id, company_id, project_id, requirement_id, kind,
           from_version, to_version, reason, actor_id, created_at)
         SELECT tenant_id, company_id, project_id, id, 'dropped', NULL, version, NULL, $2, now()
           FROM requirements WHERE id = $1`,
        [old.id, aliceId],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const legacy = about(await decisions(), old.id).find((i) => i.kind === 'requirement_dropped')!;
    expect(legacy.detail).toMatchObject({ reason: null, fromVersion: null });
  });

  it('a replacement that rolls back leaves no decision, no successor and no entry', async () => {
    const r = await agree(await requirement('Show order notes.'));
    // Fail the transaction after the decision was written: at its outbox event.
    await db.su.query(`
      CREATE FUNCTION test_fail_supersede() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.event_type = 'RequirementSuperseded' THEN RAISE EXCEPTION 'test rollback'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_fail_supersede BEFORE INSERT ON outbox_events
        FOR EACH ROW EXECUTE FUNCTION test_fail_supersede();`);
    try {
      const res = await supersede(r.id, {
        kind: 'replace',
        reason: 'Authors too',
        statement: 'Show order notes and authors.',
      });
      expect(res.status).toBe(500);
    } finally {
      await db.su.query(`DROP TRIGGER test_fail_supersede ON outbox_events;
                         DROP FUNCTION test_fail_supersede();`);
    }
    expect((await traceOf(r.id)).requirement).toMatchObject({
      status: 'agreed',
      version: r.version,
    });
    const rows = await db.su.query(
      `SELECT kind FROM requirement_decisions WHERE requirement_id = $1 ORDER BY created_at`,
      [r.id],
    );
    expect(rows.rows).toEqual([{ kind: 'agreed' }]);
    expect(
      (await db.su.query(`SELECT 1 FROM requirements WHERE replaces_id = $1`, [r.id])).rows,
    ).toEqual([]);
    expect(about(await decisions(), r.id).map((i) => i.kind)).toEqual(['requirement_agreed']);
  });

  it('a stale replacement records nothing', async () => {
    const r = await agree(await requirement('Show order discounts.'));
    await alice
      .post(`/v1/requirements/${r.id}/supersede`, { kind: 'drop', reason: 'x' }, ifm(r.version - 1))
      .expect(412);
    expect(about(await decisions(), r.id).map((i) => i.kind)).toEqual(['requirement_agreed']);
  });

  it('orders equal timestamps deterministically across page boundaries, without gaps', async () => {
    const rs = [];
    for (const s of ['Tie one.', 'Tie two.', 'Tie three.', 'Tie four.'])
      rs.push(await agree(await requirement(s)));
    const ids = rs.map((r) => r.id);
    const at = new Date(Date.now() - 5_000).toISOString();
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(
        `UPDATE requirement_decisions SET created_at = $2 WHERE requirement_id = ANY($1::uuid[])`,
        [ids, at],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const full = (await decisions()).filter((i) => ids.includes(i.subject.id));
    expect(full).toHaveLength(4);
    for (const limit of [1, 2, 3]) {
      const paged = (await walk({}, limit)).filter((i) => ids.includes(i.subject.id));
      expect(paged.map((i) => i.source.id)).toEqual(full.map((i) => i.source.id));
    }
    const sorted = [...full].sort((x, y) => (x.source.id < y.source.id ? -1 : 1));
    expect(full.map((i) => i.source.id)).toEqual(sorted.map((i) => i.source.id));
    expect(new Set(full.map((i) => i.at))).toEqual(new Set([new Date(at).toISOString()]));
  });

  it('follows the project filter and the tenant', async () => {
    const other = await agree(await requirement('Chart orders by week.', p.analyticsProject));
    expect(about(await decisions({ project: p.commerceProject }), other.id)).toEqual([]);
    const only = about(await decisions({ project: p.analyticsProject }), other.id);
    expect(only).toHaveLength(1);
    expect(only[0]!.project).toEqual({ id: p.analyticsProject, name: expect.any(String) });
    expect(about(await decisions(), other.id)).toHaveLength(1);
    // Not disclosed to another tenant; the decision record is not writable at runtime for others.
    await bob.at(native.publicUrl).get(url(), h).expect(404);
    await carol.at(native.publicUrl).get(url(), h).expect(200);
  });
});
