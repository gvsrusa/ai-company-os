import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0130: the tenant search finds a task by the words of its current acceptance criteria or
 * description, after every title match, once per task, labelling the matching field with a
 * plain-text excerpt. Tenant and project scope apply before ranking and the per-kind cap; LIKE
 * metacharacters are literal; an edit away from the phrase removes the hit. Real Keycloak users,
 * real PostgreSQL + RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};
const PHRASE = 'refund ledger reconciles nightly';

const search = (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  c
    .at(native.publicUrl)
    .get(`/v1/tenants/${t}/search?${new URLSearchParams({ q, limit: '25', ...extra })}`);
const ok = async (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  SearchPage.parse((await search(c, q, extra, t).expect(200)).body);
const tasks = (page: SearchPage) => page.items.filter((i) => i.kind === 'task');

async function task(
  who: ApiClient,
  t: string,
  project: string,
  body: { title: string; description?: string; acceptanceCriteria?: string[] },
) {
  return Task.parse(
    (await who.post(`/v1/projects/${project}/tasks`, body, { 'X-Tenant-Id': t }).expect(201)).body,
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'criteria-search');
  bobTenant = await createTenant(bob, 'criteria-search-other');
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant, 'other');

  // The phrase lives only in the third criterion.
  ids.third = (
    await task(alice, tenant, p.commerceProject, {
      title: 'Close the books',
      description: 'Month-end work for finance.',
      acceptanceCriteria: ['Totals match the bank', 'Exports are CSV', `The ${PHRASE} at 02:00`],
    })
  ).id;
  // Two criteria match: one result, naming the first.
  ids.twice = (
    await task(alice, tenant, p.commerceProject, {
      title: 'Audit trail',
      acceptanceCriteria: [
        'Every change is logged',
        'Payout drift alarm fires',
        'Drift alarm pages',
      ],
    })
  ).id;
  // The same words in the description only.
  ids.described = (
    await task(alice, tenant, p.commerceProject, {
      title: 'Treasury report',
      description: `${'Context. '.repeat(40)}The payout drift alarm must page the on-call person within five minutes of detection.${' More.'.repeat(40)}`,
    })
  ).id;
  // An exact title match on the same words outranks both.
  ids.titled = (await task(alice, tenant, p.analyticsProject, { title: 'Payout drift alarm' })).id;
  // Literal wildcards and markup in criteria.
  ids.wild = (
    await task(alice, tenant, p.commerceProject, {
      title: 'Discount rules',
      acceptanceCriteria: ['Discounts cap at 100% of the line', 'Codes like A_B are accepted'],
    })
  ).id;
  ids.markup = (
    await task(alice, tenant, p.commerceProject, {
      title: 'Receipt rendering',
      acceptanceCriteria: ['<script>alert("x")</script> shows as text in the receipt'],
    })
  ).id;
  // The identical phrase in another tenant.
  ids.other = (
    await task(bob, bobTenant, bp.commerceProject, {
      title: 'Their books',
      acceptanceCriteria: [`The ${PHRASE} too`],
    })
  ).id;
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('finding a task by its acceptance criteria and description (ADR-0130)', () => {
  it('finds a task by words only its third criterion holds, labelled with that criterion', async () => {
    const found = tasks(await ok(alice, 'ledger reconciles'));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: ids.third,
      title: 'Close the books',
      match: 'criterion',
      identifier: null,
      taskMatch: {
        field: 'acceptance_criterion',
        criterion: 3,
        excerpt: `The ${PHRASE} at 02:00`,
      },
      context: { projectId: p.commerceProject },
    });
    // The other tenant's identical phrase is never seen, and theirs only by them.
    expect((await ok(bob, 'ledger reconciles', {}, bobTenant)).items.map((i) => i.id)).toEqual([
      ids.other,
    ]);
  });

  it('ranks an exact title first, then a criterion, then a description; two criteria yield one result', async () => {
    const found = tasks(await ok(alice, 'drift alarm'));
    expect(found.map((i) => [i.id, i.match])).toEqual([
      [ids.titled, 'contains'],
      [ids.twice, 'criterion'],
      [ids.described, 'description'],
    ]);
    const exact = tasks(await ok(alice, 'payout drift alarm'));
    expect(exact.map((i) => [i.id, i.match])).toEqual([
      [ids.titled, 'exact'],
      [ids.twice, 'criterion'],
      [ids.described, 'description'],
    ]);
    expect(exact[0]!.taskMatch).toBeNull();
    expect(exact[1]!.taskMatch).toEqual({
      field: 'acceptance_criterion',
      criterion: 2,
      excerpt: 'Payout drift alarm fires',
    });
    const d = exact[2]!.taskMatch!;
    expect(d).toMatchObject({ field: 'description', criterion: null });
    // A short window around the match, cut with an ellipsis on both sides.
    expect(d.excerpt.length).toBeLessThanOrEqual(162);
    expect(d.excerpt).toMatch(/^….*payout drift alarm must page.*…$/i);
    // Searching the kind alone ranks and pages the same way.
    const page = SearchPage.parse(
      (await search(alice, 'payout drift alarm', { kind: 'task' }).expect(200)).body,
    );
    expect(page.items.map((i) => i.id)).toEqual([ids.titled, ids.twice, ids.described]);
  });

  it('an exact identifier still finds the task by id only', async () => {
    const found = (await ok(alice, ids.third)).items;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: ids.third,
      match: 'exact',
      identifier: 'id',
      taskMatch: null,
    });
  });

  it('keeps to the project before the per-kind cap', async () => {
    // Six more tasks in Commerce match by criterion; tenant-wide the cap of 5 leaves Analytics'
    // older one out, scoped to Analytics it is found.
    const analytics = (
      await task(alice, tenant, p.analyticsProject, {
        title: 'Cap check analytics',
        acceptanceCriteria: ['Mentions the zebra crossing'],
      })
    ).id;
    await db.su.query(`UPDATE tasks SET updated_at = now() - interval '1 day' WHERE id = $1`, [
      analytics,
    ]);
    for (let i = 0; i < 6; i++)
      await task(alice, tenant, p.commerceProject, {
        title: `Cap check ${i}`,
        acceptanceCriteria: ['The zebra crossing is drawn'],
      });
    const wide = tasks(await ok(alice, 'zebra crossing'));
    expect(wide).toHaveLength(5);
    expect(wide.map((i) => i.id)).not.toContain(analytics);
    const scoped = tasks(await ok(alice, 'zebra crossing', { projectId: p.analyticsProject }));
    expect(scoped.map((i) => i.id)).toEqual([analytics]);
    expect(scoped[0]!.taskMatch).toMatchObject({ field: 'acceptance_criterion', criterion: 1 });
  });

  it('treats LIKE wildcards literally and returns markup as plain text', async () => {
    expect(tasks(await ok(alice, '100%')).map((i) => i.id)).toEqual([ids.wild]);
    expect(tasks(await ok(alice, 'A_B')).map((i) => i.id)).toEqual([ids.wild]);
    // `%` and `_` alone match nothing they do not literally contain.
    expect(tasks(await ok(alice, '%%'))).toEqual([]);
    expect(tasks(await ok(alice, '__'))).toEqual([]);
    const [m] = tasks(await ok(alice, '<script>'));
    expect(m).toMatchObject({
      id: ids.markup,
      taskMatch: {
        field: 'acceptance_criterion',
        excerpt: '<script>alert("x")</script> shows as text in the receipt',
      },
    });
  });

  it('reads the current version: editing the phrase away removes the hit', async () => {
    const t = (
      await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [ids.third])
    ).rows[0]!;
    await alice
      .patch(
        `/v1/tasks/${ids.third}`,
        { acceptanceCriteria: ['Totals match the bank', 'Exports are CSV', 'Runs at 02:00'] },
        { 'X-Tenant-Id': tenant, 'If-Match': `"${t.version}"` },
      )
      .expect(200);
    expect(tasks(await ok(alice, 'ledger reconciles'))).toEqual([]);
    // The new words are found instead.
    expect(tasks(await ok(alice, 'Runs at 02:00')).map((i) => i.id)).toEqual([ids.third]);
  });
});
