import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  InvitationCreated,
  TaskDetail,
  VersionDeprecation,
  WorkQueuePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Consumer migrations ready to close in My Work (ADR-0086) against real PostgreSQL and Keycloak.
 * alice owner (deprecates), dave member (consumer team), carol auditor (read only), bob another
 * tenant. Accepting a migration task does not retire the dependency (ADR-0077); the queue keeps
 * the remaining completion in sight until completion, removal or an executed exception.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient;
let carol: ApiClient;
let dave: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const ok = async <T>(r: Promise<{ status: number; body: T }>, status: number) => {
  const res = await r;
  if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const queue = async (who: ApiClient, kind = 'migration_ready', t = tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=${kind}&limit=100`)
        .expect(200)
    ).body,
  ).items;
const deprecation = async () =>
  VersionDeprecation.parse(
    (await alice.get(`/v1/interface-versions/${p.ordersV1}/migrations`, h).expect(200)).body,
  );
const migrationOf = async (app: string) =>
  (await deprecation()).migrations.find((m) => m.consumerApplicationId === app)!;
const itemFor = async (who: ApiClient, migrationId: string) =>
  (await queue(who)).filter((i) => i.record.id === migrationId);
const toReview = async (taskId: string) => {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [taskId, s]);
};
const accept = async (taskId: string) => {
  await toReview(taskId);
  const d = TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);
  await (d.task.createdBy === ids.alice ? dave : alice)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'migration reviewed' },
      ifm(d.task.version),
    )
    .expect(200);
};
const cancel = async (taskId: string) => {
  const d = TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);
  await alice
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'cancelled', reason: 'the client is being removed instead' },
      ifm(d.task.version),
    )
    .expect(200);
};
const pin = (app: string, versionId: string, environment = 'staging') =>
  ok(
    alice.post(
      `/v1/applications/${app}/dependencies`,
      { interfaceVersionId: versionId, environment },
      h,
    ),
    201,
  );
const evidence = (environment: string) => ({
  environment,
  result: 'passed',
  origin: 'github-actions',
  artifactUri: 'https://ci.example/runs/42',
  summary: { suite: 'consumer-contract' },
});

const contract = ordersV1() as { paths: Record<string, unknown> };
async function version(semver: string) {
  contract.paths[`/v${semver.replace(/\./g, '_')}`] = {
    get: { responses: { '200': { description: 'ok' } } },
  };
  return (
    await ok(
      alice.post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        {
          semanticVersion: semver,
          environments: ['staging', 'production'],
          requiredScopes: [],
          contract,
        },
        h,
      ),
      201,
    )
  ).id as string;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'migration-queue-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const product = (
    await ok(
      alice.post(`/v1/companies/${p.company}/products`, { slug: 'finance', name: 'Finance' }, h),
      201,
    )
  ).id;
  for (const slug of ['billing', 'reports', 'ledger', 'audit']) {
    const project = (
      await ok(alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h), 201)
    ).id;
    ids[`${slug}Project`] = project;
    ids[slug] = (
      await ok(
        alice.post(
          `/v1/companies/${p.company}/applications`,
          { slug, name: `${slug} service`, productId: product, owningProjectId: project },
          h,
        ),
        201,
      )
    ).id;
  }
  ids.analytics = p.analyticsApp;
  for (const app of [ids.analytics!, ids.billing!, ids.ledger!, ids.audit!])
    await pin(app, p.ordersV1);
  // 1.0.0 was published for staging only; a production consumer of it from before that rule.
  await db.su.query(
    `INSERT INTO dependency_edges (tenant_id, company_id, consumer_application_id,
       provider_application_id, interface_version_id, environment, provenance, evidence_id,
       created_by)
     SELECT tenant_id, company_id, $1, provider_application_id, interface_version_id,
       'production', 'declared', evidence_id, created_by
       FROM dependency_edges WHERE consumer_application_id = $2 AND interface_version_id = $3`,
    [ids.reports, ids.analytics, p.ordersV1],
  );
  ids.v15 = await version('1.5.0');
  ids.v2 = await version('2.0.0');
  const v = await deprecation();
  await alice
    .post(
      `/v1/interface-versions/${p.ordersV1}/deprecate`,
      {
        sunsetDate: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
        replacementVersionId: ids.v2,
        reason: '2.0 supersedes',
      },
      ifm(v.lifecycleVersion),
    )
    .expect(200);
  bobTenant = await createTenant(bob, 'migration-queue-other');
});
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('consumer migrations ready to close (ADR-0086)', () => {
  it('nothing is offered while the migration tasks are still open', async () => {
    expect((await deprecation()).migrations).toHaveLength(5);
    expect(await queue(alice)).toEqual([]);
    expect(await queue(dave)).toEqual([]);
  });

  it('accepting the task: the task review gives way to one migration item', async () => {
    const m = await migrationOf(ids.analytics!);
    await toReview(m.migrationTaskId);
    const reviews = [...(await queue(alice, 'task_review')), ...(await queue(dave, 'task_review'))];
    expect(reviews.filter((i) => i.record.id === m.migrationTaskId)).toHaveLength(1);
    await accept(m.migrationTaskId);
    for (const who of [alice, dave]) {
      expect(
        (await queue(who, 'task_review')).filter((i) => i.record.id === m.migrationTaskId),
      ).toEqual([]);
      const items = await itemFor(who, m.id);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        kind: 'migration_ready',
        approvalKind: null,
        record: { type: 'consumer_migration', id: m.id },
        actor: { type: 'role', role: 'member' },
        company: { id: p.company },
        project: { id: p.analyticsProject },
        runId: null,
        link: {
          resource: 'interface',
          id: p.ordersInterface,
          tab: 'lifecycle',
          anchor: 'migration',
        },
      });
      expect(items[0]!.record.title).toMatch(/1\.0\.0 \(staging\)/);
    }
    // Shown once in the unfiltered queue as well.
    const all = WorkQueuePage.parse(
      (
        await dave
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?limit=100`)
          .expect(200)
      ).body,
    ).items;
    expect(all.filter((i) => i.record.id === m.id)).toHaveLength(1);
    // No replacement pin yet: it says exactly what is needed.
    expect((await itemFor(dave, m.id))[0]!.detail).toMatch(
      /No replacement dependency is recorded for .* in staging\. Record .*dependency on an active version of .* \(1\.5\.0, 2\.0\.0\) in staging, then complete it with passing consumer tests from staging\./,
    );
    // Once the pin exists, the remaining action is the completion with evidence.
    await pin(ids.analytics!, ids.v2!);
    expect((await itemFor(dave, m.id))[0]!.detail).toMatch(
      /depends on .* 2\.0\.0 in staging\. Complete the migration with passing consumer tests from staging/,
    );
  });

  it('a missing pin names the active versions to pin', async () => {
    const m = await migrationOf(ids.billing!);
    await accept(m.migrationTaskId);
    const [i] = await itemFor(dave, m.id);
    expect(i!.detail).toMatch(
      /No replacement dependency is recorded for billing service in staging/,
    );
    expect(i!.detail).toMatch(/If it no longer uses .*, record it as no longer used instead\./);
    expect(i!.project).toMatchObject({ id: ids.billingProject });
  });

  it('a staging-only pin for a production migration says the production pin is missing', async () => {
    const m = await migrationOf(ids.reports!);
    expect(m.environment).toBe('production');
    await pin(ids.reports!, ids.v2!, 'staging');
    await accept(m.migrationTaskId);
    const [i] = await itemFor(dave, m.id);
    expect(i!.record.title).toMatch(/\(production\)/);
    expect(i!.detail).toMatch(/depends on .* 2\.0\.0 only in staging, not in production\./);
    expect(i!.detail).toMatch(
      /in production, then complete it with passing consumer tests from production/,
    );
  });

  it('a cancelled task is offered only where removal is possible', async () => {
    const kept = await migrationOf(ids.ledger!);
    await pin(ids.ledger!, ids.v15!);
    await cancel(kept.migrationTaskId);
    // Another active pin on the interface there: it cannot close as removed, so nothing to do.
    expect(await itemFor(dave, kept.id)).toEqual([]);
    const gone = await migrationOf(ids.audit!);
    await cancel(gone.migrationTaskId);
    const [i] = await itemFor(dave, gone.id);
    expect(i!.detail).toMatch(
      /The migration task was cancelled\. If audit service no longer uses .* in staging, record it as no longer used, citing evidence from staging/,
    );
  });

  it('read-only members and other tenants see no actionable item', async () => {
    expect(await queue(carol)).toEqual([]);
    expect(
      WorkQueuePage.parse(
        (
          await carol
            .at(native.publicUrl)
            .get(`/v1/tenants/${tenant}/work-queue?limit=100`)
            .expect(200)
        ).body,
      ).items.filter((i) => i.kind === 'migration_ready'),
    ).toEqual([]);
    expect(await queue(bob, 'migration_ready', bobTenant)).toEqual([]);
    await bob
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/work-queue`)
      .expect((r) => expect([403, 404]).toContain(r.status));
  });

  it('completion racing a queue read: the read sees the item or not, never twice; then it is gone', async () => {
    const m = await migrationOf(ids.analytics!);
    const done = dave.post(
      `/v1/consumer-migrations/${m.id}/complete`,
      {
        outcome: 'migrated',
        consumerApplicationId: ids.analytics,
        environment: 'staging',
        replacementVersionId: ids.v2,
        reason: 'Moved to 2.0.0',
        evidence: evidence('staging'),
      },
      ifm(m.version),
    );
    const [completed, a, b] = await Promise.all([done, itemFor(dave, m.id), itemFor(alice, m.id)]);
    expect(completed.status).toBe(200);
    for (const seen of [a, b]) expect(seen.length).toBeLessThanOrEqual(1);
    expect(await itemFor(dave, m.id)).toEqual([]);
    expect(await itemFor(alice, m.id)).toEqual([]);
  });

  it('a removal clears its item on the next read', async () => {
    const m = await migrationOf(ids.audit!);
    await ok(
      dave.post(
        `/v1/consumer-migrations/${m.id}/complete`,
        {
          outcome: 'removed',
          consumerApplicationId: ids.audit,
          environment: 'staging',
          reason: 'Client removed',
          evidence: {
            environment: 'staging',
            origin: 'git',
            artifactUri: 'https://git.example/pr/7',
            summary: { removedIn: 'pr-7' },
          },
        },
        ifm(m.version),
      ),
      200,
    );
    expect(await itemFor(dave, m.id)).toEqual([]);
  });

  it('an executed retirement exception closes the rest', async () => {
    const left = (await queue(dave)).map((i) => i.record.id).sort();
    const billing = await migrationOf(ids.billing!);
    const reports = await migrationOf(ids.reports!);
    expect(left).toEqual([billing.id, reports.id].sort());
    const ex = ApprovalRequest.parse(
      (
        await dave
          .post(
            `/v1/companies/${p.company}/approval-requests`,
            {
              action: 'contract.retire_exception',
              target: { interfaceVersionId: p.ordersV1 },
              reason: 'Billing and reports keep 1.0.0 until next quarter',
            },
            h,
          )
          .expect(201)
      ).body,
    );
    const cur = async () =>
      ApprovalRequest.parse(
        (await alice.get(`/v1/approval-requests/${ex.id}`, h).expect(200)).body,
      );
    await alice
      .post(
        `/v1/approval-requests/${ex.id}/decisions`,
        { decision: 'approve', reason: 'checked' },
        ifm((await cur()).version),
      )
      .expect(200);
    // Approved but not executed: the migrations are still open, the items stay.
    expect(await queue(dave)).toHaveLength(2);
    await dave
      .post(`/v1/approval-requests/${ex.id}/execute`, {}, ifm((await cur()).version))
      .expect(200);
    expect((await migrationOf(ids.billing!)).status).toBe('exception');
    expect(await queue(dave)).toEqual([]);
    expect(await queue(alice)).toEqual([]);
  });
});
