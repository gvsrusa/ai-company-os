import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ComparisonGroup, MemberList } from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { comparisonWorld, type ComparisonWorld } from '../support/comparison-groups.js';

/**
 * Cowork 18 (ADR-0246) negative paths, real PostgreSQL and Keycloak tokens: no session, another
 * tenant, a read-only role, a member who is not the reviewer, a suspended member, ids that do
 * not belong together, missing or stale preconditions, and extra body keys.
 */
let w: ComparisonWorld;
let g: ComparisonGroup;
let other: ComparisonGroup;

beforeAll(async () => {
  w = await comparisonWorld('cmp-sec');
  const res = await w.start(w.task);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  g = ComparisonGroup.parse(res.body);
  const res2 = await w.start(w.other);
  expect(res2.status, JSON.stringify(res2.body)).toBe(201);
  other = ComparisonGroup.parse(res2.body);
  for (const [i, text] of [
    [0, 'a\n'],
    [1, 'b\n'],
  ] as const)
    await w.finish(g.attempts[i]!.run.id, [['src/x.mjs', text]]);
  g = await w.group(w.alice, g.id);
}, 180_000);
afterAll(async () => {
  await w?.close();
});

describe('comparison group access', () => {
  it('requires a session', async () => {
    const anon = w.api.anon;
    expect((await anon.get(`/v1/comparison-groups/${g.id}`, w.h)).status).toBe(401);
    expect(
      (await anon.post(`/v1/tasks/${w.task}/comparison-groups/preview`, w.attemptsBody(), w.h))
        .status,
    ).toBe(401);
  });

  it('hides a group from another tenant', async () => {
    const bobTenant = await createTenant(w.bob, 'cmp-sec-bob');
    const hb = { 'X-Tenant-Id': bobTenant };
    expect((await w.bob.get(`/v1/comparison-groups/${g.id}`, hb)).status).toBe(404);
    expect((await w.bob.get(`/v1/tasks/${w.task}/comparison-groups`, hb)).status).toBe(404);
    const sel = await w.bob.post(
      `/v1/comparison-groups/${g.id}/selection`,
      {
        clientRequestId: `sel-${randomUUID()}`,
        attemptId: g.attempts[0]!.id,
        terminalSeq: 1,
        outputDigest: g.attempts[0]!.output.manifestDigest,
      },
      { ...hb, 'If-Match': `"${g.revision}"` },
    );
    expect(sel.status).toBe(404);
    expect(
      (
        await w.bob.post(
          `/v1/comparison-groups/${g.id}/stop`,
          {},
          { ...hb, 'If-Match': `"${g.revision}"` },
        )
      ).status,
    ).toBe(404);
  });

  it('lets an auditor read but not start, select or stop', async () => {
    const seen = await w.group(w.carol, g.id);
    expect(seen.viewer).toEqual({ canSelect: false, canStop: false, canPublish: false });
    expect(
      (await w.carol.post(`/v1/tasks/${w.task}/comparison-groups/preview`, w.attemptsBody(), w.h))
        .status,
    ).toBe(200);
    const pv = await w.preview(w.carol, w.other);
    const start = await w.create(w.carol, w.other, {
      clientRequestId: `cmp-${randomUUID()}`,
      briefRevision: pv.brief.revision,
      briefDigest: pv.brief.digest,
      ...w.attemptsBody(),
    });
    expect(start.status).toBe(403);
    await w.evidence(w.carol, g, g.attempts[0]!).expect(200);
    const sel = await w.select(w.carol, seen, seen.attempts[0]!);
    expect(sel.status).toBe(403);
    expect((await w.stop(w.carol, seen)).status).toBe(403);
  });

  it('refuses selection by a member who is not an eligible selector', async () => {
    const seen = await w.group(w.bob, g.id);
    expect(seen.viewer.canSelect).toBe(false);
    await w.evidence(w.bob, g, g.attempts[0]!).expect(200);
    const sel = await w.select(w.bob, seen, (await w.group(w.bob, g.id)).attempts[0]!);
    expect(sel.status).toBe(403);
    expect(sel.body.code).toBe('comparison_selector_required');
    const stop = await w.stop(w.bob, seen);
    expect(stop.status).toBe(403);
    expect(stop.body.code).toBe('comparison_stop_forbidden');
  });

  it('refuses ids that do not belong together', async () => {
    const a = g.attempts[0]!;
    expect(
      (await w.alice.get(`/v1/comparison-groups/${other.id}/attempts/${a.id}/evidence`, w.h))
        .status,
    ).toBe(404);
    const mismatched = await w.alice.post(
      `/v1/comparison-groups/${other.id}/selection`,
      {
        clientRequestId: `sel-${randomUUID()}`,
        attemptId: a.id,
        terminalSeq: 1,
        outputDigest: `sha256:${'a'.repeat(64)}`,
      },
      { ...w.h, 'If-Match': `"${other.revision}"` },
    );
    expect(mismatched.status).toBe(404);
    expect((await w.alice.get(`/v1/comparison-groups/${randomUUID()}`, w.h)).status).toBe(404);
    expect((await w.alice.get(`/v1/comparison-groups/not-a-uuid`, w.h)).status).toBe(400);
  });

  it('requires a current If-Match and a strict body', async () => {
    const body = {
      clientRequestId: `sel-${randomUUID()}`,
      attemptId: g.attempts[0]!.id,
      terminalSeq: g.attempts[0]!.output.terminal!.seq,
      outputDigest: g.attempts[0]!.output.manifestDigest,
    };
    expect((await w.alice.post(`/v1/comparison-groups/${g.id}/selection`, body, w.h)).status).toBe(
      428,
    );
    expect((await w.alice.post(`/v1/comparison-groups/${g.id}/stop`, {}, w.h)).status).toBe(428);
    const stale = await w.alice.post(`/v1/comparison-groups/${g.id}/selection`, body, {
      ...w.h,
      'If-Match': `"${g.revision + 3}"`,
    });
    expect(stale.status).toBe(412);
    const extra = await w.alice.post(
      `/v1/comparison-groups/${g.id}/selection`,
      { ...body, tenantId: w.tenant },
      { ...w.h, 'If-Match': `"${g.revision}"` },
    );
    expect(extra.status).toBe(400);
    expect(
      (
        await w.alice.post(
          `/v1/tasks/${w.task}/comparison-groups/preview`,
          { ...w.attemptsBody(), companyId: w.p.company },
          w.h,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await w.alice.post(
          `/v1/tasks/${w.task}/comparison-groups/preview`,
          { attempts: [w.attemptsBody().attempts[0]] },
          w.h,
        )
      ).status,
    ).toBe(400);
  });

  it('hides everything from a suspended member', async () => {
    // dave is the reviewer and an eligible selector until suspended.
    const dave = MemberList.parse(
      (await w.alice.get(`/v1/tenants/${w.tenant}/members`).expect(200)).body,
    ).items.find((m) => m.userId === w.ids.dave)!;
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Left' },
        { 'If-Match': `"${dave.version}"` },
      )
      .expect(200);
    expect((await w.dave.get(`/v1/comparison-groups/${g.id}`, w.h)).status).toBe(404);
    const sel = await w.select(w.dave, g, g.attempts[0]!);
    expect(sel.status).toBe(404);
    // A suspended member's earlier opens do not let anyone else select: alice still must open.
    const unopened = await w.select(w.alice, g, g.attempts[0]!);
    expect(unopened.status).toBe(409);
    expect(unopened.body.code).toBe('comparison_evidence_unopened');
  });
});
