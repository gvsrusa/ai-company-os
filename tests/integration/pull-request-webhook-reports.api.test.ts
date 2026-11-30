import { githubTransport } from '../support/github-transport.js';
import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChangesPage, InvitationCreated, PullRequest } from '@aicos/contracts';
import {
  GitHubRepositoryService,
  signGitHubPayload,
  tenantSecretPrefix,
} from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0121: verified GitHub `pull_request` deliveries that report a tracked pull request closed
 * or reopened are kept as reports and shown in "Changes since" with the sender GitHub named, the
 * receipt time and the last refreshed state, kept apart. They never change the refreshed
 * observation that review and merge controls use. A report is associated with a later state
 * change only when the first change read after it reached the reported state with no other
 * report in between.
 *
 * GitHub is a local stand-in for its REST API (pulls, check runs); the real adapter talks HTTP
 * to it. Everything else is real: PostgreSQL with RLS, Keycloak tokens.
 */
let transport: Awaited<ReturnType<typeof githubTransport>>;
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const hookSecret = `test-only-hook-${randomUUID()}`;
const REPO_ID = 4242;
const since = new Date(Date.now() - 60_000).toISOString();

interface Gh {
  head: string;
  state: 'open' | 'closed';
  mergedAt: string | null;
  mergedBy: string | null;
  mergeCommit: string | null;
}
const github = {
  server: undefined as Server | undefined,
  url: '',
  prs: new Map<number, Gh>(),
  reads: new Map<number, number>(),
  /** Holds a pull request read (its body already taken) until the returned promise settles. */
  gate: undefined as ((n: number, read: number) => Promise<void> | undefined) | undefined,
};
const body = (n: number, g: Gh) => ({
  number: n,
  html_url: `https://github.com/acme/orders/pull/${n}`,
  state: g.state,
  merged_at: g.mergedAt,
  merge_commit_sha: g.mergeCommit,
  merged_by: g.mergedBy ? { login: g.mergedBy } : null,
  head: { ref: 'work', sha: g.head },
  base: { ref: 'main' },
});
const merge = (n: number, by: string | null = 'octo-cat') =>
  Object.assign(github.prs.get(n)!, {
    state: 'closed',
    mergedAt: '2026-11-28T10:00:00Z',
    mergedBy: by,
    mergeCommit: sha('c'),
  });
const setState = (n: number, state: 'open' | 'closed') =>
  Object.assign(github.prs.get(n)!, { state, mergedAt: null, mergedBy: null, mergeCommit: null });

const refresh = async (pr: string, as: ApiClient = dave) =>
  PullRequest.parse(
    (await as.at(native.publicUrl).post(`/v1/pull-requests/${pr}/refresh`, {}, h).expect(200)).body,
  );
const changesOf = async (pr: string) =>
  (
    await db.su.query<{
      id: string;
      from_state: string;
      to_state: string;
      via: string;
      actor_type: string;
      actor_id: string;
      observed_at: Date;
      created_at: Date;
      provider_head_sha: string;
      provider_merged_by: string | null;
      provider_merge_commit_sha: string | null;
      provider_merged_at: Date | null;
    }>(
      `SELECT * FROM pull_request_state_changes WHERE pull_request_id = $1 ORDER BY created_at, id`,
      [pr],
    )
  ).rows;

type Page = ReturnType<typeof ChangesPage.parse>;
type Item = Page['items'][number];
const feedUrl = (company: string, q: Record<string, string | string[]> = {}) => {
  const sp = new URLSearchParams({ since });
  for (const [k, v] of Object.entries(q)) for (const x of [v].flat()) sp.append(k, x);
  return `/v1/companies/${company}/changes?${sp}`;
};
const feed = async (q: Record<string, string | string[]> = {}, company = p.company) =>
  ChangesPage.parse((await alice.get(feedUrl(company, q), h).expect(200)).body);

let prNumber = 0;
const newPr = async () => {
  prNumber += 1;
  const head = sha(String(prNumber % 10));
  github.prs.set(prNumber, {
    head,
    state: 'open',
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
  });
  const id = (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open',now() - interval '1 minute') RETURNING id`,
      [
        p.tenant,
        p.company,
        ids.repo,
        ids.task,
        ids.run,
        prNumber,
        `https://github.com/acme/orders/pull/${prNumber}`,
        head,
        sha('f'),
      ],
    )
  ).rows[0]!.id;
  return { id, number: prNumber, head };
};

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path] = (req.url ?? '').split('?') as [string];
    const reply = (status: number, b: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    const pull = /^\/repos\/acme\/orders\/pulls\/(\d+)$/.exec(path);
    if (req.method === 'GET' && pull) {
      const n = Number(pull[1]);
      const g = github.prs.get(n);
      if (!g) return reply(404, { message: 'Not Found' });
      const read = (github.reads.get(n) ?? 0) + 1;
      github.reads.set(n, read);
      // What GitHub said when the read arrived, even if the answer is held.
      const snapshot = body(n, g);
      const wait = github.gate?.(n, read);
      if (wait) return void wait.then(() => reply(200, snapshot));
      return reply(200, snapshot);
    }
    if (
      req.method === 'GET' &&
      /^\/repos\/acme\/orders\/commits\/[0-9a-f]{40}\/check-runs$/.test(path)
    )
      return reply(200, { total_count: 0, check_runs: [] });
    return reply(404, { message: 'Not Found' });
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  db = await createTestDatabase();
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
    // Only the refreshes the tests make; no background reconciliation between steps.
    env: { RECONCILIATION_SCHEDULER: 'false' },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'pr-reports');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.bobTenant = await createTenant(bob, 'pr-reports-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };

  const prefix = tenantSecretPrefix(tenant);
  ids.tokenVar = `${prefix}GH_TOKEN`;
  ids.hookVar = `${prefix}GH_HOOK`;
  process.env[ids.tokenVar] = 'test-only-token';
  process.env[ids.hookVar] = hookSecret;
  native = await startNative(db.runtimeUrl, transport.env);
  ids.connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        {
          displayName: 'GitHub',
          credentialRef: `env:${ids.tokenVar}`,
          webhookSecretRef: `env:${ids.hookVar}`,
        },
        h,
      )
      .expect(201)
  ).body.id;
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/orders' },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [ids.connection],
  );
  await db.su.query(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', provider_repo_id = $3, observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection, String(REPO_ID)],
  );
  ids.task = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title: 'Ship order export', repositoryId: ids.repo },
        h,
      )
      .expect(201)
  ).body.id;
  const agent = await db.su.query<{ id: string }>(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'pr-agent','Devi','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
    [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
  );
  ids.agent = agent.rows[0]!.id;
  ids.run = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
      [ids.task, ids.agent, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
    )
  ).rows[0]!.id;
  ids.otherCompany = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
      .expect(201)
  ).body.id;
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  for (const v of [ids.tokenVar, ids.hookVar]) if (v) Reflect.deleteProperty(process.env, v);
});

type Report = {
  action: 'closed' | 'reopened' | 'edited';
  number: number;
  sender?: unknown;
  merged?: boolean;
  updatedAt?: string;
  repo?: string;
  repoId?: number;
  delivery?: string;
  secret?: string;
};
/** Sends one signed `pull_request` delivery; returns its delivery id and the HTTP answer. */
const deliver = async (r: Report) => {
  const delivery = r.delivery ?? `d-${randomUUID()}`;
  const payload = Buffer.from(
    JSON.stringify({
      action: r.action,
      number: r.number,
      pull_request: {
        number: r.number,
        state: r.action === 'closed' ? 'closed' : 'open',
        ...(r.merged !== undefined ? { merged: r.merged } : {}),
        ...(r.updatedAt ? { updated_at: r.updatedAt } : {}),
      },
      repository: { full_name: r.repo ?? 'acme/orders', id: r.repoId ?? REPO_ID },
      ...(r.sender !== undefined ? { sender: { login: r.sender } } : {}),
    }),
  );
  const res = await request(native.publicUrl)
    .post(`/webhooks/github/${ids.connection}`)
    .set('Content-Type', 'application/json')
    .set('X-GitHub-Event', 'pull_request')
    .set('X-GitHub-Delivery', delivery)
    .set('X-Hub-Signature-256', signGitHubPayload(payload, r.secret ?? hookSecret))
    .send(payload.toString('utf8'));
  return { delivery, status: res.status, body: res.body as { status?: string } };
};
const reportsOf = async (pr: string) =>
  (
    await db.su.query<{
      id: string;
      action: string;
      delivery_id: string;
      sender_login: string | null;
      reported_merged: boolean | null;
      reported_at: Date | null;
      connection_id: string;
      repository_id: string;
      number: number;
    }>(
      `SELECT * FROM pull_request_webhook_events WHERE pull_request_id = $1 ORDER BY received_at, id`,
      [pr],
    )
  ).rows;
/** The refreshed observation review receipts and merge requests are built from. */
const row = async (pr: string) =>
  (
    await db.su.query<{
      state: string;
      head_sha: string;
      checks_status: string;
      checks: unknown;
      observed_at: Date;
    }>(
      `SELECT state, head_sha, checks_status, checks, observed_at FROM pull_requests WHERE id = $1`,
      [pr],
    )
  ).rows[0]!;
const reported = async (pr: string) =>
  (await feed({ limit: '100' })).items.filter(
    (i) => i.kind === 'pull_request_reported' && i.subject.id === pr,
  );
const detailOf = (i: Item) => {
  if (i.detail.kind !== 'pull_request_reported') throw new Error('not a report');
  return i.detail;
};

describe('pull request close and reopen reports (ADR-0121)', () => {
  it('close then reopen between two open reads: both reports appear, the state stays open', async () => {
    const pr = await newPr();
    expect((await refresh(pr.id)).state).toBe('open');
    const before = await row(pr.id);
    const a = await deliver({
      action: 'closed',
      number: pr.number,
      sender: 'octo-cat',
      merged: false,
      updatedAt: '2026-11-29T09:00:00Z',
    });
    const b = await deliver({
      action: 'reopened',
      number: pr.number,
      sender: 'octo-cat',
      updatedAt: '2026-11-29T09:01:00Z',
    });
    expect([a.status, b.status]).toEqual([202, 202]);
    // The reports never touch the refreshed observation.
    expect(await row(pr.id)).toEqual(before);
    expect((await refresh(pr.id)).state).toBe('open');
    expect(await changesOf(pr.id)).toEqual([]);
    const rows = await reportsOf(pr.id);
    expect(rows.map((r) => `${r.action}:${r.delivery_id}`)).toEqual([
      `closed:${a.delivery}`,
      `reopened:${b.delivery}`,
    ]);
    for (const r of rows)
      expect(r).toMatchObject({
        connection_id: ids.connection,
        repository_id: ids.repo,
        number: pr.number,
        sender_login: 'octo-cat',
      });
    const items = await reported(pr.id);
    expect(items.map((i) => i.source.id)).toEqual(rows.map((r) => r.id));
    const refreshedAt = (await row(pr.id)).observed_at;
    expect(items[0]).toMatchObject({
      source: { type: 'pull_request_webhook_event' },
      actorType: 'service',
      actorId: ids.connection,
      task: { id: ids.task },
      subject: { type: 'pull_request', id: pr.id, title: `#${pr.number}` },
      detail: {
        kind: 'pull_request_reported',
        number: pr.number,
        action: 'closed',
        merged: false,
        sender: 'octo-cat',
        deliveryId: a.delivery,
        reportedAt: '2026-11-29T09:00:00.000Z',
        refreshedState: 'open',
        refreshedAt: refreshedAt.toISOString(),
        confirmedBy: null,
      },
    });
    expect(items[1]!.detail).toMatchObject({ action: 'reopened', merged: null, confirmedBy: null });
    // The entry's time is the receipt, apart from GitHub's time and the refreshed read.
    for (const i of items) expect(i.at).toBe(detailOf(i).receivedAt);
  });

  it('a replayed delivery is recorded once', async () => {
    const pr = await newPr();
    const first = await deliver({ action: 'closed', number: pr.number, sender: 'octo-cat' });
    const again = await deliver({
      action: 'closed',
      number: pr.number,
      sender: 'octo-cat',
      delivery: first.delivery,
    });
    expect(first.body.status).toBe('recorded');
    expect(again.body.status).toBe('duplicate');
    expect(await reportsOf(pr.id)).toHaveLength(1);
    expect(await reported(pr.id)).toHaveLength(1);
  });

  it('reversed arrival keeps both reports with GitHub’s own times; an absent or invalid sender is none', async () => {
    const pr = await newPr();
    await deliver({ action: 'reopened', number: pr.number, updatedAt: '2026-11-29T10:05:00Z' });
    await deliver({
      action: 'closed',
      number: pr.number,
      updatedAt: '2026-11-29T10:00:00Z',
      sender: '<b>not-a-login</b>',
    });
    const items = await reported(pr.id);
    expect(
      items.map((i) => {
        const d = detailOf(i);
        return [d.action, d.reportedAt, d.sender, d.refreshedState];
      }),
    ).toEqual([
      ['reopened', '2026-11-29T10:05:00.000Z', null, 'open'],
      ['closed', '2026-11-29T10:00:00.000Z', null, 'open'],
    ]);
    expect((await row(pr.id)).state).toBe('open');
  });

  it('a later refresh confirms a matching report; a stale close after the merge never rewinds it', async () => {
    const pr = await newPr();
    const merged = await deliver({
      action: 'closed',
      number: pr.number,
      merged: true,
      sender: 'octo-cat',
    });
    merge(pr.number);
    expect((await refresh(pr.id)).state).toBe('merged');
    const [change] = await changesOf(pr.id);
    expect(change).toMatchObject({ from_state: 'open', to_state: 'merged' });
    // A close GitHub sent earlier arrives late, after the merge was read.
    const stale = await deliver({ action: 'closed', number: pr.number, merged: false });
    expect((await row(pr.id)).state).toBe('merged');
    expect(await changesOf(pr.id)).toHaveLength(1);
    const items = await reported(pr.id);
    const byDelivery = new Map(items.map((i) => [detailOf(i).deliveryId, detailOf(i)]));
    expect(byDelivery.get(merged.delivery)).toMatchObject({
      merged: true,
      refreshedState: 'merged',
      confirmedBy: { changeId: change!.id, observedAt: change!.observed_at.toISOString() },
    });
    expect(byDelivery.get(stale.delivery)).toMatchObject({
      merged: false,
      refreshedState: 'merged',
      confirmedBy: null,
    });
    // The webhook flagged it; the next refresh reads GitHub again and stays merged.
    expect((await refresh(pr.id)).state).toBe('merged');
    expect(await changesOf(pr.id)).toHaveLength(1);
  });

  it('no association when another report arrived before the read', async () => {
    const pr = await newPr();
    await deliver({ action: 'closed', number: pr.number });
    await deliver({ action: 'reopened', number: pr.number });
    await deliver({ action: 'closed', number: pr.number });
    setState(pr.number, 'closed');
    await refresh(pr.id);
    const items = await reported(pr.id);
    // Only the last close is the one the read can be tied to.
    expect(items.map((i) => detailOf(i).confirmedBy !== null)).toEqual([false, false, true]);
  });

  it('refuses an invalid signature, another repository, another repository id and other actions', async () => {
    const pr = await newPr();
    const bad = await deliver({ action: 'closed', number: pr.number, secret: 'wrong-secret' });
    expect(bad.status).toBe(401);
    const other = await deliver({ action: 'closed', number: pr.number, repo: 'acme/other' });
    expect(other.status).toBe(202);
    const renamed = await deliver({ action: 'closed', number: pr.number, repoId: REPO_ID + 1 });
    expect(renamed.status).toBe(202);
    const edited = await deliver({ action: 'edited', number: pr.number });
    expect(edited.status).toBe(202);
    expect(await reportsOf(pr.id)).toEqual([]);
    expect(await reported(pr.id)).toEqual([]);
    const known = await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM webhook_deliveries WHERE delivery_id = $1`,
      [bad.delivery],
    );
    expect(known.rows[0]!.n).toBe(0);
  });

  it('a report alone satisfies no review or merge control', async () => {
    const pr = await newPr();
    await refresh(pr.id);
    const before = await row(pr.id);
    await deliver({ action: 'closed', number: pr.number, merged: true, sender: 'octo-cat' });
    // The stored observation review receipts and merge requests read is unchanged.
    expect(await row(pr.id)).toEqual(before);
    expect(await changesOf(pr.id)).toEqual([]);
    const read = PullRequest.parse(
      (await alice.get(`/v1/pull-requests/${pr.id}`, h).expect(200)).body,
    );
    expect(read.state).toBe('open');
    expect(read.headSha).toBe(before.head_sha);
    const evidence = (await alice.get(`/v1/tasks/${ids.task}/evidence`, h).expect(200)).body as {
      pullRequests: { id: string; state: string }[];
    };
    expect(evidence.pullRequests.find((x) => x.id === pr.id)?.state).toBe('open');
  });

  it('reports are tenant- and company-scoped, written only by the webhook definer, and immutable', async () => {
    const pr = await newPr();
    const d = await deliver({ action: 'closed', number: pr.number });
    await bob.get(feedUrl(p.company), bh).expect(404);
    await bob.get(feedUrl(p.company), h).expect(404);
    expect((await feed({ limit: '100' }, ids.otherCompany)).items).toEqual([]);
    const analytics = await feed({ project: p.analyticsProject, limit: '100' });
    expect(analytics.items.some((i) => i.kind === 'pull_request_reported')).toBe(false);
    // An auditor reads them.
    const audited = ChangesPage.parse(
      (await carol.get(feedUrl(p.company, { limit: '100' }), h).expect(200)).body,
    );
    expect(
      audited.items.some((i) => i.kind === 'pull_request_reported' && i.subject.id === pr.id),
    ).toBe(true);
    const [r] = await reportsOf(pr.id);
    await expect(
      db.su.query(`UPDATE pull_request_webhook_events SET action = 'reopened' WHERE id = $1`, [
        r!.id,
      ]),
    ).rejects.toThrow();
    // The runtime role cannot write reports directly, nor forge one through the definer.
    const rt = new pg.Client({ connectionString: db.runtimeUrl });
    await rt.connect();
    try {
      await expect(
        rt.query(
          `INSERT INTO pull_request_webhook_events (tenant_id, company_id, pull_request_id, connection_id, repository_id, delivery_id, number, action)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'closed')`,
          [p.tenant, p.company, pr.id, ids.connection, ids.repo, d.delivery, pr.number],
        ),
      ).rejects.toThrow(/permission denied/);
      const forged = await rt.query<{ n: number }>(
        `SELECT auth.record_pull_request_event($1::uuid, 'never-delivered', 'acme/orders', NULL, $2::integer, 'reopened', NULL, 'mallory', NULL) AS n`,
        [ids.connection, pr.number],
      );
      expect(forged.rows[0]!.n).toBe(0);
      // A recorded delivery cannot be reused for another action.
      const reused = await rt.query<{ n: number }>(
        `SELECT auth.record_pull_request_event($1::uuid, $2, 'acme/orders', NULL, $3::integer, 'reopened', NULL, 'mallory', NULL) AS n`,
        [ids.connection, d.delivery, pr.number],
      );
      expect(reused.rows[0]!.n).toBe(0);
    } finally {
      await rt.end();
    }
    expect(await reportsOf(pr.id)).toHaveLength(1);
  });
});
