import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  KnowledgeIngestFailureList,
  KnowledgeItem,
  KnowledgeSummaryRebuildResult,
  SearchPage,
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
 * ADR-0124. (1) The project palette finds accepted-work summaries: knowledge scoped directly to
 * the selected project joins the project search, kept to the project in SQL before ranking,
 * per-kind caps and paging, with classification, exact-id and cursor binding preserved.
 * (2) A summary whose ingestion failed is rebuilt from the acceptance's immutable records
 * (receipt, assessments, cited-evidence snapshots, only evidence that existed then), once per
 * acceptance, keeping the failure record and writing no second acceptance. Real PostgreSQL + RLS
 * and Keycloak tokens; evidence and review state are arranged directly, every acceptance and
 * rebuild goes through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let api: RustTestApi;
let alice: ApiClient; // owner, creates the work
let dave: ApiClient; // member, reviews it
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const PHRASE = 'zebra reconciliation';

const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const search = (c: ApiClient, q: string, extra: Record<string, string> = {}) =>
  c.get(`/v1/tenants/${tenant}/search?${new URLSearchParams({ q, limit: '25', ...extra })}`);
const found = async (c: ApiClient, q: string, extra: Record<string, string> = {}) =>
  SearchPage.parse((await search(c, q, extra).expect(200)).body);
const knowledgeIds = (page: SearchPage) =>
  page.items.filter((i) => i.kind === 'knowledge').map((i) => i.id);
const failures = async (c: ApiClient = alice) =>
  KnowledgeIngestFailureList.parse(
    await compareApiRead(
      migrated.get(c)!,
      c,
      `/v1/companies/${p.company}/knowledge/ingest-failures`,
      h,
    ),
  ).items;
const rebuild = (c: ApiClient, failureId: string, headers = h) =>
  (c === dave ? dave : migrated.get(c)!).post(
    `/v1/knowledge/ingest-failures/${failureId}/rebuild`,
    undefined,
    headers,
  );

/** A task in review with its acceptance criteria (state arranged as a finished run leaves it). */
async function inReview(project: string, title: string, criteria: string[]) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project}/tasks`,
          { title, description: 'Original description', acceptanceCriteria: criteria },
          h,
        )
        .expect(201)
    ).body,
  );
  for (const state of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [t.id, state]);
  return { id: t.id, version: (await detail(t.id)).task.version };
}
async function evidence(taskId: string, uri: string) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
     VALUES ($1,$2,'task',$3,'ci_check','github',$4,$5,'{"conclusion":"success"}',$6) RETURNING id`,
    [tenant, p.company, taskId, uri, `sha256:${'c'.repeat(64)}`, ids.alice],
  );
  return r.rows[0]!.id;
}
/** Dave accepts, citing `ev` as support for the first criterion; the second stays unassessed. */
const accept = (t: { id: string; version: number }, ev: string, criteria: string[]) =>
  dave
    .at(native.publicUrl)
    .post(
      `/v1/tasks/${t.id}/transitions`,
      {
        to: 'accepted',
        reason: 'Ledger totals verified',
        evidenceIds: [ev],
        criterionAssessments: [
          { position: 0, criterion: criteria[0], assessment: 'supported', evidenceIds: [ev] },
          { position: 1, criterion: criteria[1], assessment: 'unassessed' },
        ],
      },
      ifm(t.version),
    )
    .expect(200);
const knowledge = (title: string, scopeId: string, classification = 'internal') =>
  alice
    .post(
      `/v1/companies/${p.company}/knowledge`,
      {
        kind: 'summary',
        title,
        body: `Notes on ${PHRASE}.`,
        scopeType: 'project',
        scopeId,
        classification,
      },
      h,
    )
    .expect(201)
    .then((r) => r.body.id as string);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'summary-recovery');
  bobTenant = await createTenant(bob, 'summary-recovery-other');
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
  await seedPortfolio(bob, bobTenant, 'other');
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('accepted-work summaries in the project palette (ADR-0124)', () => {
  it('finds a summary by a phrase from its body, kept to the project before the cap', async () => {
    const criteria = [`Quarterly ${PHRASE} balances`, 'Export is documented'];
    const t = await inReview(p.analyticsProject, 'Close the books', criteria);
    const ev = await evidence(t.id, 'https://ci.test/books');
    await accept(t, ev, criteria);
    const summary = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM knowledge_items WHERE origin_task_id = $1`,
        [t.id],
      )
    ).rows[0]!.id;
    ids.summary = summary;
    const acceptance = (await detail(t.id)).acceptance!;
    // Six higher-ranked matches (exact title) in another project, and company-wide knowledge.
    const others: string[] = [];
    for (let i = 0; i < 6; i++) others.push(await knowledge(PHRASE, p.commerceProject));
    ids.others = others.join(',');
    ids.companyWide = (
      await alice
        .post(
          `/v1/companies/${p.company}/knowledge`,
          { kind: 'summary', title: PHRASE, body: 'Company-wide.', scopeType: 'company' },
          h,
        )
        .expect(201)
    ).body.id;

    // Tenant-wide, the per-kind cap of 5 is filled by the exact-title matches.
    const wide = knowledgeIds(await found(alice, PHRASE));
    expect(wide).toHaveLength(5);
    expect(wide).not.toContain(summary);
    // Kept to the project (mixed results), the summary is found, with nothing from elsewhere.
    const mixed = await found(alice, PHRASE, { projectId: p.analyticsProject });
    expect(knowledgeIds(mixed)).toEqual([summary]);
    const hit = mixed.items.find((i) => i.id === summary)!;
    expect(hit).toMatchObject({
      title: 'Task accepted: Close the books',
      match: 'contains',
      context: { projectId: p.analyticsProject },
      knowledge: {
        kind: 'summary',
        provenance: { sourceType: 'task_completion', sourceUri: `/v1/tasks/${t.id}` },
        freshness: { status: 'current' },
        acceptance: {
          taskId: t.id,
          taskTitle: 'Close the books',
          transitionId: acceptance.transitionId,
        },
      },
    });
    // The knowledge-only project search, too; company-wide knowledge stays tenant-wide only.
    expect(
      knowledgeIds(
        await found(alice, PHRASE, { kind: 'knowledge', projectId: p.analyticsProject }),
      ),
    ).toEqual([summary]);
    expect(knowledgeIds(await found(alice, PHRASE, { kind: 'knowledge', limit: '25' }))).toEqual(
      expect.arrayContaining([ids.companyWide, summary]),
    );
  });

  it('pages within the project, binds the cursor to it and keeps exact ids to it', async () => {
    const others = ids.others!.split(',');
    const first = await found(alice, PHRASE, {
      kind: 'knowledge',
      projectId: p.commerceProject,
      limit: '4',
    });
    expect(first.items).toHaveLength(4);
    expect(first.nextCursor).toBeTruthy();
    const second = await found(alice, PHRASE, {
      kind: 'knowledge',
      projectId: p.commerceProject,
      limit: '4',
      cursor: first.nextCursor!,
    });
    expect([...knowledgeIds(first), ...knowledgeIds(second)].sort()).toEqual([...others].sort());
    expect(second.nextCursor).toBeNull();
    // The cursor cannot be replayed against another project, or without one.
    for (const extra of [{ projectId: p.analyticsProject }, {}])
      expect(
        (
          await search(alice, PHRASE, {
            kind: 'knowledge',
            limit: '4',
            cursor: first.nextCursor!,
            ...extra,
          }).expect(400)
        ).body.code,
      ).toBe('invalid_cursor');
    // An exact id finds the item only in its own project.
    expect(
      knowledgeIds(await found(alice, ids.summary!, { projectId: p.commerceProject })),
    ).toEqual([]);
    expect(
      knowledgeIds(await found(alice, ids.summary!, { projectId: p.analyticsProject })),
    ).toEqual([ids.summary]);
    expect(knowledgeIds(await found(alice, others[0]!, { projectId: p.analyticsProject }))).toEqual(
      [],
    );
  });

  it('keeps restricted knowledge from members and auditors in the project search', async () => {
    const restricted = await knowledge(`${PHRASE} payroll`, p.analyticsProject, 'restricted');
    expect(
      knowledgeIds(
        await found(alice, PHRASE, { kind: 'knowledge', projectId: p.analyticsProject }),
      ),
    ).toEqual(expect.arrayContaining([restricted, ids.summary]));
    for (const c of [dave, carol]) {
      const page = await found(c, PHRASE, { kind: 'knowledge', projectId: p.analyticsProject });
      expect(knowledgeIds(page)).toEqual([ids.summary]);
      expect(knowledgeIds(await found(c, restricted, { projectId: p.analyticsProject }))).toEqual(
        [],
      );
    }
    // Another tenant's member cannot scope to this project.
    await search(bob, PHRASE, { projectId: p.analyticsProject }).expect(404);
  });
});

describe('rebuilding a missing acceptance summary (ADR-0124)', () => {
  const criteria = ['Rebuilt totals reconcile', 'Runbook updated'];
  let t: { id: string; version: number };
  let cited: string;
  let later: string;
  let failureId: string;
  let transitionId: string;
  let acceptedAt: string;

  it('records the injected failure as rebuildable, with the exact acceptance', async () => {
    t = await inReview(p.analyticsProject, 'Breaks on ingest', criteria);
    cited = await evidence(t.id, 'https://ci.test/cited');
    await db.su.query(`CREATE FUNCTION test_reject_summary() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected ingestion failure' USING ERRCODE = 'P0001'; END $$`);
    await db.su.query(`CREATE TRIGGER test_reject_summary BEFORE INSERT ON knowledge_items
      FOR EACH ROW WHEN (NEW.title = 'Task accepted: Breaks on ingest')
      EXECUTE FUNCTION test_reject_summary()`);
    try {
      await accept(t, cited, criteria);
    } finally {
      await db.su.query(`DROP TRIGGER test_reject_summary ON knowledge_items`);
      await db.su.query(`DROP FUNCTION test_reject_summary()`);
    }
    const d = await detail(t.id);
    expect(d.task.state).toBe('accepted');
    transitionId = d.acceptance!.transitionId;
    const f = (await failures()).find((x) => x.subjectId === t.id)!;
    failureId = f.id;
    acceptedAt = f.at;
    expect(f.recovery).toEqual({
      state: 'rebuildable',
      taskId: t.id,
      transitionId,
      acceptedAt: f.at,
      summaryId: null,
      // ADR-0131: the receipt froze the description, so nothing is missing.
      missing: [],
    });
    // Evidence recorded after the acceptance must never appear in the rebuilt account.
    later = await evidence(t.id, 'https://ci.test/later');
  });

  it('refuses auditors, other tenants and unknown failures', async () => {
    expect((await rebuild(carol, failureId).expect(403)).body.code).toBe('forbidden');
    await rebuild(bob, failureId, { 'X-Tenant-Id': bobTenant }).expect(404);
    await rebuild(bob, failureId).expect(404);
    await rebuild(alice, randomUUID()).expect(404);
    await rebuild(alice, 'not-a-uuid').expect(400);
    expect(
      (
        await db.su.query(
          `SELECT count(*)::int AS n FROM knowledge_items WHERE origin_task_id = $1`,
          [t.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it('rebuilds once when two rebuilds race, and a retry writes nothing', async () => {
    const [a, b] = await Promise.all([rebuild(alice, failureId), rebuild(dave, failureId)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const outcomes = [a, b].map((r) => KnowledgeSummaryRebuildResult.parse(r.body));
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(['already_present', 'rebuilt']);
    const summaryId = outcomes.find((o) => o.outcome === 'rebuilt')!.recovery.summaryId!;
    expect(outcomes.map((o) => o.recovery.summaryId)).toEqual([summaryId, summaryId]);
    const retry = KnowledgeSummaryRebuildResult.parse(
      (await rebuild(alice, failureId).expect(200)).body,
    );
    expect(retry).toMatchObject({
      outcome: 'already_present',
      recovery: { state: 'rebuilt', summaryId, transitionId },
    });
    ids.rebuilt = summaryId;

    const rows = await db.su.query<{ id: string; rebuilt_from_failure_id: string }>(
      `SELECT id, rebuilt_from_failure_id FROM knowledge_items WHERE origin_transition_id = $1`,
      [transitionId],
    );
    expect(rows.rows).toEqual([{ id: summaryId, rebuilt_from_failure_id: failureId }]);
    // The failure is kept, and now says the summary was rebuilt.
    const f = (await failures(dave)).filter((x) => x.subjectId === t.id);
    expect(f).toHaveLength(1);
    expect(f[0]!.recovery).toMatchObject({ state: 'rebuilt', summaryId, transitionId });
    // No second acceptance: one accepted transition, one acceptance audit; the rebuild audited.
    const count = async (q: string, v: unknown[]) =>
      (await db.su.query<{ n: number }>(q, v)).rows[0]!.n;
    expect(
      await count(
        `SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
        [t.id],
      ),
    ).toBe(1);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM audit_events WHERE action = 'task.accepted' AND resource_id = $1`,
        [t.id],
      ),
    ).toBe(1);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM audit_events WHERE action = 'knowledge.summary_rebuilt' AND resource_id = $1`,
        [summaryId],
      ),
    ).toBe(1);
  });

  it('bears the original time and citations, and lists no later evidence', async () => {
    const item = KnowledgeItem.parse(
      (await alice.get(`/v1/knowledge/${ids.rebuilt}`, h).expect(200)).body,
    );
    expect(item).toMatchObject({
      title: 'Task accepted: Breaks on ingest',
      kind: 'summary',
      scopeType: 'project',
      scopeId: p.analyticsProject,
      origin: { type: 'task', id: t.id },
      evidenceIds: [cited],
      provenance: { sourceType: 'task_completion', capturedAt: acceptedAt },
    });
    const body = item.body;
    expect(body).toContain(`Task "Breaks on ingest" was accepted on ${acceptedAt}.`);
    expect(body).toContain('Acceptance reason: Ledger totals verified');
    expect(body).toContain(`Decision: acceptance ${transitionId} of version`);
    expect(body).toContain(`after ingestion failure ${failureId}.`);
    // ADR-0131: the description the receipt froze is included; nothing is reported omitted.
    expect(body).not.toMatch(/Not included:/);
    expect(body).toContain('Description:\nOriginal description');
    expect(body).toContain('1. Rebuilt totals reconcile');
    expect(body).toContain('   Supported by cited evidence: E1');
    expect(body).toContain('   Unassessed: the reviewer recorded that they did not assess it.');
    expect(body).toContain(`- [cited] ci_check from github (https://ci.test/cited)`);
    expect(body).toContain('Evidence (1; the reviewer cited 1):');
    expect(body).not.toContain(later);
    expect(body).not.toContain('https://ci.test/later');

    // Search returns exactly one summary of the acceptance, by a phrase from its body.
    const page = await found(alice, 'Rebuilt totals reconcile', { projectId: p.analyticsProject });
    expect(knowledgeIds(page)).toEqual([ids.rebuilt]);
  });

  it('explains what is missing for a historical acceptance without a receipt', async () => {
    const old = await inReview(p.analyticsProject, 'Accepted before receipts', ['Done']);
    await evidence(old.id, 'https://ci.test/old');
    // Arrange an acceptance recorded before receipts existed, and its recorded failure.
    const correlation = randomUUID();
    await db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [old.id]);
    await db.su.query(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
       VALUES ($1,$2,$3,'in_review','accepted','human',$4,'ok',$5,'2026-01-05T10:00:00Z')`,
      [tenant, p.company, old.id, ids.alice, correlation],
    );
    const f = (
      await db.su.query<{ id: string }>(
        `INSERT INTO knowledge_ingest_failures (tenant_id, company_id, subject_type, subject_id, error_code, error, actor_id, correlation_id, at)
         VALUES ($1,$2,'task',$3,'P0001','old failure',$4,$5,'2026-01-05T10:00:00Z') RETURNING id`,
        [tenant, p.company, old.id, ids.alice, correlation],
      )
    ).rows[0]!.id;
    const listed = (await failures()).find((x) => x.id === f)!;
    expect(listed.recovery).toMatchObject({
      state: 'not_reconstructable',
      taskId: old.id,
      summaryId: null,
      missing: [expect.stringMatching(/acceptance receipt/)],
    });
    expect(listed.recovery!.transitionId).toBeTruthy();
    const refused = await rebuild(alice, f).expect(409);
    expect(refused.body).toMatchObject({
      code: 'summary_not_reconstructable',
      errors: [expect.objectContaining({ path: 'records' })],
    });
    expect(refused.body.detail).toMatch(/acceptance receipt/);
    expect(
      (
        await db.su.query(
          `SELECT count(*)::int AS n FROM knowledge_items WHERE origin_task_id = $1`,
          [old.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it('keeps one summary per acceptance in the database', async () => {
    // The unique index refuses a second item for the same acceptance, whoever writes it.
    const err = await db.su
      .query(
        `INSERT INTO knowledge_items (tenant_id, company_id, scope_type, scope_id, kind, title, body, source_type, origin_task_id, origin_transition_id, author_type, author_id)
         VALUES ($1,$2,'project',$3,'summary','dup','dup','task_completion',$4,$5,'human',$6)`,
        [tenant, p.company, p.analyticsProject, t.id, transitionId, ids.alice],
      )
      .catch((e: { code?: string }) => e.code);
    expect(err).toBe('23505');
    // And the origin is immutable content.
    const upd = await db.su
      .query(`UPDATE knowledge_items SET origin_transition_id = NULL WHERE id = $1`, [ids.rebuilt])
      .catch((e: { code?: string }) => e.code);
    expect(upd).toBe('23514');
  });
});
