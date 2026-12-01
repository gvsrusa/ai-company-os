import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  KnowledgeIngestFailureList,
  KnowledgeItem,
  KnowledgeSummaryRebuildResult,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0131: an acceptance receipt freezes the task description of the reviewed version, and both
 * summary paths use it: the summary written with the acceptance and one rebuilt after a recorded
 * ingestion failure. A rebuilt summary states the frozen wording even when the live task now
 * reads differently, includes nothing for a deliberately empty description, and keeps the
 * accurate omission for a receipt written before descriptions were captured (never backfilled
 * from the live task). Real PostgreSQL + RLS and Keycloak tokens; acceptances and rebuilds go
 * through the public API, review state and failures are arranged directly.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member, reviews
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let aliceId: string;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const CRITERIA = ['Totals reconcile', 'Runbook updated'];

const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const failures = async () =>
  KnowledgeIngestFailureList.parse(
    await compareApiRead(
      migrated.get(alice)!,
      alice,
      `/v1/companies/${p.company}/knowledge/ingest-failures`,
      h,
    ),
  ).items;
const rebuild = (c: ApiClient, failureId: string, headers = h) =>
  migrated.get(c)!.post(`/v1/knowledge/ingest-failures/${failureId}/rebuild`, undefined, headers);
const one = async <T>(q: string, v: unknown[] = []) => (await db.su.query(q, v)).rows[0] as T;
const summariesOf = async (taskId: string) =>
  (
    await db.su.query<{ id: string; body: string }>(
      `SELECT id, body FROM knowledge_items WHERE origin_task_id = $1 ORDER BY created_at`,
      [taskId],
    )
  ).rows;

/** A task in review (state arranged as a finished run leaves it), with one evidence record. */
async function inReview(title: string, description?: string) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          {
            title,
            ...(description === undefined ? {} : { description }),
            acceptanceCriteria: CRITERIA,
          },
          h,
        )
        .expect(201)
    ).body,
  );
  for (const state of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [t.id, state]);
  const ev = (
    await db.su.query<{ id: string }>(
      `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
       VALUES ($1,$2,'task',$3,'ci_check','github','https://ci.test/run',$4,'{"conclusion":"success"}',$5) RETURNING id`,
      [tenant, p.company, t.id, `sha256:${'d'.repeat(64)}`, aliceId],
    )
  ).rows[0]!.id;
  return { id: t.id, version: (await detail(t.id)).task.version, ev };
}

/** Dave accepts, citing the evidence for the first criterion; optionally the summary fails. */
async function accept(t: { id: string; version: number; ev: string }, title: string, fail = true) {
  if (fail) {
    await db.su
      .query(`CREATE OR REPLACE FUNCTION test_reject_summary() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected ingestion failure' USING ERRCODE = 'P0001'; END $$`);
    await db.su.query(`CREATE TRIGGER test_reject_summary BEFORE INSERT ON knowledge_items
      FOR EACH ROW WHEN (NEW.title = ${`'Task accepted: ${title.replace(/'/g, "''")}'`})
      EXECUTE FUNCTION test_reject_summary()`);
  }
  try {
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t.id}/transitions`,
        {
          to: 'accepted',
          reason: 'Ledger verified',
          evidenceIds: [t.ev],
          criterionAssessments: [
            { position: 0, criterion: CRITERIA[0], assessment: 'supported', evidenceIds: [t.ev] },
            { position: 1, criterion: CRITERIA[1], assessment: 'unassessed' },
          ],
        },
        ifm(t.version),
      )
      .expect(200);
  } finally {
    if (fail) await db.su.query(`DROP TRIGGER test_reject_summary ON knowledge_items`);
  }
  const transitionId = (await detail(t.id)).acceptance!.transitionId;
  const f = fail ? (await failures()).find((x) => x.subjectId === t.id)! : null;
  return { transitionId, failure: f };
}

/** Everything a rebuild must leave unchanged: receipt, assessments, task row and its history. */
const records = async (taskId: string) => ({
  receipt: (
    await db.su.query(`SELECT * FROM task_acceptance_receipts WHERE task_id = $1`, [taskId])
  ).rows,
  assessments: (
    await db.su.query(
      `SELECT * FROM task_acceptance_criterion_assessments WHERE task_id = $1 ORDER BY position`,
      [taskId],
    )
  ).rows,
  links: (
    await db.su.query(
      `SELECT * FROM task_acceptance_criterion_evidence WHERE task_id = $1 ORDER BY position`,
      [taskId],
    )
  ).rows,
  task: (await db.su.query(`SELECT * FROM tasks WHERE id = $1`, [taskId])).rows,
  transitions: (
    await db.su.query(`SELECT * FROM task_transitions WHERE task_id = $1 ORDER BY created_at, id`, [
      taskId,
    ])
  ).rows,
});

beforeAll(async () => {
  db = await createTestDatabase();
  const taskQueue = `test-description-freeze-${randomUUID()}`;
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'description-freeze');
  bobTenant = await createTenant(bob, 'description-freeze-other');
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  h = { 'X-Tenant-Id': tenant };
  p = await seedPortfolio(alice, tenant);
  aliceId = (await alice.get('/v1/me').expect(200)).body.id;
}, 120_000);

afterAll(async () => {
  await db?.su.query(`DROP FUNCTION IF EXISTS test_reject_summary()`).catch(() => undefined);
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('the accepted task description, frozen for summary rebuilds (ADR-0131)', () => {
  it('the summary written with the acceptance uses the receipt’s description', async () => {
    const title = 'Accepted with its summary';
    const t = await inReview(title, 'Scope: only the EU ledger, not the US one.');
    await accept(t, title, false);
    const receipt = await one<{ task_description: string; task_version: number }>(
      `SELECT task_description, task_version FROM task_acceptance_receipts WHERE task_id = $1`,
      [t.id],
    );
    expect(receipt.task_description).toBe('Scope: only the EU ledger, not the US one.');
    const [s] = await summariesOf(t.id);
    expect(s!.body).toContain('Description:\nScope: only the EU ledger, not the US one.');
  });

  it('rebuilds with the frozen wording although the live description changed; nothing else moves', async () => {
    const title = 'Frozen description';
    const t = await inReview(title, 'Frozen: reconcile the EU ledger only.');
    const { transitionId, failure } = await accept(t, title);
    expect(failure!.recovery).toEqual({
      state: 'rebuildable',
      taskId: t.id,
      transitionId,
      acceptedAt: failure!.at,
      summaryId: null,
      missing: [],
    });
    // The live task now reads differently (as a later edit would leave it).
    await db.su.query(
      `UPDATE tasks SET description = 'Live: reconcile every ledger.' WHERE id = $1`,
      [t.id],
    );
    const before = await records(t.id);

    // Refused for an auditor and another tenant, before any write.
    expect((await rebuild(carol, failure!.id).expect(403)).body.code).toBe('forbidden');
    await rebuild(bob, failure!.id, { 'X-Tenant-Id': bobTenant }).expect(404);
    await rebuild(bob, failure!.id).expect(404);
    expect(await summariesOf(t.id)).toEqual([]);

    // Two concurrent rebuilds write one summary.
    const [a, b] = await Promise.all([rebuild(alice, failure!.id), rebuild(dave, failure!.id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const outcomes = [a, b].map((r) => KnowledgeSummaryRebuildResult.parse(r.body));
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(['already_present', 'rebuilt']);
    for (const o of outcomes) expect(o.recovery).toMatchObject({ state: 'rebuilt', missing: [] });
    const rows = await summariesOf(t.id);
    expect(rows).toHaveLength(1);
    const item = KnowledgeItem.parse(
      (await alice.get(`/v1/knowledge/${rows[0]!.id}`, h).expect(200)).body,
    );
    expect(item.body).toContain('Description:\nFrozen: reconcile the EU ledger only.');
    expect(item.body).not.toContain('Live: reconcile every ledger.');
    expect(item.body).not.toMatch(/Not included:/);
    expect(item.body).toContain(`after ingestion failure ${failure!.id}.`);

    // The receipt, assessments, task row and its history are exactly as before.
    expect(await records(t.id)).toEqual(before);
    // The failure now lists as rebuilt with nothing missing.
    expect((await failures()).find((x) => x.id === failure!.id)!.recovery).toMatchObject({
      state: 'rebuilt',
      summaryId: rows[0]!.id,
      missing: [],
    });
  });

  it('records a deliberately empty description as empty, not as omitted', async () => {
    const title = 'No description';
    const t = await inReview(title);
    const { failure } = await accept(t, title);
    expect(
      (
        await one<{ task_description: string | null }>(
          `SELECT task_description FROM task_acceptance_receipts WHERE task_id = $1`,
          [t.id],
        )
      ).task_description,
    ).toBe('');
    expect(failure!.recovery!.missing).toEqual([]);
    await db.su.query(`UPDATE tasks SET description = 'Added later' WHERE id = $1`, [t.id]);
    const r = KnowledgeSummaryRebuildResult.parse(
      (await rebuild(alice, failure!.id).expect(200)).body,
    );
    expect(r).toMatchObject({ outcome: 'rebuilt', recovery: { missing: [] } });
    const [s] = await summariesOf(t.id);
    expect(s!.body).not.toContain('Description:');
    expect(s!.body).not.toContain('Added later');
    expect(s!.body).not.toMatch(/Not included:/);
  });

  it('keeps the omission for a receipt that predates descriptions, never backfilled', async () => {
    const title = 'Legacy receipt';
    const t = await inReview(title, 'Wording at acceptance');
    const { failure } = await accept(t, title);
    // Arrange a receipt written before 0118 (the column was never captured).
    await db.su.query(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE task_acceptance_receipts SET task_description = NULL WHERE task_id = '${t.id}'; COMMIT;`);
    const listed = (await failures()).find((x) => x.id === failure!.id)!;
    expect(listed.recovery!.missing).toEqual([expect.stringMatching(/task description/)]);
    const r = KnowledgeSummaryRebuildResult.parse(
      (await rebuild(alice, failure!.id).expect(200)).body,
    );
    expect(r.recovery).toMatchObject({
      state: 'rebuilt',
      missing: [expect.stringMatching(/task description/)],
    });
    const [s] = await summariesOf(t.id);
    expect(s!.body).toMatch(/Not included: the task description/);
    expect(s!.body).not.toContain('Wording at acceptance');
    // A retry still reports the same omission and writes nothing.
    const again = KnowledgeSummaryRebuildResult.parse(
      (await rebuild(alice, failure!.id).expect(200)).body,
    );
    expect(again).toMatchObject({
      outcome: 'already_present',
      recovery: { missing: [expect.stringMatching(/task description/)] },
    });
    expect(await summariesOf(t.id)).toHaveLength(1);
    expect(
      (
        await one<{ task_description: string | null }>(
          `SELECT task_description FROM task_acceptance_receipts WHERE task_id = $1`,
          [t.id],
        )
      ).task_description,
    ).toBeNull();
  });

  it('freezes a maximum-length description and keeps the summary within the byte budget', async () => {
    const title = 'Longest description';
    const head = 'Scope begins here. ';
    const long = head + 'ü'.repeat(10_000 - head.length);
    expect(long).toHaveLength(10_000);
    const t = await inReview(title, long);
    const { failure } = await accept(t, title);
    expect(
      (
        await one<{ task_description: string }>(
          `SELECT task_description FROM task_acceptance_receipts WHERE task_id = $1`,
          [t.id],
        )
      ).task_description,
    ).toBe(long);
    await rebuild(alice, failure!.id).expect(200);
    const [s] = await summariesOf(t.id);
    expect(Buffer.byteLength(s!.body, 'utf8')).toBeLessThanOrEqual(51_200);
    expect(s!.body).toContain(`Description:\n${head}`);
    expect(s!.body).not.toMatch(/Not included:/);
  });

  it('the database refuses a new receipt without the description, or with other wording', async () => {
    const t = await inReview('Receipt shape', 'Exact wording');
    const attempt = async (value: string) => {
      await db.su.query('BEGIN');
      try {
        const tr = await db.su.query<{ id: string }>(
          `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
           VALUES ($1,$2,$3,'in_review','accepted','human',$4,'ok',$5) RETURNING id`,
          [tenant, p.company, t.id, aliceId, randomUUID()],
        );
        await db.su.query(
          `INSERT INTO task_acceptance_receipts (tenant_id, company_id, task_id, transition_id, source, task_version, task_title, acceptance_criteria, reviewer_id, review_basis, reason, evidence_basis, pr_selection, task_description)
           VALUES ($1,$2,$3,$4,'review',1,'x','[]',$5,'reviewer','y','none_cited','none_reviewed',${value})`,
          [tenant, p.company, t.id, tr.rows[0]!.id, aliceId],
        );
      } finally {
        await db.su.query('ROLLBACK');
      }
    };
    await expect(attempt('NULL')).rejects.toThrow(/task description as the acceptance saw it/);
    await expect(attempt(`'Other wording'`)).rejects.toThrow(
      /task description as the acceptance saw it/,
    );
    await expect(attempt(`'${'x'.repeat(10_001)}'`)).rejects.toThrow();
    await expect(attempt(`'Exact wording'`)).resolves.toBeUndefined();
    // A recorded receipt's description cannot be changed afterwards.
    const accepted = await one<{ task_id: string }>(
      `SELECT task_id FROM task_acceptance_receipts WHERE task_description = 'Frozen: reconcile the EU ledger only.'`,
    );
    await expect(
      db.su.query(`UPDATE task_acceptance_receipts SET task_description = '' WHERE task_id = $1`, [
        accepted.task_id,
      ]),
    ).rejects.toThrow();
  });
});
