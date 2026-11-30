import { startNative, stopNative } from '../support/native-api.js';
import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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
 * ADR-0116: observed pull request closes, reopens and merges. A refresh that wins (ADR-0071
 * ordering) and changes the stored state appends one immutable state change in the same
 * transaction, compared with the row it locked; the company "Changes since" feed shows it under
 * the pull request's task, naming who caused the read apart from the login GitHub reports as
 * the merger. A webhook only flags the pull request for refresh.
 *
 * GitHub is a local stand-in for its REST API (pulls, check runs); the real adapter talks HTTP
 * to it. Everything else is real: PostgreSQL with RLS, Keycloak tokens.
 */
let native: Awaited<ReturnType<typeof startNative>>;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let db: TestDatabase;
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
const stored = async (pr: string) =>
  (
    await db.su.query<{ state: string; needs_refresh: boolean }>(
      `SELECT state, needs_refresh FROM pull_requests WHERE id = $1`,
      [pr],
    )
  ).rows[0]!;

type Page = ReturnType<typeof ChangesPage.parse>;
type Item = Page['items'][number];
const key = (i: Item) => `${i.source.type}:${i.source.id}`;
const feedUrl = (company: string, q: Record<string, string | string[]> = {}) => {
  const sp = new URLSearchParams({ since });
  for (const [k, v] of Object.entries(q)) for (const x of [v].flat()) sp.append(k, x);
  return `/v1/companies/${company}/changes?${sp}`;
};
const feed = async (q: Record<string, string | string[]> = {}, company = p.company) =>
  ChangesPage.parse((await alice.get(feedUrl(company, q), h).expect(200)).body);
const walk = async (q: Record<string, string | string[]>, limit: number) => {
  const out: Item[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await feed({ ...q, limit: String(limit), ...(cursor ? { cursor } : {}) });
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
};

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
/** A gate: `held` resolves when the read arrives; `release` lets it answer. */
const gateOf = () => {
  let arrived!: () => void;
  let release!: () => void;
  const held = new Promise<void>((r) => (arrived = r));
  const open = new Promise<void>((r) => (release = r));
  return { held, release, wait: () => (arrived(), open) };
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
  tenant = await createTenant(alice, 'pr-states');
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
  ids.bobTenant = await createTenant(bob, 'pr-states-other');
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
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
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

describe('observed pull request state changes (ADR-0116)', () => {
  it('records a merge once across repeated refreshes; GitHub names the merger, the actor is the refresher', async () => {
    const pr = await newPr();
    // An unchanged state records nothing (the stored state is the baseline).
    await refresh(pr.id);
    expect(await changesOf(pr.id)).toEqual([]);
    merge(pr.number);
    const before = Date.now();
    expect((await refresh(pr.id)).state).toBe('merged');
    await refresh(pr.id);
    await refresh(pr.id, alice);
    const rows = await changesOf(pr.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      from_state: 'open',
      to_state: 'merged',
      via: 'refresh',
      actor_type: 'human',
      actor_id: ids.dave,
      provider_head_sha: pr.head,
      provider_merged_by: 'octo-cat',
      provider_merge_commit_sha: sha('c'),
    });
    expect(rows[0]!.provider_merged_at?.toISOString()).toBe('2026-11-28T10:00:00.000Z');
    // Observed time is when the winning read started, before it was recorded.
    expect(rows[0]!.observed_at.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(rows[0]!.observed_at.getTime()).toBeLessThanOrEqual(rows[0]!.created_at.getTime());

    const item = (await feed({ limit: '100' })).items.find((i) => i.source.id === rows[0]!.id);
    expect(item).toMatchObject({
      source: { type: 'pull_request_state_change', id: rows[0]!.id },
      kind: 'pull_request_state',
      actorType: 'human',
      actorId: ids.dave,
      project: { id: p.commerceProject, name: 'Commerce' },
      task: { id: ids.task, title: 'Ship order export' },
      subject: { type: 'pull_request', id: pr.id, title: `#${pr.number}` },
      detail: {
        kind: 'pull_request_state',
        number: pr.number,
        from: 'open',
        to: 'merged',
        headSha: pr.head,
        mergeCommitSha: sha('c'),
        mergedAt: '2026-11-28T10:00:00.000Z',
        mergedBy: 'octo-cat',
        via: 'refresh',
        observedAt: rows[0]!.observed_at.toISOString(),
      },
    });
    expect(item!.at).toBe(rows[0]!.created_at.toISOString());
  });

  it('close → reopen → close records three changes in order, without merge facts', async () => {
    const pr = await newPr();
    setState(pr.number, 'closed');
    await refresh(pr.id);
    await refresh(pr.id); // still closed: nothing new
    setState(pr.number, 'open');
    await refresh(pr.id, alice);
    setState(pr.number, 'closed');
    await refresh(pr.id);
    const rows = await changesOf(pr.id);
    expect(rows.map((r) => `${r.from_state}>${r.to_state}:${r.actor_id}`)).toEqual([
      `open>closed:${ids.dave}`,
      `closed>open:${ids.alice}`,
      `open>closed:${ids.dave}`,
    ]);
    for (const r of rows)
      expect(r).toMatchObject({
        provider_merged_by: null,
        provider_merge_commit_sha: null,
        provider_merged_at: null,
      });
    const items = (await feed({ limit: '100' })).items.filter(
      (i) => i.kind === 'pull_request_state' && i.subject.id === pr.id,
    );
    expect(items.map((i) => i.source.id)).toEqual(rows.map((r) => r.id));
    expect(items[1]!.detail).toMatchObject({ from: 'closed', to: 'open', mergedBy: null });
  });

  it('a stale open read that finishes after a newer merged read records nothing', async () => {
    const pr = await newPr();
    const g = gateOf();
    // The older refresh's second read sees "open" and is held.
    github.reads.set(pr.number, 0);
    github.gate = (n, read) => (n === pr.number && read === 2 ? g.wait() : undefined);
    const older = refresh(pr.id, dave);
    await g.held;
    github.gate = undefined;
    merge(pr.number);
    await refresh(pr.id, alice); // started later, finishes first: merged
    g.release();
    // The older read loses (ADR-0071) and returns the newer stored read.
    expect((await older).state).toBe('merged');
    const rows = await changesOf(pr.id);
    expect(rows.map((r) => `${r.from_state}>${r.to_state}:${r.actor_id}`)).toEqual([
      `open>merged:${ids.alice}`,
    ]);
    expect((await stored(pr.id)).state).toBe('merged');
  });

  it('a newer merged read that commits after an older open read records the merge once', async () => {
    const pr = await newPr();
    const a = gateOf();
    const b = gateOf();
    github.reads.set(pr.number, 0);
    github.gate = (n, read) =>
      n !== pr.number ? undefined : read === 2 ? a.wait() : read === 4 ? b.wait() : undefined;
    const older = refresh(pr.id, dave); // reads 1, 2 (open, held)
    await a.held;
    merge(pr.number);
    const newer = refresh(pr.id, alice); // reads 3, 4 (merged, held)
    await b.held;
    a.release();
    expect((await older).state).toBe('open');
    expect(await changesOf(pr.id)).toEqual([]);
    b.release();
    expect((await newer).state).toBe('merged');
    github.gate = undefined;
    const rows = await changesOf(pr.id);
    expect(rows.map((r) => `${r.from_state}>${r.to_state}:${r.actor_id}`)).toEqual([
      `open>merged:${ids.alice}`,
    ]);
  });

  it('a webhook only requests a refresh; the refresh records the change', async () => {
    const pr = await newPr();
    setState(pr.number, 'closed');
    const payload = Buffer.from(
      JSON.stringify({
        action: 'closed',
        number: pr.number,
        pull_request: { number: pr.number, state: 'closed', merged: true },
        repository: { full_name: 'acme/orders' },
      }),
    );
    await request(api.server)
      .post(`/webhooks/github/${ids.connection}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', `d-${randomUUID()}`)
      .set('X-Hub-Signature-256', signGitHubPayload(payload, hookSecret))
      .send(payload.toString('utf8'))
      .expect(202);
    // The delivery is not trusted for state: flagged, nothing observed, nothing in the feed.
    expect(await stored(pr.id)).toEqual({ state: 'open', needs_refresh: true });
    expect(await changesOf(pr.id)).toEqual([]);
    expect(
      (await feed({ limit: '100' })).items.some(
        (i) => i.kind === 'pull_request_state' && i.subject.id === pr.id,
      ),
    ).toBe(false);
    await refresh(pr.id);
    expect(await stored(pr.id)).toEqual({ state: 'closed', needs_refresh: false });
    // GitHub (not the delivery) said closed, not merged.
    expect((await changesOf(pr.id)).map((r) => `${r.from_state}>${r.to_state}`)).toEqual([
      'open>closed',
    ]);
  });

  it('applies company and project filters and pages equal timestamps across sources', async () => {
    const pr = await newPr();
    setState(pr.number, 'closed');
    await refresh(pr.id);
    setState(pr.number, 'open');
    await refresh(pr.id);
    const rows = await changesOf(pr.id);
    expect(rows).toHaveLength(2);
    // Arrange: both changes recorded at the instant the pull request was (immutable rows).
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(
        `UPDATE pull_request_state_changes SET created_at = (SELECT created_at FROM pull_requests WHERE id = $1) WHERE pull_request_id = $1`,
        [pr.id],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const all = await feed({ limit: '100' });
    const tied = all.items.filter((i) => i.subject.id === pr.id);
    expect(tied.map((i) => i.kind)).toEqual([
      'pull_request_opened',
      'pull_request_state',
      'pull_request_state',
    ]);
    expect(new Set(tied.map((i) => i.at)).size).toBe(1);
    expect(tied.slice(1).map((i) => i.source.id)).toEqual(rows.map((r) => r.id).sort());
    // One entry per page, and three per page: the same entries in the same order.
    expect((await walk({}, 1)).map(key)).toEqual(all.items.map(key));
    expect((await walk({}, 3)).map(key)).toEqual(all.items.map(key));
    // The project filter keeps them with their task's project only.
    const commerce = await feed({ project: p.commerceProject, limit: '100' });
    expect(commerce.items.filter((i) => i.kind === 'pull_request_state').length).toBe(
      all.items.filter((i) => i.kind === 'pull_request_state').length,
    );
    const analytics = await feed({ project: p.analyticsProject, limit: '100' });
    expect(analytics.items.some((i) => i.kind === 'pull_request_state')).toBe(false);
    // Another company of the same tenant does not see them.
    const globex = await feed({ limit: '100' }, ids.otherCompany);
    expect(globex.items).toEqual([]);
  });

  it('another tenant, a suspended member and an auditor cannot cause an observation', async () => {
    const pr = await newPr();
    setState(pr.number, 'closed');
    await bob.at(native.publicUrl).post(`/v1/pull-requests/${pr.id}/refresh`, {}, bh).expect(404);
    await bob.at(native.publicUrl).post(`/v1/pull-requests/${pr.id}/refresh`, {}, h).expect(404);
    await bob.get(feedUrl(p.company), bh).expect(404);
    const denied = await carol
      .at(native.publicUrl)
      .post(`/v1/pull-requests/${pr.id}/refresh`, {}, h)
      .expect(403);
    expect(denied.body.code).toBe('forbidden');
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, tenant],
    );
    try {
      await dave.at(native.publicUrl).post(`/v1/pull-requests/${pr.id}/refresh`, {}, h).expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, tenant],
      );
    }
    await alice
      .at(native.publicUrl)
      .post(`/v1/pull-requests/${randomUUID()}/refresh`, {}, h)
      .expect(404);
    expect(await changesOf(pr.id)).toEqual([]);
    expect((await stored(pr.id)).state).toBe('open');
    // An auditor reads the feed (read-only) and sees what members recorded.
    await refresh(pr.id);
    const audited = ChangesPage.parse(
      (await carol.get(feedUrl(p.company, { limit: '100' }), h).expect(200)).body,
    );
    expect(
      audited.items.filter((i) => i.kind === 'pull_request_state' && i.subject.id === pr.id),
    ).toHaveLength(1);
    // Observations are immutable (even to the owner role).
    const [row] = await changesOf(pr.id);
    await expect(
      db.su.query(`UPDATE pull_request_state_changes SET to_state = 'merged' WHERE id = $1`, [
        row!.id,
      ]),
    ).rejects.toThrow();
  });
});
