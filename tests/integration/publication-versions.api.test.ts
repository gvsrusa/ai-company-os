import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChangeProposal, ChangeSimulation, InvitationCreated } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0070: the publication gate uses the same bounded per-pinned-version comparison as change
 * simulations and proposals (ADR-0066). A breaking or unknown outcome against ANY version that
 * matters needs an independently approved proposal whose recorded evidence (candidate,
 * baseline, versions, outcomes, consumer pins) still matches when the version is published.
 *
 * Everything is real: PostgreSQL with RLS, Keycloak tokens, the catalog's contract diff.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // admin: proposes
let dave: ApiClient; // member: cannot decide
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;

type Doc = { info: { version: string }; paths: Record<string, unknown> };
const v1 = (): Doc => ordersV1() as Doc;
/** Adds `n` operations: compatible with whatever it extends. */
const plus = (d: Doc, n: number, version: string): Doc => {
  d.info.version = version;
  for (let k = 1; k <= n; k++)
    d.paths[`/health/${k}`] = {
      get: { operationId: `health${k}`, responses: { '200': { description: 'OK' } } },
    };
  return d;
};
/** v2: one operation of v1 removed (breaking versus v1). */
const v2 = (extra = 0, version = '2.0.0'): Doc => {
  const d = v1();
  delete d.paths['/orders/{orderId}'];
  return plus(d, extra, version);
};

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'publication-versions');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'publication-versions-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

const newInterface = async (slug: string) =>
  (
    await alice
      .post(`/v1/applications/${p.commerceApp}/interfaces`, { slug, name: slug }, h)
      .expect(201)
  ).body.id as string;
const publish = (iface: string, semver: string, contract: unknown, changeProposalId?: string) =>
  alice.at(native.publicUrl).post(
    `/v1/interfaces/${iface}/versions`,
    {
      semanticVersion: semver,
      environments: ['staging', 'production'],
      requiredScopes: [],
      contract,
      ...(changeProposalId ? { changeProposalId } : {}),
    },
    h,
  );
const pin = (versionId: string, environment: string) =>
  alice
    .post(
      `/v1/applications/${p.analyticsApp}/dependencies`,
      { interfaceVersionId: versionId, environment },
      h,
    )
    .expect(201);
const propose = async (iface: string, semver: string, contract: unknown) =>
  ChangeProposal.parse(
    (
      await carol
        .at(native.publicUrl)
        .post(`/v1/interfaces/${iface}/change-proposals`, { semanticVersion: semver, contract }, h)
        .expect(201)
    ).body,
  );
const approve = (cp: { id: string; version: number }, who: ApiClient = alice) =>
  who
    .at(native.publicUrl)
    .post(
      `/v1/change-proposals/${cp.id}/decision`,
      { decision: 'approved', reason: 'Consumers migrate first.' },
      { ...h, 'If-Match': `"${cp.version}"` },
    );
const getProposal = async (id: string) =>
  ChangeProposal.parse(
    await compareApiRead(alice.at(native.publicUrl), alice, `/v1/change-proposals/${id}`, h),
  );

/** v1 published, Analytics pinned to v1 in production, v2 (breaking) approved and published. */
const withOlderPin = async (slug: string) => {
  const iface = await newInterface(slug);
  const ids: Record<string, string> = {};
  ids['1.0.0'] = (await publish(iface, '1.0.0', v1()).expect(201)).body.id;
  await pin(ids['1.0.0'], 'production');
  const cp = await propose(iface, '2.0.0', v2());
  expect(cp).toMatchObject({ compatibility: 'breaking', worstAcrossVersions: 'breaking' });
  await approve(cp).expect(200);
  ids['2.0.0'] = (await publish(iface, '2.0.0', v2(), cp.id).expect(201)).body.id;
  return { iface, ids };
};

describe('publication gates on every pinned version (ADR-0070)', () => {
  it('publishes a subsequent compatible version while the transitive graph is unavailable', async () => {
    const iface = await newInterface('direct-gate');
    await publish(iface, '1.0.0', v1()).expect(201);
    await db.su.query('BEGIN');
    try {
      // The publication gate uses direct pins. A held graph table must not delay publication.
      await db.su.query('LOCK TABLE asset_relations IN ACCESS EXCLUSIVE MODE');
      await publish(iface, '1.1.0', plus(v1(), 1, '1.1.0')).expect(201);
    } finally {
      await db.su.query('ROLLBACK');
    }
  });

  it('a compatible first publication and a compatible change with no pins need no proposal', async () => {
    const iface = await newInterface('first-publication');
    await publish(iface, '1.0.0', v1()).expect(201);
    await publish(iface, '1.1.0', plus(v1(), 1, '1.1.0')).expect(201);
  });

  it('replays concurrent publication and proposal creates without duplicating side effects', async () => {
    const iface = await newInterface('concurrent-idempotency');
    const headers = { ...h, 'Idempotency-Key': 'publish-contract-once' };
    const url = `/v1/interfaces/${iface}/versions`;
    const publisher = alice.at(native.publicUrl);
    const body = { semanticVersion: '1.0.0', environments: ['staging'], contract: v1() };
    const [first, replay] = await Promise.all([
      publisher.post(url, body, headers).expect(201),
      publisher.post(url, { ...body, requiredScopes: [] }, headers).expect(201),
    ]);
    expect(replay.body).toEqual(first.body);
    await publisher.post(url, { ...body, semanticVersion: '1.1.0' }, headers).expect(422);
    await pin(first.body.id, 'staging');
    const proposalUrl = `/v1/interfaces/${iface}/change-proposals`;
    const proposalBody = { semanticVersion: '2.0.0', contract: v2() };
    const proposer = carol.at(native.publicUrl);
    const proposalHeaders = { ...h, 'Idempotency-Key': 'propose-contract-once' };
    const responses = await Promise.all([
      proposer.post(proposalUrl, proposalBody, proposalHeaders).expect(201),
      proposer.post(proposalUrl, proposalBody, proposalHeaders).expect(201),
    ]);
    expect(responses[1].body).toEqual(responses[0].body);
    expect(responses[1].headers.etag).toBe(`"${responses[0].body.version}"`);
    const counts = await db.su.query(
      `SELECT (SELECT count(*)::int FROM tasks WHERE source='change_proposal' AND source_ref=$1) AS tasks,
              (SELECT count(*)::int FROM evidence_records WHERE subject_id=$2 AND evidence_type='contract_snapshot') AS snapshots`,
      [responses[0].body.id, first.body.id],
    );
    expect(counts.rows[0]).toEqual({ tasks: 1, snapshots: 1 });
  });

  it('orders versions by publication even when the later publication opened its transaction first', async () => {
    const iface = await newInterface('ordered-publication');
    const client = alice.at(native.publicUrl);
    const path = `/v1/interfaces/${iface}/versions`;
    const key = 'publication-started-early';
    const user = (await client.get('/v1/me').expect(200)).body.id as string;
    const other = new pg.Client({ connectionString: db.superUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `idem:${user}:${key}`,
      ]);
      const later = client
        .post(
          path,
          { semanticVersion: '1.1.0', environments: ['staging'], contract: plus(v1(), 1, '1.1.0') },
          { ...h, 'Idempotency-Key': key },
        )
        .then((r) => r);
      try {
        await expect
          .poll(
            async () =>
              (
                await other.query(
                  'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS blocked',
                )
              ).rows[0].blocked,
          )
          .toBe(true);
        await publish(iface, '1.0.0', v1()).expect(201);
      } finally {
        await other.query('ROLLBACK');
      }
      expect((await later).status).toBe(201);
      const detail = (await client.get(`/v1/interfaces/${iface}`, h).expect(200)).body;
      expect(detail.versions.map((v: { semanticVersion: string }) => v.semanticVersion)).toEqual([
        '1.1.0',
        '1.0.0',
      ]);
    } finally {
      await other.end();
    }
  });
  it('a break only against an older pinned version blocks publication until an independent approval', async () => {
    const { iface, ids } = await withOlderPin('older-only');
    const candidate = v2(1, '2.1.0'); // compatible with 2.0.0, breaking for the v1 consumer
    const sim = ChangeSimulation.parse(
      (
        await alice
          .post(`/v1/interfaces/${iface}/change-simulations`, { contract: candidate }, h)
          .expect(200)
      ).body,
    );
    expect(sim).toMatchObject({
      compatibility: 'compatible',
      worstAcrossVersions: 'breaking',
      requiresApprovedProposal: true,
    });

    const blocked = await publish(iface, '2.1.0', candidate).expect(409);
    expect(blocked.body.code).toBe('conflict');
    expect(blocked.body.detail).toContain('1.0.0, which consumers still pin');

    const cp = await propose(iface, '2.1.0', candidate);
    expect(cp).toMatchObject({
      compatibility: 'compatible',
      worstAcrossVersions: 'breaking',
      evidenceDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
    expect(cp.versionComparisons).toEqual([
      expect.objectContaining({
        versionId: ids['2.0.0'],
        latest: true,
        compatibility: 'compatible',
      }),
      expect.objectContaining({
        versionId: ids['1.0.0'],
        latest: false,
        compatibility: 'breaking',
        consumers: [expect.objectContaining({ environment: 'production' })],
      }),
    ]);
    // The same comparison the simulation made.
    expect(cp.versionComparisons).toEqual(sim.versionComparisons);
    // A worst-case break creates migration work for the consumer.
    expect(cp.knownConsumers.every((c) => c.migrationTaskId)).toBe(true);
    expect(cp.requiredChecks.join(' ')).toContain('Consumer contract tests');

    expect((await publish(iface, '2.1.0', candidate, cp.id).expect(409)).body.detail).toContain(
      'pending review',
    );
    // Wrong role, the proposer, another tenant.
    await approve(cp, dave).expect(403);
    expect((await approve(cp, carol).expect(403)).body.code).toBe('forbidden');
    await bob.get(`/v1/change-proposals/${cp.id}`, bh).expect(404);
    await bob
      .at(native.publicUrl)
      .post(
        `/v1/interfaces/${iface}/versions`,
        { semanticVersion: '2.1.0', environments: ['staging'], contract: candidate },
        bh,
      )
      .expect(404);
    await bob
      .post(`/v1/interfaces/${iface}/change-simulations`, { contract: candidate }, bh)
      .expect(404);

    await approve(cp).expect(200);
    const v = (await publish(iface, '2.1.0', candidate, cp.id).expect(201)).body.id;
    expect(await getProposal(cp.id)).toMatchObject({ status: 'published', publishedVersionId: v });
  });

  it('a version beyond the comparison limit is unknown and needs an approved proposal', async () => {
    const iface = await newInterface('comparison-limit');
    const ids: Record<string, string> = {};
    ids['1.0.0'] = (await publish(iface, '1.0.0', v1()).expect(201)).body.id;
    for (let n = 1; n <= 5; n++)
      ids[`1.${n}.0`] = (
        await publish(iface, `1.${n}.0`, plus(v1(), n, `1.${n}.0`)).expect(201)
      ).body.id;
    // Five pinned non-latest versions: four are compared (newest first), 1.0.0 is not.
    for (let n = 0; n <= 4; n++) await pin(ids[`1.${n}.0`]!, 'staging');
    const candidate = plus(v1(), 6, '1.6.0'); // compatible with every version
    const blocked = await publish(iface, '1.6.0', candidate).expect(409);
    expect(blocked.body.detail).toContain(
      '1.0.0 could not be compared within the comparison limit',
    );

    const cp = await propose(iface, '1.6.0', candidate);
    expect(cp).toMatchObject({ compatibility: 'compatible', worstAcrossVersions: 'unknown' });
    expect(cp.versionComparisons!.at(-1)).toMatchObject({
      versionId: ids['1.0.0'],
      compatibility: 'unknown',
      reason: 'comparison_limit',
    });
    expect(cp.versionComparisons!.slice(0, 5).every((v) => v.compatibility === 'compatible')).toBe(
      true,
    );
    await approve(cp).expect(200);
    await publish(iface, '1.6.0', candidate, cp.id).expect(201);
  });

  it('a pin that changes after approval makes the approval stale for publication', async () => {
    const { iface, ids } = await withOlderPin('pin-changed');
    const candidate = v2(1, '2.1.0');
    const cp = await propose(iface, '2.1.0', candidate);
    await approve(cp).expect(200);
    // Analytics also pins 2.0.0 in staging after the approval.
    await pin(ids['2.0.0']!, 'staging');
    const stale = await publish(iface, '2.1.0', candidate, cp.id).expect(409);
    expect(stale.body.code).toBe('publication_evidence_stale');
    // 2.0.0 already mattered (the latest): the versions are the same, the pins are not.
    expect(stale.body.detail).toContain('consumers changed');
    expect(stale.body.detail).not.toContain('versions changed');
    expect((await getProposal(cp.id)).status).toBe('approved');

    // A fresh proposal for the same content, approved now; then a consumer adds a staging pin
    // on the older version, which also invalidates it.
    const again = await propose(iface, '2.1.0', candidate);
    await approve(again).expect(200);
    await pin(ids['1.0.0']!, 'staging');
    const moved = await publish(iface, '2.1.0', candidate, again.id).expect(409);
    expect(moved.body.code).toBe('publication_evidence_stale');
    expect(moved.body.detail).toContain('consumers changed');
    // Once nobody pins 1.0.0, the candidate is compatible with every version that matters and
    // is no longer gated.
    await db.su.query(
      `UPDATE dependency_edges SET retired_at = now() WHERE consumer_application_id = $1 AND interface_version_id = $2`,
      [p.analyticsApp, ids['1.0.0']],
    );
    await publish(iface, '2.1.0', candidate).expect(201);
  });

  it('a gated publication waits for a concurrent pin change and then revalidates against it', async () => {
    const { iface, ids } = await withOlderPin('concurrent-pin');
    const candidate = v2(1, '2.1.0');
    const cp = await propose(iface, '2.1.0', candidate);
    await approve(cp).expect(200);
    // Another session holds the interface's publication lock while it adds a pin on 1.0.0.
    const other = new pg.Client({ connectionString: db.superUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('interface_publication:' || $1::text, 0))`,
        [iface],
      );
      await other.query(
        `INSERT INTO dependency_edges (tenant_id, company_id, consumer_application_id, provider_application_id, interface_version_id, environment, provenance, evidence_id, created_by)
         SELECT tenant_id, company_id, consumer_application_id, provider_application_id, interface_version_id, 'development', provenance, evidence_id, created_by
           FROM dependency_edges WHERE interface_version_id = $1 AND retired_at IS NULL LIMIT 1`,
        [ids['1.0.0']],
      );
      let settled = false;
      const pending = publish(iface, '2.1.0', candidate, cp.id).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(settled).toBe(false); // waiting for the lock
      await other.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('publication_evidence_stale');
      expect(r.body.detail).toContain('consumers changed');
    } finally {
      await other.end();
    }
  });

  it('a new publication after approval makes the approval stale (baseline changed)', async () => {
    const { iface } = await withOlderPin('baseline-changed');
    const a = v2(1, '2.1.0');
    const b = v2(2, '2.2.0');
    const cpA = await propose(iface, '2.1.0', a);
    const cpB = await propose(iface, '2.2.0', b);
    await approve(cpA).expect(200);
    await approve(cpB).expect(200);
    await publish(iface, '2.1.0', a, cpA.id).expect(201);
    const stale = await publish(iface, '2.2.0', b, cpB.id).expect(409);
    expect(stale.body.code).toBe('publication_evidence_stale');
    expect(stale.body.detail).toContain('baseline changed');
  });

  it('an approval recorded before per-version evidence needs a fresh review for a gated publication', async () => {
    const iface = await newInterface('old-approval');
    const v = (await publish(iface, '1.0.0', v1()).expect(201)).body.id;
    await pin(v, 'production');
    const cp = await propose(iface, '2.0.0', v2());
    await approve(cp).expect(200);
    // As recorded before migration 0056.
    await db.su.query(
      `UPDATE change_proposals SET version_results = NULL, evidence_digest = NULL WHERE id = $1`,
      [cp.id],
    );
    expect(await getProposal(cp.id)).toMatchObject({
      versionComparisons: null,
      worstAcrossVersions: null,
      evidenceDigest: null,
    });
    const r = await publish(iface, '2.0.0', v2(), cp.id).expect(409);
    expect(r.body.code).toBe('publication_evidence_stale');
    expect(r.body.detail).toContain('before impact on pinned versions was recorded');
    const fresh = await propose(iface, '2.0.0', v2());
    await approve(fresh).expect(200);
    await publish(iface, '2.0.0', v2(), fresh.id).expect(201);
  });

  it('the database keeps evidence and results together and insert-only for the runtime role', async () => {
    const bad = await db.su
      .query(`UPDATE change_proposals SET evidence_digest = NULL WHERE evidence_digest IS NOT NULL`)
      .catch((e: Error) => e);
    expect(String(bad)).toContain('change_proposals_evidence_pair');
    const grants = await db.su.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.column_privileges
        WHERE table_name = 'change_proposals' AND grantee = 'app_runtime' AND privilege_type = 'UPDATE'
          AND column_name IN ('version_results','evidence_digest')`,
    );
    expect(grants.rows).toEqual([]);
  });
});

it('serializes native and legacy reviewer decisions against the observed proposal version', async () => {
  const iface = await newInterface('decision-race');
  await publish(iface, '1.0.0', v1()).expect(201);
  const cp = await propose(iface, '2.0.0', v2());
  const result = await Promise.all([
    approve(cp),
    alice.post(
      `/v1/change-proposals/${cp.id}/decision`,
      { decision: 'rejected', reason: 'Wait for the remaining consumers.' },
      { ...h, 'If-Match': `"${cp.version}"` },
    ),
  ]);
  expect(result.map((r) => r.status).sort()).toEqual([200, 412]);
  const decided = await getProposal(cp.id);
  expect(result.find((r) => r.status === 412)?.headers.etag).toBe(`"${decided.version}"`);
  const { rows } = await db.su.query(
    "SELECT count(*)::int AS count FROM outbox_events WHERE aggregate_id=$1 AND event_type='ChangeDecided'",
    [cp.id],
  );
  expect(rows[0].count).toBe(1);
});
