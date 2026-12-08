import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, RunBrowserSessions } from '@aicos/contracts';
import {
  memberVersion,
  previewWorld,
  reviewed,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import { StandInWorker, seedCitations } from '../support/browser-sessions.js';
import { asRuntime } from '../support/db.js';

/**
 * Cowork 13b security (ADR-0227 addendum): an isolated browser session belongs to the person who
 * opened it, is opened only from a citation the run's receipt recorded, is changed only at its
 * current version by a member who may start runs, and is reachable by a worker only through the
 * lease-checked worker functions. The run's search receipt events are arranged directly, as a
 * worker writes them (tests/integration/cowork-browser-sessions.api.test.ts starts from a real
 * recorded search). No browser runs: the worker is the local stand-in.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let worker: StandInWorker;
const base = (run: string) => `/v1/agent-runs/${run}/browser-sessions`;
const one = (id: string, verb = '') => `/v1/browser-sessions/${id}${verb ? `/${verb}` : ''}`;
const ifm = (v: number) => ({ ...w.h, 'If-Match': `"${v}"` });
const scope = () => ({ tenant: w.tenant, company: w.p.company, run: a.run.id });

function open(who = w.alice, citationRef = 1, toolSeq = 4) {
  return who.post(base(a.run.id), { toolSeq, citationRef }, w.h);
}

beforeAll(async () => {
  process.env.AICOS_BROWSER_SESSIONS = 'enabled';
  w = await previewWorld('browser-sessions-sec');
  a = await reviewed(w, 'Search A');
  await seedCitations(w.db.su, scope(), 4, [
    { ref: 1, url: 'https://docs.example/rls?token=private#part' },
    { ref: 2, url: 'https://other.example/2' },
    { ref: 3, url: 'http://10.0.0.7/internal' },
  ]);
  worker = await StandInWorker.connect(w.db.name);
}, 180_000);
afterAll(async () => {
  Reflect.deleteProperty(process.env, 'AICOS_BROWSER_SESSIONS');
  await worker?.close();
  await w?.api.close();
  await w?.db.drop();
});

describe('who may open and see a session', () => {
  it('requires a token and a tenant', async () => {
    expect(
      (await w.api.anon.post(base(a.run.id), { toolSeq: 4, citationRef: 1 }, w.h)).status,
    ).toBe(401);
    expect((await w.alice.post(base(a.run.id), { toolSeq: 4, citationRef: 1 })).status).toBe(400);
  });

  it('refuses the auditor and another tenant, and records nothing for them', async () => {
    const auditor = await w.carol.post(base(a.run.id), { toolSeq: 4, citationRef: 1 }, w.h);
    expect(auditor.status).toBe(403);
    expect(auditor.body.code).toBe('forbidden');
    expect([403, 404]).toContain(
      (await w.bob.post(base(a.run.id), { toolSeq: 4, citationRef: 1 }, w.h)).status,
    );
    expect(
      (await w.bob.post(base(a.run.id), { toolSeq: 4, citationRef: 1 }, { 'X-Tenant-Id': w.other }))
        .status,
    ).toBe(404);
    const n = await w.db.su.query('SELECT count(*)::int AS n FROM browser_sessions');
    expect(n.rows[0].n).toBe(0);
  });

  it('keeps a session to its own person: another member, an admin view or the auditor see nothing', async () => {
    const s = BrowserSession.parse((await open().expect(201)).body);
    expect(s.source.path).toBe('/rls');
    expect(JSON.stringify(s)).not.toContain('token=private');
    for (const who of [w.dave, w.carol]) {
      await who.get(one(s.id), w.h).expect(404);
      const list = RunBrowserSessions.parse((await who.get(base(a.run.id), w.h).expect(200)).body);
      expect(list.items).toEqual([]);
    }
    await w.dave.post(one(s.id, 'stop'), {}, ifm(s.version)).expect(404);
    expect((await w.carol.post(one(s.id, 'stop'), {}, ifm(s.version))).status).toBe(403);
    expect([403, 404]).toContain((await w.bob.get(one(s.id), { 'X-Tenant-Id': w.other })).status);
  });

  it('opens only a citation the run recorded, by its own run and tool sequence', async () => {
    for (const [toolSeq, ref] of [
      [4, 9],
      [5, 1],
      [6, 1],
      [99, 1],
    ])
      await open(w.alice, ref, toolSeq).expect(404);
    for (const body of [
      {},
      { toolSeq: 4 },
      { toolSeq: 4, citationRef: 0 },
      { toolSeq: 4, citationRef: 1, url: 'https://x' },
    ])
      await w.alice.post(base(a.run.id), body, w.h).expect(400);
    await w.alice.post(base('not-a-uuid'), { toolSeq: 4, citationRef: 1 }, w.h).expect(400);
    await w.alice
      .post(base('00000000-0000-4000-8000-000000000000'), { toolSeq: 4, citationRef: 1 }, w.h)
      .expect(404);
    // A private-address citation is recorded as denied, never requested from a worker.
    const denied = BrowserSession.parse((await open(w.alice, 3).expect(201)).body);
    expect(denied.state).toBe('destination_denied');
    expect(BrowserSession.parse((await open(w.alice, 3).expect(200)).body).id).toBe(denied.id);
  });

  it('opens one session per citation under concurrent and repeated requests', async () => {
    const replies = await Promise.all([open(w.dave, 2), open(w.dave, 2), open(w.dave, 2)]);
    const ids = new Set(replies.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 201]);
  });

  it('refuses a suspended member, even between reading and acting, and readmits them', async () => {
    const s = BrowserSession.parse(
      (await w.dave.get(base(a.run.id), w.h).expect(200)).body.items[0],
    );
    const member = async (action: 'suspension' | 'reinstatement') =>
      w.alice
        .post(
          `/v1/tenants/${w.tenant}/members/${w.ids.dave}/${action}`,
          { reason: action },
          { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
        )
        .expect(200);
    await member('suspension');
    expect([401, 403, 404]).toContain((await w.dave.get(one(s.id), w.h)).status);
    expect([401, 403, 404]).toContain(
      (await w.dave.post(one(s.id, 'stop'), {}, ifm(s.version))).status,
    );
    await member('reinstatement');
    const now = BrowserSession.parse((await w.dave.get(one(s.id), w.h).expect(200)).body);
    expect(now.state).toBe('requested');
    expect(now.version).toBe(s.version);
  });
});

describe('what a change needs', () => {
  it('needs If-Match with the current version; concurrent changes at one version admit one', async () => {
    const s = BrowserSession.parse((await open(w.alice, 1).expect(200)).body);
    expect((await w.alice.post(one(s.id, 'stop'), {}, w.h)).status).toBe(428);
    expect((await w.alice.post(one(s.id, 'stop'), {}, ifm(s.version + 1))).status).toBe(412);
    const claimed = await worker.claim();
    expect(claimed?.session_id).toBe(s.id);
    const now = BrowserSession.parse((await w.alice.get(one(s.id), w.h).expect(200)).body);
    const replies = await Promise.all(
      ['https://docs.example/a', 'https://docs.example/b'].map((url) =>
        w.alice.post(one(s.id, 'navigation'), { url }, ifm(now.version)),
      ),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([200, 412]);
  });

  it('denies addresses outside the approved origin, credentials and non-http schemes', async () => {
    const s = BrowserSession.parse(
      (await w.alice.get(base(a.run.id), w.h).expect(200)).body.items.find(
        (i: { state: string }) => i.state === 'active',
      ),
    );
    for (const url of [
      'https://evil.example/',
      'https://u:p@docs.example/',
      'javascript:alert(1)',
      'http://169.254.169.254/latest',
    ]) {
      const r = await w.alice.post(one(s.id, 'navigation'), { url }, ifm(s.version));
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('browser_destination_denied');
    }
    expect((await w.alice.post(one(s.id, 'clear'), {}, ifm(s.version))).status).toBe(400);
    expect(
      (await w.alice.post(one(s.id, 'clear'), { confirm: 'yes' }, ifm(s.version))).status,
    ).toBe(400);
  });
});

describe('the worker boundary', () => {
  it('gives app_runtime no worker functions and the worker no direct table access', async () => {
    const denied = async (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      );
    expect(await denied(worker.query('SELECT * FROM browser_sessions'))).toBe('42501');
    expect(await denied(worker.query('SELECT * FROM browser_session_events'))).toBe('42501');
    expect(
      await asRuntime(w.db.runtimeUrl, { userId: w.ids.alice!, tenantId: w.tenant }, async (c) =>
        denied(c.query(`SELECT * FROM browser_session_claim('x', $1, 30)`, ['a'.repeat(64)])),
      ),
    ).toBe('42501');
    expect(
      await asRuntime(w.db.runtimeUrl, { userId: w.ids.alice!, tenantId: w.tenant }, async (c) =>
        denied(
          c.query(
            `INSERT INTO browser_session_events (tenant_id, company_id, session_id, seq, generation, actor, kind, disposition)
             VALUES ($1, $2, gen_random_uuid(), 1, 1, 'worker', 'navigated', 'allowed')`,
            [w.tenant, w.p.company],
          ),
        ),
      ),
    ).toBe('42501');
  });

  it('refuses reports and commands under a wrong token or an old generation', async () => {
    const s = BrowserSession.parse(
      (await w.alice.get(base(a.run.id), w.h).expect(200)).body.items.find(
        (i: { state: string }) => i.state === 'active',
      ),
    );
    const stranger = await StandInWorker.connect(w.db.name);
    try {
      expect(await stranger.renew(s.id, s.generation)).toBeNull();
      expect(
        await stranger.report(s.id, s.generation, { kind: 'navigated', disposition: 'allowed' }),
      ).toBe(false);
      expect(await stranger.next(s.id, s.generation)).toBeUndefined();
      expect(await stranger.finish(s.id, s.generation, 'stopped')).toBeNull();
    } finally {
      await stranger.close();
    }
    expect(await worker.renew(s.id, s.generation + 1)).toBeNull();
    // The worker never records a query string or fragment.
    await expect(
      worker.report(s.id, s.generation, {
        kind: 'navigated',
        origin: 'https://docs.example',
        path: '/a?token=x',
        disposition: 'allowed',
      }),
    ).rejects.toMatchObject({ code: '23514' });
    // The agent runtime cannot navigate another run's session, or without control.
    await expect(
      worker.agentNavigate(
        { tenant: w.tenant, run: a.run.id },
        s.id,
        s.control.revision,
        'https://docs.example/x',
      ),
    ).rejects.toThrow(/browser_control_required/);
  });

  it('refuses every session request when the deployment runs no isolated browser', async () => {
    Reflect.deleteProperty(process.env, 'AICOS_BROWSER_SESSIONS');
    await w.api.restart();
    try {
      const before = await w.db.su.query('SELECT count(*)::int AS n FROM browser_sessions');
      const r = await w.dave.post(base(a.run.id), { toolSeq: 4, citationRef: 1 }, w.h);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('browser_isolation_unavailable');
      const after = await w.db.su.query('SELECT count(*)::int AS n FROM browser_sessions');
      expect(after.rows[0].n).toBe(before.rows[0].n);
      const list = RunBrowserSessions.parse(
        (await w.dave.get(base(a.run.id), w.h).expect(200)).body,
      );
      expect(list.isolation).toMatchObject({ available: false, qualified: false });
    } finally {
      process.env.AICOS_BROWSER_SESSIONS = 'enabled';
      await w.api.restart();
    }
  });
});
