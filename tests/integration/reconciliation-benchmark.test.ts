import { runNativeJob, startRustApi, type RustTestApi } from '../support/native-api.js';
import { renameSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DriftFindingList, Repository } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';
import { gitRoot, type GitRoot } from '../support/git.js';

/**
 * NFR-014 benchmark: reconciliation finds every intentionally introduced piece of stale metadata
 * and nothing else. Offline and deterministic: real git repositories read by the local git
 * adapter (ADR-0037), real PostgreSQL, Keycloak tokens, and the scheduled path (the tenant's
 * service principal).
 *
 * Catalog: N = 20 interfaces, each with its contract in a source file and one published version;
 * 6 repositories; 8 consumer dependencies. Introduced:
 * - 5 contract files changed in source after publication            → api_spec_drift
 * - 3 versions retired (their provider applications) with consumers → stale_dependency
 * - 1 version itself retired (CAP-015 lifecycle) with a consumer      → stale_dependency
 * - 2 repositories aged: last observed 30 days ago and no longer readable → stale_repository
 * Everything else (15 interfaces, one of them only reformatted in source, 4 live dependencies,
 * 4 healthy repositories) must stay clean.
 */
const N = 20;
let db: TestDatabase;
let api: RustTestApi;
let repos: GitRoot;
let alice: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
const iface: string[] = [];
const version: string[] = [];
const repo: Record<string, string> = {};
const edges: string[] = [];
const legacyApps: string[] = [];
const spec = (n: number, title = `Service ${n}`) => {
  const c = ordersV1() as { info: { title: string } };
  c.info.title = title;
  return JSON.stringify(c, null, 2);
};
const path = (n: number) => `apis/service-${n}.openapi.json`;
/** Repository holding interface n's contract: aged repositories hold 14 and 15. */
const repoOf = (n: number) => (n === 14 ? 'aged-0' : n === 15 ? 'aged-1' : `svc-${n % 4}`);
const id = async (r: Promise<{ status: number; body: { id: string } }>, status = 201) => {
  const res = await r;
  if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id;
};

beforeAll(async () => {
  db = await createTestDatabase();
  repos = gitRoot();
  const names = ['svc-0', 'svc-1', 'svc-2', 'svc-3', 'aged-0', 'aged-1'];
  for (const name of names) {
    const files: Record<string, string> = {};
    for (let n = 0; n < N; n++) if (repoOf(n) === name) files[path(n)] = spec(n);
    repos.create('acme', name, files);
  }
  api = await startRustApi(db, { env: { LOCAL_GIT_ROOT: repos.root } });
  alice = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'nfr014');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const product = await id(
    alice.post(`/v1/companies/${p.company}/products`, { slug: 'legacy', name: 'Legacy' }, h),
  );
  for (let k = 0; k < 3; k++)
    legacyApps.push(
      await id(
        alice.post(
          `/v1/companies/${p.company}/applications`,
          {
            slug: `legacy-${k}`,
            name: `Legacy ${k}`,
            productId: product,
            owningProjectId: p.commerceProject,
            lifecycleState: 'live',
          },
          h,
        ),
      ),
    );
  for (const name of names) {
    const r = Repository.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.commerceApp}/repositories`,
            { url: repos.url('acme', name) },
            h,
          )
          .expect(201)
      ).body,
    );
    await alice.post(`/v1/repositories/${r.id}/verify`, {}, h).expect(200);
    repo[name] = r.id;
  }
  // Interfaces 17, 18, 19 belong to the three legacy applications; the rest to Commerce.
  for (let n = 0; n < N; n++) {
    const app = n >= 17 ? legacyApps[n - 17]! : p.commerceApp;
    iface.push(
      await id(
        alice.post(
          `/v1/applications/${app}/interfaces`,
          { slug: `svc-${n}-api`, name: `Svc ${n}` },
          h,
        ),
      ),
    );
    await alice
      .patch(
        `/v1/interfaces/${iface[n]}`,
        { sourceRepositoryId: repo[repoOf(n)], sourcePath: path(n) },
        h,
      )
      .expect(200);
    version.push(
      await id(
        alice.post(
          `/v1/interfaces/${iface[n]}/versions`,
          {
            semanticVersion: '1.0.0',
            environments: ['staging'],
            contract: JSON.parse(spec(n)) as Record<string, unknown>,
          },
          h,
        ),
      ),
    );
  }
  // Consumers: Analytics depends on 5 live interfaces (5..9) and on the 3 legacy ones.
  for (const n of [5, 6, 7, 8, 9, 17, 18, 19])
    edges[n] = await id(
      alice.post(
        `/v1/applications/${p.analyticsApp}/dependencies`,
        { interfaceVersionId: version[n], environment: 'staging' },
        h,
      ),
    );
  await alice
    .put(
      `/v1/companies/${p.company}/reconciliation-schedule`,
      { intervalMinutes: 15, enabled: true },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
  repos?.remove();
});

const runScheduled = async () => {
  await db.su.query(
    `UPDATE reconciliation_schedules SET next_run_at = now() - interval '1 second' WHERE company_id = $1`,
    [p.company],
  );
  const pass = await runNativeJob(db.runtimeUrl, ['run-job', 'reconciliation'], {
    ...api.nativeEnv,
    ALLOW_LOCAL_GIT_REPOSITORIES: 'true',
  });
  expect(pass).toMatchObject({ claimed: 1, ran: 1, failed: 0 });
};
const openFindings = async () =>
  DriftFindingList.parse(
    (await alice.get(`/v1/companies/${p.company}/drift-findings?limit=200`, h).expect(200)).body,
  ).items.map((f) => `${f.kind}:${f.subjectId}`);

describe('NFR-014: drift detection precision and recall', () => {
  it('reports nothing on a clean catalog', async () => {
    await runScheduled();
    expect(await openFindings()).toEqual([]);
  });

  it('detects 100% of the introduced stale metadata with 0 false positives', async () => {
    const expected = new Set<string>();
    // 5 contract files changed in source.
    for (const n of [0, 1, 2, 3, 4]) {
      repos.commit('acme', repoOf(n), { [path(n)]: spec(n, `Service ${n} (changed in source)`) });
      expected.add(`api_spec_drift:${iface[n]}`);
    }
    // 3 versions with consumers retired (their provider applications).
    for (const [k, app] of legacyApps.entries()) {
      const cur = (await alice.get(`/v1/applications/${app}`, h).expect(200)).body.application as {
        version: number;
      };
      await alice
        .patch(
          `/v1/applications/${app}`,
          { lifecycleState: 'retired' },
          { ...h, 'If-Match': `"${cur.version}"` },
        )
        .expect(200);
      expected.add(`stale_dependency:${edges[17 + k]}`);
    }
    // 1 version retired on its own (deprecated, then retired) while its application stays live.
    // Arranged directly: the API would require the consumer to migrate or an exception first.
    await db.su.query(
      `UPDATE interface_versions SET lifecycle = 'deprecated', deprecated_at = now(), sunset_date = '2030-01-01' WHERE id = $1`,
      [version[5]],
    );
    await db.su.query(
      `UPDATE interface_versions SET lifecycle = 'retired', retired_at = now() WHERE id = $1`,
      [version[5]],
    );
    expected.add(`stale_dependency:${edges[5]}`);
    // Negative control: a formatting-only edit (reindented, keys reordered) is the same contract.
    const reformatted = JSON.parse(spec(10)) as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(reformatted).reverse());
    repos.commit('acme', repoOf(10), { [path(10)]: JSON.stringify(reordered, null, 4) });
    // 2 repositories aged: last observation 30 days ago, and the source is gone.
    for (const name of ['aged-0', 'aged-1']) {
      await db.su.query(
        `UPDATE repositories SET observed_at = now() - interval '30 days' WHERE id = $1`,
        [repo[name]],
      );
      renameSync(`${repos.root}/acme/${name}`, `${repos.root}/acme/${name}-moved`);
      expected.add(`stale_repository:${repo[name]}`);
    }

    await runScheduled();
    const detected = new Set(await openFindings());
    const tp = [...detected].filter((d) => expected.has(d)).length;
    const fp = [...detected].filter((d) => !expected.has(d));
    const fn = [...expected].filter((d) => !detected.has(d));
    const precision = detected.size ? tp / detected.size : 1;
    const recall = tp / expected.size;
    console.log(
      `NFR-014 reconciliation benchmark: N=${N} interfaces, ${expected.size} introduced, ` +
        `${detected.size} detected, TP=${tp} FP=${fp.length} FN=${fn.length}, ` +
        `precision=${precision.toFixed(3)} recall=${recall.toFixed(3)}`,
    );
    expect(fn).toEqual([]);
    expect(fp).toEqual([]);
    expect(precision).toBe(1);
    expect(recall).toBe(1);
    // Nothing in the catalog was rewritten: still one version per interface, sources unchanged.
    const versions = await db.su.query(
      `SELECT count(*)::int AS n FROM interface_versions WHERE interface_id = ANY($1)`,
      [iface],
    );
    expect(versions.rows[0].n).toBe(N);
  });
});
