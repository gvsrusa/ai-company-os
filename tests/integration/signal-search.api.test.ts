import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChangeRecord,
  InvitationCreated,
  SearchPage,
  SignalDetail,
  SignalIntake,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0149: the signal finder (palette "Signals") and the `signal` kind of the tenant search.
 * Occurrences are found by exact id or reported title, kept to a company, status and severity
 * before ranking and paging, ordered by title tier, received time, then id; the cursor is bound
 * to the reader and every filter. Bulk history is arranged as stored rows (superuser); the two
 * same-titled occurrences and their change records go through the public API. Every read is a
 * real Keycloak user under RLS.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let p2: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};

type Page = ReturnType<typeof SearchPage.parse>;
const h = () => ({ 'X-Tenant-Id': tenant });
const url = (q: Record<string, string>, t: string) =>
  `/v1/tenants/${t}/signal-search?${new URLSearchParams(q)}`;
const find = (c: ApiClient, q: Record<string, string>, t = tenant) =>
  migrated.get(c)!.get(url(q, t));
const ok = async (c: ApiClient, q: Record<string, string>, t = tenant) => {
  const [result, original] = await Promise.all([
    find(c, q, t).expect(200),
    c.get(url(q, t)).expect(200),
  ]);
  expect(result.body).toEqual(original.body);
  expect(result.headers.etag).toBe(original.headers.etag);
  return SearchPage.parse(result.body);
};
/** Every page of one search, following its cursor. */
async function all(q: Record<string, string>, c: ApiClient = alice): Promise<Page['items']> {
  const out: Page['items'] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i += 1) {
    const page: Page = await ok(c, { ...q, ...(cursor ? { cursor } : {}) });
    out.push(...page.items);
    cursor = page.nextCursor;
    if (!cursor) return out;
  }
  throw new Error('too many pages');
}

/** A stored signal (as intake records it), received `minutes` ago. */
async function stored(s: {
  title: string;
  minutes: number;
  company?: string;
  t?: string;
  by?: string;
  severity?: string;
  application?: string | null;
  closed?: boolean;
  externalId?: string;
  previous?: string;
}) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO signals (tenant_id, company_id, kind, origin, external_id, severity, application_id, title,
                            received_at, status, reported_by, closed_at, closed_by, resolution, previous_signal_id)
       VALUES ($1,$2,'alert','api',$3,$4,$5,$6, now() - make_interval(mins => $7),
               CASE WHEN $8 THEN 'closed' ELSE 'open' END, $9,
               CASE WHEN $8 THEN now() - make_interval(mins => $7) + interval '1 minute' END,
               CASE WHEN $8 THEN $9::uuid END, CASE WHEN $8 THEN 'Fixed' END, $10)
       RETURNING id`,
      [
        s.t ?? tenant,
        s.company ?? p.company,
        s.externalId ?? null,
        s.severity ?? 'medium',
        s.application === undefined ? p.commerceApp : s.application,
        s.title,
        s.minutes,
        s.closed ?? false,
        s.by ?? ids.alice,
        s.previous ?? null,
      ],
    )
  ).rows[0]!.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'signal-search');
  bobTenant = await createTenant(bob, 'signal-search-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  p2 = await seedPortfolio(alice, tenant, 'globex');
  const bp = await seedPortfolio(bob, bobTenant, 'other');

  // The original occurrence, closed a month ago, then 205 newer occurrences of the same title.
  ids.old = await stored({ title: 'Checkout latency spike', minutes: 43_200, closed: true });
  await db.su.query(
    `INSERT INTO signals (tenant_id, company_id, kind, origin, severity, application_id, title, received_at, reported_by)
     SELECT $1, $2, 'alert', 'api', 'medium', $3, 'Checkout latency spike', now() - make_interval(mins => g), $4
       FROM generate_series(1, 205) g`,
    [tenant, p.company, p.commerceApp, ids.alice],
  );
  // Three occurrences received at one instant.
  const tied = await db.su.query<{ id: string }>(
    `INSERT INTO signals (tenant_id, company_id, kind, origin, severity, application_id, title, received_at, reported_by)
     SELECT $1, $2, 'alert', 'api', 'low', $3, 'Tied alarm', timestamptz '2026-01-02 03:04:05.123456+00', $4
       FROM generate_series(1, 3) RETURNING id`,
    [tenant, p.company, p.commerceApp, ids.alice],
  );
  ids.tied = JSON.stringify(
    tied.rows
      .map((r) => r.id)
      .sort()
      .reverse(),
  );
  // LIKE metacharacters, literally, and decoys they would match as patterns.
  ids.meta = await stored({ title: 'Queue 100%_full \\ backlog', minutes: 30 });
  await stored({ title: 'Queue 100X full backlog', minutes: 31 });
  await stored({ title: 'Queue 1000_full backlog', minutes: 32 });
  // Unassigned: no application, in the second company.
  ids.unassigned = await stored({
    title: 'Mystery 502s',
    minutes: 40,
    company: p2.company,
    application: null,
    severity: 'critical',
  });
  // A closed occurrence and its recorded recurrence.
  ids.prior = await stored({
    title: 'Disk pressure',
    minutes: 120,
    closed: true,
    externalId: 'alert-9',
  });
  ids.recurrence = await stored({
    title: 'Disk pressure',
    minutes: 60,
    externalId: 'alert-9',
    previous: ids.prior,
  });
  // Another tenant's signal.
  ids.foreign = await stored({
    title: 'Checkout latency spike',
    minutes: 5,
    t: bobTenant,
    company: bp.company,
    application: bp.commerceApp,
    by: ids.bob,
  });

  // Two occurrences with one title through the API, each with its own remediation change record.
  for (const [key, summary] of [
    ['twinA', 'Raise the pool to 50'],
    ['twinB', 'Roll back release 41'],
  ] as const) {
    const s = SignalIntake.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/signals`,
            {
              kind: 'incident',
              severity: 'high',
              title: 'Payments 5xx',
              applicationId: p.commerceApp,
            },
            h(),
          )
          .expect(201)
      ).body,
    ).signal;
    ids[key] = s.id;
    ids[`${key}Change`] = ChangeRecord.parse(
      (
        await alice
          .post(
            `/v1/tasks/${s.taskId}/change-records`,
            { summary, rollbackPlan: 'Revert', risk: 'low', verificationPlan: 'Watch 5xx' },
            h(),
          )
          .expect(201)
      ).body,
    ).id;
  }
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('signal finder (ADR-0149)', () => {
  it('finds an occurrence older than 200 newer signals, by paging, filter or exact id', async () => {
    const found = await all({ q: 'Checkout latency', limit: '25' });
    expect(found).toHaveLength(206);
    expect(new Set(found.map((r) => r.id)).size).toBe(206);
    // Newest first; the original occurrence comes last.
    expect(found.at(-1)!.id).toBe(ids.old);
    expect(found.some((r) => r.id === ids.foreign)).toBe(false);
    // Status applies before limiting: it is the only closed one.
    const closed = await ok(alice, { q: 'Checkout latency', status: 'closed' });
    expect(closed.items.map((r) => r.id)).toEqual([ids.old]);
    const exact = await ok(alice, { q: ids.old });
    expect(exact.items).toHaveLength(1);
    expect(exact.items[0]).toMatchObject({
      kind: 'signal',
      id: ids.old,
      title: 'Checkout latency spike',
      match: 'exact',
      identifier: 'id',
      context: { companyId: p.company, applicationId: p.commerceApp },
      signal: { status: 'closed', kind: 'alert', severity: 'medium' },
    });
    // Ranking: the exact title before prefix matches.
    const ranked = await ok(alice, { q: 'checkout latency spike', limit: '2' });
    expect(ranked.items.every((r) => r.match === 'exact')).toBe(true);
  });

  it('two occurrences with one title each open their own change records', async () => {
    const twins = await ok(alice, { q: 'Payments 5xx' });
    expect(twins.items.map((r) => r.id).sort()).toEqual([ids.twinA, ids.twinB].sort());
    for (const r of twins.items) {
      expect(r.signal).toMatchObject({ changeRecordCount: 1, kind: 'incident' });
      expect(r.signal!.taskId).not.toBeNull();
    }
    for (const key of ['twinA', 'twinB'] as const) {
      const d = SignalDetail.parse(
        (await alice.get(`/v1/signals/${ids[key]}`, h()).expect(200)).body,
      );
      expect(d.changeRecords.map((c) => c.id)).toEqual([ids[`${key}Change`]]);
    }
  });

  it('breaks tied received times by id, each exactly once across pages', async () => {
    const pages = await all({ q: 'Tied alarm', limit: '1' });
    expect(JSON.stringify(pages.map((r) => r.id))).toBe(ids.tied);
  });

  it('treats search metacharacters literally', async () => {
    const r = await ok(alice, { q: '100%_full \\' });
    expect(r.items.map((i) => i.id)).toEqual([ids.meta]);
    expect(r.items[0]!.title).toBe('Queue 100%_full \\ backlog');
    // As a pattern '%_' matches every title; literally only the one containing it.
    expect((await ok(alice, { q: '%_' })).items.map((i) => i.id)).toEqual([ids.meta]);
  });

  it('finds an unassigned signal without attributing it to an application', async () => {
    const r = await ok(alice, { q: 'Mystery' });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({
      id: ids.unassigned,
      context: {
        companyId: p2.company,
        applicationId: null,
        applicationName: null,
        projectId: null,
      },
      signal: { taskId: null, severity: 'critical' },
    });
    // Filters alone (company + severity) list it too; another company does not.
    const listed = await ok(alice, { companyId: p2.company, severity: 'critical' });
    expect(listed.items.map((i) => i.id)).toEqual([ids.unassigned]);
    expect(listed.items[0]!.match).toBe('state');
    expect((await ok(alice, { q: 'Mystery', companyId: p.company })).items).toEqual([]);
  });

  it('keeps a closed occurrence and its recurrence independently addressable', async () => {
    const r = await ok(alice, { q: 'Disk pressure' });
    const byId = new Map(r.items.map((i) => [i.id, i]));
    expect(byId.get(ids.recurrence)!.signal).toMatchObject({
      status: 'open',
      previousSignalId: ids.prior,
      recurredAsId: null,
    });
    expect(byId.get(ids.prior)!.signal).toMatchObject({
      status: 'closed',
      previousSignalId: null,
      recurredAsId: ids.recurrence,
    });
    const prior = SignalDetail.parse(
      (await alice.get(`/v1/signals/${ids.prior}`, h()).expect(200)).body,
    );
    expect(prior.recurredAsId).toBe(ids.recurrence);
    const next = SignalDetail.parse(
      (await alice.get(`/v1/signals/${ids.recurrence}`, h()).expect(200)).body,
    );
    expect(next.signal.previousSignalId).toBe(ids.prior);
    expect(next.recurredAsId).toBeNull();
  });

  it('binds the cursor to the filters and the reader', async () => {
    const first = await ok(alice, { q: 'Checkout latency', status: 'open', limit: '5' });
    expect(first.nextCursor).not.toBeNull();
    const cursor = first.nextCursor!;
    // The same search continues.
    await find(alice, { q: 'Checkout latency', status: 'open', limit: '5', cursor }).expect(200);
    // A changed filter, text or reader refuses it.
    for (const q of [
      { q: 'Checkout latency', status: 'closed', limit: '5', cursor },
      { q: 'Checkout latency', status: 'open', severity: 'medium', limit: '5', cursor },
      { q: 'Checkout', status: 'open', limit: '5', cursor },
    ]) {
      const r = await find(alice, q).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
    const other = await find(carol, { q: 'Checkout latency', status: 'open', limit: '5', cursor });
    expect(other.status).toBe(400);
    expect(other.body.code).toBe('invalid_cursor');
  });

  it('never returns another tenant’s signal, even by exact id', async () => {
    expect((await ok(alice, { q: ids.foreign })).items).toEqual([]);
    expect((await ok(bob, { q: ids.old }, bobTenant)).items).toEqual([]);
    // The mixed search neither.
    const mixed = SearchPage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/search?q=${ids.foreign}`)
          .expect(200)
      ).body,
    );
    expect(mixed.items).toEqual([]);
    // Another tenant's company is not found; nor is a tenant the reader is not a member of.
    await find(alice, { q: 'Checkout' }, bobTenant).expect(404);
    const foreignCompany = (
      await db.su.query<{ company_id: string }>('SELECT company_id FROM signals WHERE id = $1', [
        ids.foreign,
      ])
    ).rows[0]!.company_id;
    await find(alice, { q: 'Checkout', companyId: foreignCompany }).expect(404);
  });

  it('validates the query and lets an auditor read', async () => {
    await find(alice, { q: 'x' }).expect(400);
    await find(alice, {}).expect(400);
    await find(alice, { q: 'Disk', status: 'pending' }).expect(400);
    await find(alice, { q: 'Disk', limit: '26' }).expect(400);
    expect((await ok(carol, { q: 'Disk pressure' })).items).toHaveLength(2);
  });
});

describe('the signal kind of the tenant search (ADR-0149)', () => {
  it('finds a signal by exact id in the mixed search and by title only with kind=signal', async () => {
    const byId = SearchPage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/search?q=${ids.unassigned}`)
          .expect(200)
      ).body,
    );
    expect(byId.items.map((i) => [i.kind, i.id, i.identifier])).toEqual([
      ['signal', ids.unassigned, 'id'],
    ]);
    const mixed = SearchPage.parse(
      (await alice.at(native.publicUrl).get(`/v1/tenants/${tenant}/search?q=Mystery`).expect(200))
        .body,
    );
    expect(mixed.items.some((i) => i.kind === 'signal')).toBe(false);
    const kind = SearchPage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/search?q=Payments&kind=signal`)
          .expect(200)
      ).body,
    );
    expect(kind.items.map((i) => i.id).sort()).toEqual([ids.twinA, ids.twinB].sort());
    // Other kinds carry no signal block.
    const company = SearchPage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/search?q=${p.company}`)
          .expect(200)
      ).body,
    );
    expect(company.items[0]!.signal).toBeNull();
  });
});
