import { renameSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Application,
  DriftFinding,
  DriftFindingList,
  Interface,
  InvitationCreated,
  OperationsSummary,
  ReconciliationResult,
  ReconciliationRunList,
  ReconciliationSchedule,
  Repository,
} from '@aicos/contracts';
import { ACTIONS, can, SERVICE_ACTIONS } from '@aicos/authz';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';
import { gitRoot, type GitRoot } from '../support/git.js';
import { ReconciliationScheduler } from '../../apps/api/src/operations/reconciliation.scheduler.js';

/**
 * Scheduled reconciliation and drift detection (INT-011, LIF-010; ADR-0037), end to end over
 * real PostgreSQL with RLS, Keycloak tokens and real git repositories read by the local git
 * adapter:
 *
 * - a company schedule (interval >= 15 minutes, If-Match) is claimed with a lease and run by the
 *   tenant's service principal, audited as `service`; concurrent passes never run it twice;
 * - the contract in source is compared with the latest published version; a change is an
 *   `api_spec_drift` finding and the interface's API-spec knowledge becomes stale; catalog data
 *   is never rewritten;
 * - dependencies on retired versions (or a retired application's) are `stale_dependency`, approved grants
 *   without a recorded version are `consumer_missing_version`;
 * - people resolve findings (If-Match, terminal); a resolved discrepancy is not raised again;
 * - every new route is tenant-isolated (404) and role-checked (403).
 */
let db: TestDatabase;
let api: TestApi;
let off: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let rustDave: ApiClient;
let rustBob: ApiClient;
let repos: GitRoot;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let repo: ReturnType<typeof Repository.parse>;
let servicePrincipal: string;
const SPEC = 'specs/orders.openapi.json';
const ifm = (v: number | string, headers = h) => ({ ...headers, 'If-Match': `"${v}"` });
const scheduler = () => api.app.get(ReconciliationScheduler);
const due = (company: string) =>
  db.su.query(
    `UPDATE reconciliation_schedules SET next_run_at = now() - interval '1 second' WHERE company_id = $1`,
    [company],
  );
const findings = async (who = rustAlice, query = '') =>
  DriftFindingList.parse(
    (await who.get(`/v1/companies/${p.company}/drift-findings${query}`, h).expect(200)).body,
  ).items;
const changedSpec = (title: string) => {
  const c = ordersV1() as { info: { title: string } };
  c.info.title = title;
  return JSON.stringify(c, null, 2);
};

beforeAll(async () => {
  db = await createTestDatabase();
  repos = gitRoot();
  native = await startNative(db.runtimeUrl, {
    LOCAL_GIT_ROOT: repos.root,
    ALLOW_LOCAL_GIT_REPOSITORIES: 'true',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  rustDave = client(native.publicUrl, 'dave@alpha.test');
  rustBob = client(native.publicUrl, 'bob@beta.test');
  repos.create('acme', 'orders', { [SPEC]: JSON.stringify(ordersV1(), null, 2) });
  api = await startApi(db, { env: { LOCAL_GIT_ROOT: repos.root } });
  off = await startApi(db, {
    env: { LOCAL_GIT_ROOT: repos.root, ALLOW_LOCAL_GIT_REPOSITORIES: 'false' },
  });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'recon-sched');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const btenant = await createTenant(bob, 'recon-sched-b');
  bp = await seedPortfolio(bob, btenant, 'beta');
  bh = { 'X-Tenant-Id': btenant };
}, 90_000);
afterAll(async () => {
  await stopNative(native?.child);
  await off?.close();
  await api?.close();
  await db?.drop();
  repos?.remove();
});

describe('local git repositories (ADR-0037)', () => {
  it('registers only file://<LOCAL_GIT_ROOT>/<owner>/<name>, and only where the deployment allows it', async () => {
    const offAlice = await off.as('alice@alpha.test');
    const r = await offAlice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: repos.url('acme', 'orders') },
        h,
      )
      .expect(400);
    expect(r.body.detail).toMatch(/disabled/);
    for (const url of [
      'file:///etc/passwd',
      `file://${repos.root}/acme`,
      `file://${repos.root}/a/b/c`,
    ])
      await alice.post(`/v1/applications/${p.commerceApp}/repositories`, { url }, h).expect(400);
    repo = Repository.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.commerceApp}/repositories`,
            { url: repos.url('acme', 'orders') },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(repo).toMatchObject({ provider: 'local_git', verificationStatus: 'unverified' });
    // A local repository is verified without a connection; a connection id is refused.
    await alice
      .post(`/v1/repositories/${repo.id}/verify`, { connectionId: p.company }, h)
      .expect(400);
    repo = Repository.parse(
      (await alice.post(`/v1/repositories/${repo.id}/verify`, {}, h).expect(200)).body,
    );
    expect(repo).toMatchObject({
      verificationStatus: 'verified',
      sourceSystem: 'local_git',
      defaultBranch: 'main',
    });
    await bob.post(`/v1/repositories/${repo.id}/verify`, {}, bh).expect(404);
  });

  it('records where an interface contract lives (PATCH, catalog.write, same company)', async () => {
    const body = { sourceRepositoryId: repo.id, sourcePath: SPEC };
    await bob.patch(`/v1/interfaces/${p.ordersInterface}`, body, bh).expect(404);
    await bob.patch(`/v1/interfaces/${bp.ordersInterface}`, body, bh).expect(404); // not bob's repo
    await alice
      .patch(`/v1/interfaces/${p.ordersInterface}`, { ...body, sourcePath: '../etc/passwd' }, h)
      .expect(400);
    await alice
      .patch(
        `/v1/interfaces/${p.ordersInterface}`,
        { sourceRepositoryId: repo.id, sourcePath: null },
        h,
      )
      .expect(400);
    const yaml = await alice
      .patch(`/v1/interfaces/${p.ordersInterface}`, { ...body, sourcePath: 'specs/orders.yaml' }, h)
      .expect(400);
    expect(JSON.stringify(yaml.body)).toMatch(/YAML sources are not supported/);
    const i = Interface.parse(
      (await dave.patch(`/v1/interfaces/${p.ordersInterface}`, body, h).expect(200)).body,
    );
    expect(i).toMatchObject(body);
  });
});

describe('reconciliation schedule', () => {
  it('is configured with If-Match ("0" to create), interval >= 15 minutes, by integration managers', async () => {
    const s0 = ReconciliationSchedule.parse(
      (await rustAlice.get(`/v1/companies/${p.company}/reconciliation-schedule`, h).expect(200))
        .body,
    );
    expect(s0).toMatchObject({ configured: false, version: 0, enabled: false });
    const body = { intervalMinutes: 15, enabled: true };
    await rustAlice.put(`/v1/companies/${p.company}/reconciliation-schedule`, body, h).expect(428);
    await rustAlice
      .put(
        `/v1/companies/${p.company}/reconciliation-schedule`,
        { ...body, intervalMinutes: 14 },
        ifm(0),
      )
      .expect(400);
    await rustDave
      .put(`/v1/companies/${p.company}/reconciliation-schedule`, body, ifm(0))
      .expect(403);
    await rustBob
      .put(`/v1/companies/${p.company}/reconciliation-schedule`, body, ifm(0, bh))
      .expect(404);
    await rustBob.get(`/v1/companies/${p.company}/reconciliation-schedule`, bh).expect(404);
    const url = `/v1/companies/${p.company}/reconciliation-schedule`;
    const writers = await Promise.all([
      rustAlice.put(url, body, ifm(0)),
      alice.put(url, body, ifm(0)),
    ]);
    expect(writers.map((r) => r.status).sort()).toEqual([200, 412]);
    const s1 = ReconciliationSchedule.parse(writers.find((r) => r.status === 200)!.body);
    const [left, right] = await Promise.all([
      alice.get(url, h).expect(200),
      rustAlice.get(url, h).expect(200),
    ]);
    expect(right.text).toBe(left.text);
    expect(right.headers.etag).toBe(left.headers.etag);
    expect(s1).toMatchObject({ configured: true, version: 1, intervalMinutes: 15, enabled: true });
    await rustAlice
      .put(`/v1/companies/${p.company}/reconciliation-schedule`, body, ifm(0))
      .expect(412);
  });

  it('preserves the interval on a disabled schedule and exposes the first due time when re-enabled', async () => {
    const url = `/v1/companies/${bp.company}/reconciliation-schedule`;
    const initial = await rustBob
      .put(url, { intervalMinutes: 90, enabled: false }, ifm(0, bh))
      .expect(200);
    expect(initial.body).toMatchObject({
      enabled: false,
      configured: true,
      nextRunAt: null,
      version: 1,
    });
    const enabled = await rustBob
      .put(url, { intervalMinutes: 30, enabled: true }, ifm(1, bh))
      .expect(200);
    expect(enabled.body).toMatchObject({ enabled: true, intervalMinutes: 30, version: 2 });
    expect(Date.parse(enabled.body.nextRunAt)).toBeLessThanOrEqual(Date.now() + 1000);
    const read = await bob.get(url, bh).expect(200);
    expect(read.body).toEqual(enabled.body);
    await rustBob.put(url, { intervalMinutes: 30, enabled: false }, ifm(2, bh)).expect(200);
  });

  it('runs as the tenant service principal, audited as service, never twice concurrently', async () => {
    // Two concurrent passes: the lease lets exactly one of them run the schedule.
    const [a, b] = await Promise.all([scheduler().runOnce(), scheduler().runOnce()]);
    expect(a.claimed + b.claimed).toBe(1);
    expect(a.ran + b.ran).toBe(1);
    const runs = ReconciliationRunList.parse(
      (await rustDave.get(`/v1/companies/${p.company}/reconciliation-runs`, h).expect(200)).body,
    ).items;
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run).toMatchObject({ trigger: 'schedule', actorType: 'service', status: 'succeeded' });
    const u = await db.su.query(
      `SELECT u.kind, u.oidc_issuer, u.oidc_subject, m.role FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.id = $1`,
      [run.actorId],
    );
    // The principal has no OIDC identity (it can never log in) and only the service role.
    expect(u.rows).toEqual([
      { kind: 'service', oidc_issuer: null, oidc_subject: null, role: 'service' },
    ]);
    servicePrincipal = run.actorId;
    expect(ACTIONS.filter((x) => can('service', x))).toEqual([...SERVICE_ACTIONS]);
    expect(can('service', 'integration.reconcile')).toBe(true);
    expect(can('service', 'catalog.write')).toBe(false);
    const audits = await db.su.query(
      `SELECT actor_type, actor_id FROM audit_events WHERE action = 'reconciliation.ran' AND resource_id = $1`,
      [p.company],
    );
    expect(audits.rows).toEqual([{ actor_type: 'service', actor_id: servicePrincipal }]);
    // The source still matches the published version: nothing to report.
    expect(await findings()).toEqual([]);
    expect(run.counts).toMatchObject({ drift: { interfacesChecked: 1, detected: 0 } });
    // The claim is released and the next run is one interval later.
    const s = await db.su.query(
      `SELECT claim_token, next_run_at > now() + interval '14 minutes' AS later, last_run_at IS NOT NULL AS ran FROM reconciliation_schedules WHERE company_id = $1`,
      [p.company],
    );
    expect(s.rows[0]).toEqual({ claim_token: null, later: true, ran: true });
    // Not due: nothing is claimed.
    expect((await scheduler().runOnce()).claimed).toBe(0);
  });
});

describe('drift detection', () => {
  let finding: ReturnType<typeof DriftFinding.parse>;

  it('reports a changed contract in source, marks its knowledge stale and rewrites nothing', async () => {
    const before = await db.su.query(
      `SELECT (SELECT count(*)::int FROM interface_versions WHERE interface_id = $1) AS versions,
              (SELECT row_to_json(i)::text FROM interfaces i WHERE id = $1) AS iface`,
      [p.ordersInterface],
    );
    const facts = await db.su.query(
      `SELECT id FROM knowledge_items WHERE source_type = 'api_spec' AND status = 'current' AND origin_interface_version_id = $1`,
      [p.ordersV1],
    );
    expect(facts.rows.length).toBeGreaterThan(0);
    // A restricted fact is invisible to the service role: it stays current and is counted.
    const restricted = await db.su.query<{ id: string }>(
      `INSERT INTO knowledge_items (tenant_id, company_id, scope_type, scope_id, kind, title, body, source_type, classification, origin_interface_version_id, author_type, author_id)
       SELECT tenant_id, company_id, 'application', application_id, 'fact', 'Orders internals', 'restricted notes', 'api_spec', 'restricted', id, 'human', published_by
         FROM interface_versions WHERE id = $1 RETURNING id`,
      [p.ordersV1],
    );
    repos.commit('acme', 'orders', { [SPEC]: changedSpec('Orders (edited in source)') });
    await due(p.company);
    expect((await scheduler().runOnce()).ran).toBe(1);
    const lastRun = ReconciliationRunList.parse(
      (await alice.get(`/v1/companies/${p.company}/reconciliation-runs`, h).expect(200)).body,
    ).items[0]!;
    expect(lastRun.counts).toMatchObject({
      drift: { restrictedKnowledgeNotMarked: 1, interfacesTruncated: false },
    });
    expect(
      (
        await db.su.query(`SELECT status FROM knowledge_items WHERE id = $1`, [
          restricted.rows[0]!.id,
        ])
      ).rows[0].status,
    ).toBe('current');
    const open = await findings(dave);
    expect(open).toHaveLength(1);
    finding = open[0]!;
    expect(finding).toMatchObject({
      kind: 'api_spec_drift',
      subjectType: 'interface',
      subjectId: p.ordersInterface,
      detectedBy: servicePrincipal,
      resolvedAt: null,
      details: {
        reason: 'content_differs',
        path: SPEC,
        ref: 'main',
        publishedVersionId: p.ordersV1,
      },
    });
    const stale = await db.su.query(`SELECT status FROM knowledge_items WHERE id = ANY($1)`, [
      facts.rows.map((r) => r.id),
    ]);
    expect(stale.rows.every((r) => r.status === 'stale')).toBe(true);
    const audit = await db.su.query(
      `SELECT actor_type FROM audit_events WHERE action IN ('drift.detected','knowledge.marked_stale') ORDER BY action`,
    );
    expect(audit.rows).toEqual([{ actor_type: 'service' }, { actor_type: 'service' }]);
    const after = await db.su.query(
      `SELECT (SELECT count(*)::int FROM interface_versions WHERE interface_id = $1) AS versions,
              (SELECT row_to_json(i)::text FROM interfaces i WHERE id = $1) AS iface`,
      [p.ordersInterface],
    );
    expect(after.rows).toEqual(before.rows);
    const ops = OperationsSummary.parse(
      (await alice.get(`/v1/tenants/${h['X-Tenant-Id']}/operations`, h).expect(200)).body,
    );
    expect(ops.integrations.openDriftFindings).toBe(1);
  });

  it('keeps one open finding while the discrepancy persists (manual run as a person)', async () => {
    await rustDave.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(403);
    await rustBob.post(`/v1/companies/${p.company}/reconciliation`, undefined, bh).expect(404);
    const r = ReconciliationResult.parse(
      (await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200))
        .body,
    );
    expect(r.drift).toMatchObject({ interfacesChecked: 1, newFindings: 0, stillOpen: 1 });
    const runs = ReconciliationRunList.parse(
      (await alice.get(`/v1/companies/${p.company}/reconciliation-runs`, h).expect(200)).body,
    ).items;
    expect(runs[0]).toMatchObject({ id: r.runId, trigger: 'manual', actorType: 'human' });
    expect(await findings()).toHaveLength(1);
  });

  it('is resolved by a person with a reason (If-Match, terminal) and not raised again', async () => {
    const url = `/v1/drift-findings/${finding.id}/resolve`;
    const body = { reason: 'Source edit is a title change; publishing 1.0.1 next sprint.' };
    await rustDave.post(url, body, h).expect(428);
    await rustDave.post(url, body, ifm(finding.version + 1)).expect(412);
    await rustBob.post(url, body, ifm(finding.version, bh)).expect(404);
    await rustDave.post(url, { reason: '' }, ifm(finding.version)).expect(400);
    const resolved = DriftFinding.parse(
      (await rustDave.post(url, body, ifm(finding.version)).expect(200)).body,
    );
    expect(resolved).toMatchObject({ resolution: 'resolved', resolutionReason: body.reason });
    await rustDave.post(url, body, ifm(resolved.version)).expect(409);
    // The same discrepancy stays acknowledged ...
    await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200);
    expect(await findings()).toEqual([]);
    // ... a new change in source is a new finding.
    repos.commit('acme', 'orders', { [SPEC]: changedSpec('Orders (edited again)') });
    const concurrent = await Promise.all(
      [alice, rustAlice].map((user) =>
        user.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200),
      ),
    );
    const counts = concurrent.map((reply) => ReconciliationResult.parse(reply.body).drift);
    expect(counts.map((d) => d.newFindings).sort()).toEqual([0, 1]);
    expect(counts.map((d) => d.stillOpen).sort()).toEqual([0, 1]);
    const again = await findings();
    expect(again).toHaveLength(1);
    expect(again[0]!.id).not.toBe(finding.id);
    // Restoring the published contract resolves it as no longer detected.
    repos.commit('acme', 'orders', { [SPEC]: JSON.stringify(ordersV1()) });
    await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200);
    expect(await findings()).toEqual([]);
    const gone = (await findings(alice, '?status=resolved')).find((f) => f.id === again[0]!.id);
    expect(gone).toMatchObject({ resolution: 'no_longer_detected' });
  });

  it('closes an open finding when its interface can no longer be compared', async () => {
    repos.commit('acme', 'orders', { [SPEC]: changedSpec('Orders (edited a third time)') });
    await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200);
    const [open] = await findings();
    expect(open?.kind).toBe('api_spec_drift');
    await alice
      .patch(
        `/v1/interfaces/${p.ordersInterface}`,
        { sourceRepositoryId: null, sourcePath: null },
        h,
      )
      .expect(200);
    await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200);
    expect(await findings()).toEqual([]);
    const closed = (await findings(alice, '?status=resolved')).find((f) => f.id === open!.id);
    expect(closed).toMatchObject({ resolution: 'no_longer_detected' });
    expect(closed?.resolutionReason).toMatch(/no longer registered/);
    repos.commit('acme', 'orders', { [SPEC]: JSON.stringify(ordersV1()) });
    await alice
      .patch(
        `/v1/interfaces/${p.ordersInterface}`,
        { sourceRepositoryId: repo.id, sourcePath: SPEC },
        h,
      )
      .expect(200);
  });

  it('an acknowledgement covers one episode: a recurrence after recovery is raised again', async () => {
    repos.create('acme', 'spare', { 'README.md': 'spare' });
    const spare = Repository.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.commerceApp}/repositories`,
            { url: repos.url('acme', 'spare') },
            h,
          )
          .expect(201)
      ).body,
    );
    await alice.post(`/v1/repositories/${spare.id}/verify`, {}, h).expect(200);
    const dir = `${repos.root}/acme/spare`;
    const breakIt = async () => {
      renameSync(dir, `${dir}-gone`);
      await db.su.query(
        `UPDATE repositories SET observed_at = now() - interval '2 days' WHERE id = $1`,
        [spare.id],
      );
      await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200);
    };
    await breakIt();
    const first = (await findings(alice, '?kind=stale_repository'))[0]!;
    expect(first).toMatchObject({ subjectId: spare.id, details: { reason: 'unreachable' } });
    await alice
      .post(
        `/v1/drift-findings/${first.id}/resolve`,
        { reason: 'Archiving it' },
        ifm(first.version),
      )
      .expect(200);
    await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200);
    expect(await findings(alice, '?kind=stale_repository')).toEqual([]); // acknowledged
    // Recovery: readable again and re-verified; the next run sees it clean.
    renameSync(`${dir}-gone`, dir);
    await alice.post(`/v1/repositories/${spare.id}/verify`, {}, h).expect(200);
    await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200);
    // The same discrepancy again is a new episode and a new finding.
    await breakIt();
    const second = await findings(alice, '?kind=stale_repository');
    expect(second).toHaveLength(1);
    expect(second[0]!.id).not.toBe(first.id);
    // Leave it healthy for the next tests.
    renameSync(`${dir}-gone`, dir);
    await alice.post(`/v1/repositories/${spare.id}/verify`, {}, h).expect(200);
    await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200);
    expect(await findings()).toEqual([]);
  });

  it('reports dependencies on retired versions and grants without a recorded version', async () => {
    await dave
      .post(
        `/v1/applications/${p.analyticsApp}/dependencies`,
        { interfaceVersionId: p.ordersV1, environment: 'staging' },
        h,
      )
      .expect(201);
    const app = (await alice.get(`/v1/applications/${p.commerceApp}`, h).expect(200)).body
      .application as { version: number };
    const retire = { lifecycleState: 'retired' };
    await alice.patch(`/v1/applications/${p.commerceApp}`, retire, h).expect(428);
    await alice
      .patch(`/v1/applications/${p.commerceApp}`, retire, ifm(app.version + 1))
      .expect(412);
    await bob.patch(`/v1/applications/${p.commerceApp}`, retire, ifm(app.version, bh)).expect(404);
    const retired = Application.parse(
      (await alice.patch(`/v1/applications/${p.commerceApp}`, retire, ifm(app.version)).expect(200))
        .body,
    );
    expect(retired.lifecycleState).toBe('retired');
    // Forward only; retired is terminal (409), and the database refuses it too.
    for (const back of ['live', 'deprecated', 'planned'])
      await alice
        .patch(`/v1/applications/${p.commerceApp}`, { lifecycleState: back }, ifm(retired.version))
        .expect(409);
    const analytics = (await alice.get(`/v1/applications/${p.analyticsApp}`, h).expect(200)).body
      .application as { version: number; lifecycleState: string };
    expect(analytics.lifecycleState).toBe('development');
    await alice
      .patch(
        `/v1/applications/${p.analyticsApp}`,
        { lifecycleState: 'planned' },
        ifm(analytics.version),
      )
      .expect(409);
    // An approved grant (as recorded by the reuse flow) for a consumer with no dependency version.
    const owner = (await alice.get('/v1/me').expect(200)).body.id as string;
    const member = (await dave.get('/v1/me').expect(200)).body.id as string;
    const grant = await db.su.query<{ id: string }>(
      `INSERT INTO access_grants (tenant_id, company_id, consumer_application_id, provider_application_id, interface_id, environment, operations, justification, status, requested_by, decided_by, decided_at, expires_at)
       SELECT tenant_id, company_id, $1, application_id, id, 'production', '{getOrder}', 'reporting', 'approved', $2, $3, now(), now() + interval '30 days' FROM interfaces WHERE id = $4 RETURNING id`,
      [p.analyticsApp, member, owner, p.ordersInterface],
    );
    // An expired grant authorizes nothing: no finding for it.
    await db.su.query(
      `INSERT INTO access_grants (tenant_id, company_id, consumer_application_id, provider_application_id, interface_id, environment, operations, justification, status, requested_by, decided_by, decided_at, expires_at)
       SELECT tenant_id, company_id, $1, application_id, id, 'development', '{getOrder}', 'old', 'approved', $2, $3, now() - interval '40 days', now() - interval '1 day' FROM interfaces WHERE id = $4`,
      [p.analyticsApp, member, owner, p.ordersInterface],
    );
    const r = ReconciliationResult.parse(
      (await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200))
        .body,
    );
    expect(r.drift.newFindings).toBe(2);
    const open = await findings(alice);
    expect(open.map((f) => [f.kind, f.details.reason]).sort()).toEqual([
      ['consumer_missing_version', 'no_dependency_version_recorded'],
      ['stale_dependency', 'retired_version'],
    ]);
    expect(open.find((f) => f.kind === 'consumer_missing_version')?.subjectId).toBe(
      grant.rows[0]!.id,
    );
    const url = `/v1/companies/${p.company}/drift-findings`;
    for (const q of [
      '?limit=1',
      '?kind=stale_dependency',
      '?status=all',
      '?limit=0x2',
      '?status=bad&kind=bad&limit=0&extra=1',
      '?limit=1&limit=2',
    ]) {
      const [original, port] = await Promise.all([
        alice.get(url + q, h),
        rustAlice.get(url + q, h),
      ]);
      expect(port.status).toBe(original.status);
      if (port.status === 200) {
        expect(port.text).toBe(original.text);
        expect(port.headers.etag).toBe(original.headers.etag);
      } else expect(port.body.errors).toEqual(original.body.errors);
    }
    expect(await findings(alice, '?kind=stale_dependency')).toHaveLength(1);
  });

  it('keeps findings inside the tenant', async () => {
    await rustBob.get(`/v1/companies/${p.company}/drift-findings`, bh).expect(404);
    await rustBob.get(`/v1/companies/${p.company}/reconciliation-runs`, bh).expect(404);
    expect(
      DriftFindingList.parse(
        (await bob.get(`/v1/companies/${bp.company}/drift-findings`, bh).expect(200)).body,
      ).items,
    ).toEqual([]);
    // Every finding belongs to the tenant whose company was reconciled.
    const counts = await db.su.query(
      `SELECT tenant_id, count(*)::int AS n FROM drift_findings GROUP BY tenant_id`,
    );
    expect(counts.rows).toEqual([{ tenant_id: h['X-Tenant-Id'], n: expect.any(Number) }]);
  });
});
