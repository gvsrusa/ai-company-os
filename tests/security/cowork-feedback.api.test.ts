import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { FeedbackOverview, FeedbackReport } from '@aicos/contracts';
import { startRustApi } from '../support/native-api.js';
import { PNG, feedbackEnv, feedbackWorld, type FeedbackWorld } from '../support/feedback.js';

/**
 * Cowork 27 security negatives (ADR-0239), with real Keycloak principals and RLS under
 * app_runtime: unauthenticated callers, suspended membership, the auditor and member roles,
 * another person in the same tenant, a foreign tenant, mismatched company ids, account switch,
 * stale revisions, idempotency misuse, a deployment without loopback targets, and the table
 * policies themselves. Nothing leaves the machine: the intake is a loopback stand-in.
 */
let w: FeedbackWorld;
let mine: FeedbackReport;

const memberVersion = async (user: string) =>
  (
    await w.q<{ version: number }>(
      'SELECT version FROM memberships WHERE tenant_id=$1 AND user_id=$2',
      [w.tenant, user],
    )
  )[0]!.version;
const suspend = async (on: boolean) =>
  w.alice
    .post(
      `/v1/tenants/${w.tenant}/members/${w.ids.dave}/${on ? 'suspension' : 'reinstatement'}`,
      { reason: on ? 'Away' : 'Back' },
      { 'If-Match': `"${await memberVersion(w.ids.dave!)}"` },
    )
    .expect(200);

beforeAll(async () => {
  w = await feedbackWorld('fb-sec');
  mine = await w.draft(w.alice, { contact: 'alice@alpha.test' });
}, 240_000);
afterAll(async () => {
  await w?.close();
});

const routes = (id: string, company: string) =>
  [
    ['get', `/v1/companies/${company}/feedback`],
    ['put', `/v1/companies/${company}/feedback/destination`],
    ['post', `/v1/companies/${company}/feedback/reports`],
    ['get', `/v1/feedback/reports/${id}`],
    ['patch', `/v1/feedback/reports/${id}`],
    ['get', `/v1/feedback/reports/${id}/screenshot`],
    ['put', `/v1/feedback/reports/${id}/screenshot`],
    ['post', `/v1/feedback/reports/${id}/preview`],
    ['post', `/v1/feedback/reports/${id}/discard`],
    ['post', `/v1/feedback/reports/${id}/submit`],
    ['post', `/v1/feedback/reports/${id}/reconcile`],
  ] as const;

describe('who may report, read and configure', () => {
  it('requires authentication on every route', async () => {
    for (const [method, path] of routes(mine.id, w.company)) {
      const res =
        method === 'get'
          ? await w.api.anon.get(path, w.h)
          : await w.api.anon[method](path, {}, w.h);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('an auditor reads the destination but cannot report or configure', async () => {
    const view = FeedbackOverview.parse(
      (await w.carol.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    expect(view.viewer).toEqual({ canReport: false, canConfigure: false });
    expect(view.destination).toMatchObject({
      intakeUrl: null,
      tokenRef: null,
      acceptanceKeyRef: null,
    });
    await w.carol
      .post(
        `/v1/companies/${w.company}/feedback/reports`,
        { module: 'other', description: 'x' },
        w.h,
      )
      .expect(403);
    await w.carol
      .put(
        `/v1/companies/${w.company}/feedback/destination`,
        {
          label: 'x',
          intakeUrl: 'http://127.0.0.1:1/intake',
          tokenRef: 'env:SUPPORT_STANDIN_TOKEN',
          acceptanceKeyRef: 'env:SUPPORT_STANDIN_ACCEPT',
          expectedRevision: 1,
        },
        w.h,
      )
      .expect(403);
    await w.carol
      .post(`/v1/feedback/reports/${mine.id}/preview`, { expectedRevision: 1 }, w.h)
      .expect(403);
  });

  it('a member reports but cannot configure, and never sees the secret references', async () => {
    const view = FeedbackOverview.parse(
      (await w.dave.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    expect(view.viewer).toEqual({ canReport: true, canConfigure: false });
    expect(view.destination?.tokenRef).toBeNull();
    const owner = FeedbackOverview.parse(
      (await w.alice.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    expect(owner.destination?.tokenRef).toBe('env:SUPPORT_STANDIN_TOKEN');
    await w.dave
      .put(
        `/v1/companies/${w.company}/feedback/destination`,
        {
          label: 'Mine now',
          intakeUrl: 'http://127.0.0.1:1/intake',
          tokenRef: 'env:SUPPORT_STANDIN_TOKEN',
          acceptanceKeyRef: 'env:SUPPORT_STANDIN_ACCEPT',
          expectedRevision: owner.destination!.revision,
        },
        w.h,
      )
      .expect(403);
  });

  it('refuses secret references outside the organization and raw secrets', async () => {
    const owner = FeedbackOverview.parse(
      (await w.alice.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    const put = (tokenRef: string) =>
      w.alice.put(
        `/v1/companies/${w.company}/feedback/destination`,
        {
          label: 'x',
          intakeUrl: w.intake.url,
          tokenRef,
          acceptanceKeyRef: 'env:SUPPORT_STANDIN_ACCEPT',
          expectedRevision: owner.destination!.revision,
        },
        w.h,
      );
    expect((await put('env:DATABASE_URL').expect(400)).body.errors[0].path).toBe('tokenRef');
    await put('raw-bearer-token').expect(400);
    await w.alice
      .put(
        `/v1/companies/${w.company}/feedback/destination`,
        {
          label: 'x',
          intakeUrl: 'https://user:pw@support.example.com/',
          tokenRef: 'env:SUPPORT_STANDIN_TOKEN',
          acceptanceKeyRef: 'env:SUPPORT_STANDIN_ACCEPT',
          expectedRevision: owner.destination!.revision,
        },
        w.h,
      )
      .expect(400);
    // A stale destination revision changes nothing.
    await w.alice
      .put(
        `/v1/companies/${w.company}/feedback/destination`,
        {
          label: 'x',
          intakeUrl: w.intake.url,
          tokenRef: 'env:SUPPORT_STANDIN_TOKEN',
          acceptanceKeyRef: 'env:SUPPORT_STANDIN_ACCEPT',
          expectedRevision: owner.destination!.revision + 5,
        },
        w.h,
      )
      .expect(412);
  });
});

describe('a report is its person’s own', () => {
  it('another person in the tenant, even an owner of the company, cannot see or act on it', async () => {
    const daves = await w.draft(w.dave);
    const rev = { expectedRevision: daves.revision };
    const bodies: Record<string, object> = {
      '': { ...rev, module: 'runs' },
      '/screenshot': { ...rev, contentType: 'image/png', dataBase64: PNG.toString('base64') },
      '/preview': rev,
      '/discard': rev,
      '/submit': { ...rev, payloadDigest: `sha256:${'a'.repeat(64)}`, destinationRevision: 1 },
      '/reconcile': { attemptId: randomUUID() },
    };
    for (const [method, path] of routes(daves.id, w.company).slice(3)) {
      const body = bodies[path.slice(`/v1/feedback/reports/${daves.id}`.length)]!;
      const res =
        method === 'get'
          ? await w.alice.get(path, w.h)
          : await w.alice[method](path, body, { ...w.h, 'Idempotency-Key': `k-${randomUUID()}` });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const listed = FeedbackOverview.parse(
      (await w.alice.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    expect(listed.reports.map((r) => r.id)).not.toContain(daves.id);
    expect(listed.reports.map((r) => r.id)).toContain(mine.id);
  });

  it('a foreign tenant and mismatched company or tenant ids see nothing', async () => {
    // bob owns tenant B; his tenant context never reaches tenant A's report.
    await w.bob.get(`/v1/feedback/reports/${mine.id}`, w.hB).expect(404);
    // Account switch: alice is not a member of tenant B, so her report is not readable there.
    expect([403, 404]).toContain(
      (await w.alice.get(`/v1/feedback/reports/${mine.id}`, w.hB)).status,
    );
    // A company of tenant B named under tenant A's context does not exist there.
    await w.alice
      .post(
        `/v1/companies/${w.foreign}/feedback/reports`,
        { module: 'other', description: 'x' },
        w.h,
      )
      .expect(404);
    await w.alice.get(`/v1/companies/${w.foreign}/feedback`, w.h).expect(404);
    await w.alice.get(`/v1/companies/${randomUUID()}/feedback`, w.h).expect(404);
    // bob (a member of A) does not see alice's report in A either.
    await w.bob.get(`/v1/feedback/reports/${mine.id}`, w.h).expect(404);
    // Body-supplied ids are not authority: the person and company come from the session/path.
    await w.alice
      .post(
        `/v1/companies/${w.company}/feedback/reports`,
        { module: 'other', description: 'x', companyId: w.foreign },
        w.h,
      )
      .expect(400);
  });

  it('a suspended member loses access until reinstated', async () => {
    const r = await w.draft(w.dave);
    const p = await w.preview(w.dave, r);
    await suspend(true);
    try {
      expect([403, 404]).toContain((await w.dave.get(`/v1/feedback/reports/${r.id}`, w.h)).status);
      const sends = w.intake.received.length;
      const res = await w.submit(w.dave, r, p);
      expect([403, 404]).toContain(res.status);
      expect(w.intake.received.length).toBe(sends);
    } finally {
      await suspend(false);
    }
    expect(FeedbackReport.parse((await w.submit(w.dave, r, p).expect(201)).body).delivery).toBe(
      'delivered',
    );
  });
});

describe('stale input and idempotency', () => {
  it('refuses stale revisions on every mutation', async () => {
    const r = await w.draft(w.alice);
    const stale = { expectedRevision: r.revision + 3 };
    await w.alice
      .patch(`/v1/feedback/reports/${r.id}`, { ...stale, module: 'runs' }, w.h)
      .expect(412);
    await w.alice.post(`/v1/feedback/reports/${r.id}/preview`, stale, w.h).expect(412);
    await w.alice.post(`/v1/feedback/reports/${r.id}/discard`, stale, w.h).expect(412);
    await w.alice
      .put(
        `/v1/feedback/reports/${r.id}/screenshot`,
        { ...stale, contentType: 'image/png', dataBase64: PNG.toString('base64') },
        w.h,
      )
      .expect(412);
  });

  it('a submission requires an Idempotency-Key and strict bodies', async () => {
    const r = await w.draft(w.alice);
    const p = await w.preview(w.alice, r);
    const body = {
      expectedRevision: r.revision,
      payloadDigest: p.payloadDigest,
      destinationRevision: p.destination!.revision,
    };
    const res = await w.alice.post(`/v1/feedback/reports/${r.id}/submit`, body, w.h).expect(400);
    expect(res.body.errors.map((e: { path: string }) => e.path)).toContain('Idempotency-Key');
    await w.alice
      .post(
        `/v1/feedback/reports/${r.id}/submit`,
        { ...body, destinationUrl: 'http://127.0.0.1:1' },
        { ...w.h, 'Idempotency-Key': `k-${randomUUID()}` },
      )
      .expect(400);
    // A key that already claimed an attempt for another report is a key reuse.
    const key = `k-${randomUUID()}`;
    await w.submit(w.alice, r, p, key).expect(201);
    const other = await w.draft(w.alice);
    const op = await w.preview(w.alice, other);
    await w.submit(w.alice, other, op, key).expect(422);
  });

  it('a deployment without loopback targets sends nothing anywhere', async () => {
    const live = await startRustApi(w.db, {
      env: { ...feedbackEnv(), ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'false' },
    });
    try {
      const alice = await live.as('alice@alpha.test');
      const view = FeedbackOverview.parse(
        (await alice.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
      );
      expect(view.destination?.available).toBe(false);
      const r = FeedbackReport.parse(
        (
          await alice
            .post(
              `/v1/companies/${w.company}/feedback/reports`,
              { module: 'other', description: 'x' },
              w.h,
            )
            .expect(201)
        ).body,
      );
      const p = (
        await alice
          .post(`/v1/feedback/reports/${r.id}/preview`, { expectedRevision: 1 }, w.h)
          .expect(200)
      ).body;
      expect(p.blockedBy).toBe('support_destination_unavailable');
      const sends = w.intake.received.length;
      const res = await alice
        .post(
          `/v1/feedback/reports/${r.id}/submit`,
          {
            expectedRevision: 1,
            payloadDigest: p.payloadDigest,
            destinationRevision: p.destination.revision,
          },
          { ...w.h, 'Idempotency-Key': `k-${randomUUID()}` },
        )
        .expect(409);
      expect(res.body.code).toBe('support_destination_unavailable');
      expect(w.intake.received.length).toBe(sends);
    } finally {
      await live.close();
    }
  });
});

describe('database policies', () => {
  it('every feedback table forces row level security with tenant and active membership checks', async () => {
    const tables = [
      'feedback_destinations',
      'feedback_reports',
      'feedback_screenshots',
      'feedback_delivery_attempts',
    ];
    const rls = await w.q<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      'SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1) ORDER BY relname',
      [tables],
    );
    expect(rls).toHaveLength(4);
    expect(rls.every((t) => t.relrowsecurity && t.relforcerowsecurity)).toBe(true);
    const policies = await w.q<{
      tablename: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT tablename, qual, with_check FROM pg_policies WHERE tablename = ANY($1) AND 'app_runtime' = ANY(roles)`,
      [tables],
    );
    expect(policies.length).toBeGreaterThanOrEqual(12);
    for (const p of policies) {
      const text = `${p.qual ?? ''} ${p.with_check ?? ''}`;
      expect(text, p.tablename).toContain('current_tenant_id()');
      expect(text, p.tablename).toContain('is_active_member()');
    }
  });

  it('the database keeps a discarded report final', async () => {
    const r = await w.draft(w.alice);
    await w.q(
      "UPDATE feedback_reports SET status='discarded', description=NULL, contact=NULL, diagnostics='[]', finished_at=now() WHERE id=$1",
      [r.id],
    );
    await expect(
      w.q("UPDATE feedback_reports SET module='runs' WHERE id=$1", [r.id]),
    ).rejects.toThrow(/final/);
  });
});
