import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunWebRetrievalDetail, RunWebRetrievals } from '@aicos/contracts';
import {
  memberVersion,
  previewWorld,
  reviewed,
  type PreviewWorld,
} from '../support/criterion-preview.js';

/**
 * Cowork 13 security (ADR-0227): a run's web retrieval receipts are read under the caller's own
 * tenant membership (`run.read`, the run's RLS), addressed only by their own run and tool
 * sequence, and the read routes change nothing. What only a worker writes (the run's tool events
 * with their receipts) is arranged directly, as other run-inspector tests do; the end-to-end path
 * that writes them is covered by tests/integration/cowork-web-retrieval.api.test.ts.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
const path = (run: string, seq?: number | string) =>
  `/v1/agent-runs/${run}/web-retrievals${seq === undefined ? '' : `/${seq}`}`;

const receipt = (ref: number) => ({
  version: 1,
  adapter: 'search-json-v1',
  toolSeq: 4,
  connector: 'web',
  connectionId: null,
  connectorName: 'Web search',
  query: 'row security',
  destination: 'https://search.example/search',
  requested: true,
  bounds: { maxResults: 3, maxBytes: 262144, timeoutMs: 10000 },
  outcome: 'ok',
  status: 200,
  retrievedAt: '2026-12-07T10:00:01.000Z',
  responseSha256: 'sha256:' + 'b'.repeat(64),
  credentialPath: 'broker',
  brokerReceiptId: null,
  charge: 'unknown',
  dropped: 0,
  citations: [
    {
      ref,
      rank: 1,
      kind: 'search_snippet',
      title: 'Row security',
      url: 'https://docs.example/rls',
      excerpt: 'Policies restrict rows.',
    },
  ],
  inspection: 'unavailable',
});

async function seed(run: string, at: number, extra: Record<string, unknown> = {}, old = false) {
  const created = old ? `now() - interval '40 days'` : 'now()';
  for (const [seq, type, payload] of [
    [at, 'TOOL_REQUESTED', { tool: 'web_search', argumentsPreview: '{}' }],
    [at + 1, 'TOOL_ALLOWED', { tool: 'web_search' }],
    [at + 2, 'TOOL_SUCCEEDED', { tool: 'web_search', webRetrieval: receipt(1), ...extra }],
  ] as const)
    await w.db.su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,${created})`,
      [w.tenant, w.p.company, run, seq, type, JSON.stringify(payload)],
    );
}

beforeAll(async () => {
  w = await previewWorld('web-retrieval-sec');
  a = await reviewed(w, 'Search A');
  b = await reviewed(w, 'Search B');
  await w.db.su.query(`UPDATE agent_runs SET output = 'Use RLS [1].' WHERE id = $1`, [a.run.id]);
  await seed(a.run.id, 4);
  await seed(b.run.id, 4, {}, true);
}, 180_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

describe('who may read', () => {
  it('requires a token and a tenant', async () => {
    expect((await w.api.anon.get(path(a.run.id), w.h)).status).toBe(401);
    expect((await w.dave.get(path(a.run.id))).status).toBeGreaterThanOrEqual(400);
  });

  it('hides the run from another tenant, whatever tenant header it sends', async () => {
    for (const p of [path(a.run.id), path(a.run.id, 4)]) {
      expect([403, 404]).toContain((await w.bob.get(p, w.h)).status);
      expect((await w.bob.get(p, { 'X-Tenant-Id': w.other })).status).toBe(404);
    }
  });

  it('lets members and the auditor read, and offers no way to write', async () => {
    for (const who of [w.alice, w.dave, w.carol]) {
      const d = RunWebRetrievals.parse((await who.get(path(a.run.id), w.h).expect(200)).body);
      expect(d.items.map((i) => [i.toolSeq, i.outcome, i.citations.length])).toEqual([
        [4, 'ok', 1],
      ]);
      expect(d.answer).toMatchObject({ citedRefs: [1], unknownRefs: [] });
    }
    for (const p of [path(a.run.id), path(a.run.id, 4)]) {
      for (const method of ['post', 'put', 'patch'] as const)
        expect([404, 405]).toContain((await w.carol[method](p, {}, w.h)).status);
      expect([404, 405]).toContain((await w.carol.delete(p, w.h)).status);
    }
  });

  it('refuses a suspended member and readmits them on reinstatement', async () => {
    const suspend = async (action: 'suspension' | 'reinstatement') =>
      w.alice
        .post(
          `/v1/tenants/${w.tenant}/members/${w.ids.dave}/${action}`,
          { reason: action },
          { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
        )
        .expect(200);
    await suspend('suspension');
    expect([401, 403, 404]).toContain((await w.dave.get(path(a.run.id), w.h)).status);
    expect([401, 403, 404]).toContain((await w.dave.get(path(a.run.id, 4), w.h)).status);
    await suspend('reinstatement');
    await w.dave.get(path(a.run.id), w.h).expect(200);
  });
});

describe('what may be addressed', () => {
  it('reads a retrieval only by its own run and tool sequence', async () => {
    const d = RunWebRetrievalDetail.parse(
      (await w.dave.get(path(a.run.id, 4), w.h).expect(200)).body,
    );
    expect(d.retrieval.query).toBe('row security');
    // The event sequences of the result and the allow decision are not retrievals.
    await w.dave.get(path(a.run.id, 5), w.h).expect(404);
    await w.dave.get(path(a.run.id, 6), w.h).expect(404);
    await w.dave.get(path(a.run.id, 99), w.h).expect(404);
    for (const bad of ['0', '-1', 'abc', '04', '99999999999'])
      await w.dave.get(path(a.run.id, bad), w.h).expect(400);
    await w.dave.get(path('not-a-uuid'), w.h).expect(400);
    await w.dave.get(path('00000000-0000-4000-8000-000000000000'), w.h).expect(404);
  });

  it('returns only the contract fields of a receipt, and withholds expired excerpts', async () => {
    // A later retrieval whose event carries a field outside the contract.
    await seed(a.run.id, 10, { webRetrieval: { ...receipt(2), credential: 'leak' } });
    const fresh = await w.dave.get(path(a.run.id), w.h).expect(200);
    expect(JSON.stringify(fresh.body)).not.toContain('leak');
    const old = RunWebRetrievals.parse((await w.dave.get(path(b.run.id), w.h).expect(200)).body);
    expect(old.items[0]!.evidence).toBe('expired');
    expect(old.items[0]!.citations[0]!.excerpt).toBeNull();
    expect(old.items[0]!.citations[0]!.url).toBe('https://docs.example/rls');
  });
});
