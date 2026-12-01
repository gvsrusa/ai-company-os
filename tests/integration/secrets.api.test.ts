import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  Connection,
  ExecutionPolicy,
  InvitationCreated,
  TenantSecret,
  TenantSecretList,
} from '@aicos/contracts';
import {
  masterKeyringFromEnv,
  signEvent,
  verifyEventSignature,
  type MasterKeyring,
} from '@aicos/integrations';
import { nativeRelay } from '../support/native-relay.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, startRustApi, stopNative, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * INT-001 (ADR-0047): the encrypted tenant secret store. Write-only API with owner/admin
 * authorization and tenant/company isolation; vault: references resolved just in time by the
 * API (connection verify, signal webhook), the outbox relay (event signing) and the run-bound
 * worker (model endpoint key); revocation tombstones; tampering fails closed; an in-flight use
 * holds no lock; master-key rotation by the operator CLI only; a switched-off store refuses vault: clearly; and the
 * plaintext never reaches a response, problem, log line, audit or outbox event, or any stored
 * column of any table.
 *
 * Real PostgreSQL with RLS, Keycloak tokens, Temporal and the run-bound worker; local HTTP
 * services on loopback.
 */
const marker = randomBytes(9).toString('hex');
const PLAIN = {
  rest: `rest-PLAINTEXT-${marker}-a`,
  restV2: `rest-PLAINTEXT-${marker}-b`,
  hook: `hook-PLAINTEXT-${marker}-c`,
  signal: `signal-PLAINTEXT-${marker}-d`,
  model: `model-PLAINTEXT-${marker}-e`,
  probe: `probe-PLAINTEXT-${marker}-f`,
};
const ALL_PLAIN = Object.values(PLAIN);
const K1 = randomBytes(32).toString('base64');
const K2 = randomBytes(32).toString('base64');
const ring = (spec: string) =>
  masterKeyringFromEnv({
    SECRET_STORE_MASTER_KEY_REF: spec,
    TEST_VAULT_K1: K1,
    TEST_VAULT_K2: K2,
  }) as MasterKeyring;
const RING_V1 = ring('env:TEST_VAULT_K1');

let db: TestDatabase;
let api: RustTestApi;
let apiOff: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let offAlice: ApiClient;
let p: Portfolio;
let bp: Portfolio;
let company2: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `secrets-${randomUUID()}`;
const execFileP = promisify(execFile);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

/** Everything the API, management port and loggers ever answered or wrote. */
const sinks = { responses: [] as string[], logs: [] as string[], deliveries: [] as string[] };
const capture = () =>
  pino(
    { level: 'trace' },
    new Writable({
      write(chunk: Buffer, _enc, cb) {
        sinks.logs.push(chunk.toString('utf8'));
        cb();
      },
    }),
  );
const rec = async <T extends { text?: string; body?: unknown }>(r: PromiseLike<T>): Promise<T> => {
  const res = await r;
  sinks.responses.push(res.text ?? JSON.stringify(res.body ?? null));
  return res;
};

/** A local REST service that records the Authorization header it receives. */
const rest = {
  server: undefined as Server | undefined,
  url: '',
  auth: [] as string[],
  beforeReply: undefined as (() => Promise<undefined>) | undefined,
};
/** Event receiver: verifies the relay's signature with the plaintext it was given. */
const hook = {
  server: undefined as Server | undefined,
  url: '',
  got: [] as { type: string; valid: boolean }[],
};
/** Model credential the registry was handed by the platform worker. */
const modelCalls: { credential: string | null | undefined }[] = [];
let model: ScriptedModel;

const listen = (s: Server) =>
  new Promise<string>((r) =>
    s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)),
  );
const body = (req: IncomingMessage) =>
  new Promise<string>((r) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => r(Buffer.concat(chunks).toString('utf8')));
  });

const secretsPath = (company = p.company) => `/v1/companies/${company}/secrets`;
const put = (as: ApiClient, name: string, value: unknown, headers = h, company = p.company) =>
  rec(as.put(`${secretsPath(company)}/${name}`, { value }, headers));
const list = async (as = alice) =>
  TenantSecretList.parse((await rec(as.get(secretsPath(), h).expect(200))).body);
const verify = async (id: string, as = alice) =>
  Connection.parse((await rec(as.post(`/v1/connections/${id}/verify`, {}, h).expect(200))).body);
const httpConnection = (as: ApiClient, alias: string, credentialRef: string, company = p.company) =>
  rec(
    as.post(
      `/v1/companies/${company}/connections`,
      {
        provider: 'http',
        alias,
        displayName: alias,
        config: { baseUrl: `${rest.url}/api`, allowedPaths: ['/v1/*'] },
        credentialRef,
        allowPrivateNetwork: true,
      },
      h,
    ),
  );
const relay = () =>
  nativeRelay(
    db.runtimeUrl,
    { SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1', TEST_VAULT_K1: K1 },
    (chunk) => {
      sinks.logs.push(chunk);
    },
  );
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const deliverSignal = (sourceId: string, secret: string) => {
  const raw = JSON.stringify({
    kind: 'alert',
    severity: 'low',
    title: 'Disk almost full',
    details: 'volume /data at 91%',
    externalId: `ext-${randomUUID().slice(0, 8)}`,
    applicationId: p.commerceApp,
  });
  const ts = Math.floor(Date.now() / 1000);
  return rec(
    client(native.publicUrl)
      .post(`/webhooks/signals/${sourceId}`)
      .set('Content-Type', 'application/json')
      .set('X-AICOS-Timestamp', String(ts))
      .set('X-AICOS-Signature', signEvent(raw, ts, secret))
      .send(raw),
  );
};
const secretRow = async (name: string, company = p.company) =>
  (
    await db.su.query<{
      id: string;
      status: string;
      version: number;
      value_ct: Buffer | null;
      data_key_ct: Buffer | null;
      key_version: number | null;
      last_used_at: Date | null;
    }>(`SELECT * FROM tenant_secrets WHERE company_id = $1 AND name = $2`, [company, name])
  ).rows[0]!;

beforeAll(async () => {
  rest.server = createServer((req, res) => {
    rest.auth.push(String(req.headers.authorization ?? ''));
    const reply = () =>
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    const pending = rest.beforeReply?.();
    if (pending) void pending.then(reply);
    else reply();
  });
  rest.url = await listen(rest.server);
  hook.server = createServer((req, res) => {
    void body(req).then((b) => {
      sinks.deliveries.push(b);
      hook.got.push({
        type: String(req.headers['x-aicos-event-type']),
        valid: verifyEventSignature(
          b,
          {
            signature: req.headers['x-aicos-signature'] as string | undefined,
            timestamp: req.headers['x-aicos-timestamp'] as string | undefined,
          },
          PLAIN.hook,
        ),
      });
      res.writeHead(204).end();
    });
  });
  hook.url = await listen(hook.server);

  db = await createTestDatabase();
  const keyEnv = { TEST_VAULT_K1: K1 };
  const onOutput = (line: string) => {
    sinks.logs.push(line);
  };
  api = await startRustApi(db, {
    taskQueue,
    onOutput,
    env: { SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1', ...keyEnv },
  });
  native = await startNative(db.runtimeUrl, {
    SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
    ...keyEnv,
    ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
  });
  // The same database served by an API whose secret store is switched off.
  apiOff = await startRustApi(db, { taskQueue, onOutput });
  worker = await startTestWorker(
    db,
    taskQueue,
    (route, ctx) => {
      // TEST-ONLY: records the credential the platform worker resolved for the vaulted endpoint.
      if (route === 'openai-compatible:vaulted:scripted')
        modelCalls.push({ credential: ctx.credential });
      return model;
    },
    { secretKeyring: RING_V1, log: capture() },
  );
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  offAlice = await apiOff.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'secrets-tenant');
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
  company2 = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'second', name: 'Second' })
      .expect(201)
  ).body.id as string;
  const bobTenant = await createTenant(bob, 'secrets-other');
  bp = await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await apiOff?.close();
  await db?.drop();
  await new Promise((r) => rest.server?.close(r));
  await new Promise((r) => hook.server?.close(r));
});

describe('company secrets API (write-only)', () => {
  it('creates, replaces and lists secrets without ever returning a value', async () => {
    const created = await put(alice, 'REST_TOKEN', PLAIN.probe);
    expect(created.status).toBe(201);
    expect(created.headers.etag).toBe('"1"');
    expect(TenantSecret.parse(created.body)).toMatchObject({
      companyId: p.company,
      name: 'REST_TOKEN',
      reference: 'vault:REST_TOKEN',
      status: 'active',
      version: 1,
      lastUsedAt: null,
      revokedAt: null,
    });
    expect(created.body).not.toHaveProperty('value');
    // Replacing needs the current version.
    expect((await put(alice, 'REST_TOKEN', PLAIN.rest)).status).toBe(428);
    expect((await put(alice, 'REST_TOKEN', PLAIN.rest, ifm(7))).status).toBe(412);
    expect((await put(alice, 'REST_TOKEN', PLAIN.rest, { ...h, 'If-Match': 'x' })).status).toBe(
      412,
    );
    const replaced = await put(carol, 'REST_TOKEN', PLAIN.rest, ifm(1));
    expect(replaced.status).toBe(200);
    expect(replaced.headers.etag).toBe('"2"');
    expect(TenantSecret.parse(replaced.body).version).toBe(2);
    for (const [name, value] of [
      ['HOOK_SECRET', PLAIN.hook],
      ['SIGNAL_SECRET', PLAIN.signal],
      ['MODEL_KEY', PLAIN.model],
    ] as const)
      expect((await put(alice, name, value)).status).toBe(201);
    const l = await list(carol);
    expect(l.items.map((s) => [s.name, s.version, s.status])).toEqual([
      ['HOOK_SECRET', 1, 'active'],
      ['MODEL_KEY', 1, 'active'],
      ['REST_TOKEN', 2, 'active'],
      ['SIGNAL_SECRET', 1, 'active'],
    ]);
    // Stored as ciphertext bound to its version and the current master key.
    const row = await secretRow('REST_TOKEN');
    expect(row).toMatchObject({ status: 'active', version: 2, key_version: 1 });
    expect(row.value_ct!.includes(Buffer.from(PLAIN.rest))).toBe(false);
    // Audit and events name the secret, never its value.
    const audit = await db.su.query<{ action: string; event_metadata: unknown }>(
      `SELECT action, event_metadata FROM audit_events WHERE resource_type = 'tenant_secret' ORDER BY created_at, id`,
    );
    expect(audit.rows.map((a) => a.action)).toEqual(
      expect.arrayContaining(['tenant_secret.created', 'tenant_secret.replaced']),
    );
    expect(audit.rows[0]!.event_metadata).toMatchObject({ name: 'REST_TOKEN', version: 1 });
  });

  it('validates names, values and unknown fields', async () => {
    for (const name of ['lower_case', 'AB', '1ABC', `A${'B'.repeat(64)}`])
      expect((await put(alice, name, 'x')).status).toBe(400);
    expect((await put(alice, 'BIG_ONE', PLAIN.probe + 'x'.repeat(16 * 1024))).status).toBe(400);
    expect((await put(alice, 'EMPTY_ONE', '')).status).toBe(400);
    expect((await put(alice, 'NUMERIC_ONE', 12345)).status).toBe(400);
    expect(
      (await rec(alice.put(`${secretsPath()}/EXTRA_ONE`, { value: PLAIN.probe, version: 1 }, h)))
        .status,
    ).toBe(400);
    // 16 KB exactly is allowed (multi-byte characters count as bytes).
    expect((await put(alice, 'MAX_SIZE', 'é'.repeat(8 * 1024))).status).toBe(201);
    expect((await put(alice, 'MAX_SIZE_PLUS', `${'é'.repeat(8 * 1024)}x`)).status).toBe(400);
    // If-Match on a secret that does not exist.
    expect((await put(alice, 'NOT_THERE', 'x', ifm(1))).status).toBe(404);
  });

  it('allows only owners and admins, within their own tenant and company', async () => {
    expect((await rec(dave.get(secretsPath(), h))).status).toBe(403);
    expect((await put(dave, 'DAVE_SECRET', PLAIN.probe)).status).toBe(403);
    expect((await rec(dave.delete(`${secretsPath()}/REST_TOKEN`, ifm(2)))).status).toBe(403);
    // Another tenant: its own tenant context cannot see this company, and it is no member here.
    expect((await rec(bob.get(secretsPath(), bh))).status).toBe(404);
    expect((await put(bob, 'BOB_SECRET', PLAIN.probe, bh)).status).toBe(404);
    expect(
      (await rec(bob.delete(`${secretsPath()}/REST_TOKEN`, { ...bh, 'If-Match': '"2"' }))).status,
    ).toBe(404);
    // Not a member of this tenant: indistinguishable from absent.
    expect((await rec(bob.get(secretsPath(), h))).status).toBe(404);
    // This tenant's owner cannot reach the other tenant's company.
    expect((await rec(alice.get(secretsPath(bp.company), h))).status).toBe(404);
    expect((await put(alice, 'CROSS_TENANT', PLAIN.probe, h, bp.company)).status).toBe(404);
    expect((await secretRow('DAVE_SECRET')) ?? null).toBeNull();
  });
});

describe('vault: references', () => {
  it('are accepted only for active secrets of the same company', async () => {
    // REST_TOKEN exists in the first company only.
    const other = await httpConnection(alice, 'elsewhere', 'vault:REST_TOKEN', company2);
    expect(other.status).toBe(400);
    expect(other.body.errors).toEqual([
      { path: 'credentialRef', message: 'no secret REST_TOKEN in this company' },
    ]);
    expect((await httpConnection(alice, 'missing', 'vault:NO_SUCH_SECRET')).status).toBe(400);
    expect((await httpConnection(alice, 'lowercase', 'vault:rest')).status).toBe(400);
    const c = await httpConnection(
      client(native.publicUrl, 'alice@alpha.test'),
      'orders',
      'vault:REST_TOKEN',
    );
    expect(c.status).toBe(201);
    expect(Connection.parse(c.body).credentialRef).toBe('vault:REST_TOKEN');
    ids.connection = c.body.id;
    const endpoint = await rec(
      alice.post(
        `/v1/companies/${p.company}/model-endpoints`,
        {
          alias: 'vaulted',
          baseUrl: 'http://127.0.0.1:9/v1',
          credentialRef: 'vault:MODEL_KEY',
          pricePer1kPromptMicros: 0,
          pricePer1kCompletionMicros: 0,
        },
        h,
      ),
    );
    expect(endpoint.status).toBe(201);
    expect(
      (
        await rec(
          alice.post(
            `/v1/companies/${company2}/model-endpoints`,
            {
              alias: 'nope',
              baseUrl: 'http://127.0.0.1:9/v1',
              credentialRef: 'vault:MODEL_KEY',
              pricePer1kPromptMicros: 0,
              pricePer1kCompletionMicros: 0,
            },
            h,
          ),
        )
      ).status,
    ).toBe(400);
    const source = await rec(
      alice.post(
        `/v1/companies/${p.company}/signal-sources`,
        { name: 'Monitoring', secretRef: 'vault:SIGNAL_SECRET' },
        h,
      ),
    );
    expect(source.status).toBe(201);
    ids.source = source.body.id;
    const nativeAlice = client(native.publicUrl, 'alice@alpha.test');
    const missing = await rec(
      nativeAlice.post(
        `/v1/companies/${company2}/event-subscriptions`,
        {
          name: 'Foreign reference',
          eventTypes: ['TenantSecretReplaced'],
          targetUrl: hook.url,
          secretRef: 'vault:HOOK_SECRET',
        },
        h,
      ),
    );
    expect(missing.status).toBe(400);
    expect(missing.body.errors).toContainEqual({
      path: 'secretRef',
      message: 'no secret HOOK_SECRET in this company',
    });
    const sub = await rec(
      nativeAlice.post(
        `/v1/companies/${p.company}/event-subscriptions`,
        {
          name: 'Secret changes',
          eventTypes: ['TenantSecretReplaced'],
          targetUrl: `${hook.url}/events`,
          secretRef: 'vault:HOOK_SECRET',
        },
        h,
      ),
    );
    expect(sub.status).toBe(201);
    expect(
      (
        await rec(
          alice.post(
            `/v1/companies/${company2}/signal-sources`,
            { name: 'Other', secretRef: 'vault:SIGNAL_SECRET' },
            h,
          ),
        )
      ).status,
    ).toBe(400);
  });

  it('resolve just in time in the API: connection verify and signal webhooks', async () => {
    const before = rest.auth.length;
    const c = await verify(ids.connection!, client(native.publicUrl, 'alice@alpha.test'));
    expect(c.status).toBe('active');
    expect(rest.auth.slice(before)).toContain(`Bearer ${PLAIN.rest}`);
    // Recorded in its own short transaction right after the read.
    await expect.poll(async () => (await secretRow('REST_TOKEN')).last_used_at).not.toBeNull();
    const l = await list();
    expect(l.items.find((s) => s.name === 'REST_TOKEN')!.lastUsedAt).not.toBeNull();
    // Signal webhook: the HMAC is checked with the decrypted secret.
    expect((await deliverSignal(ids.source!, PLAIN.signal)).status).toBe(202);
    expect((await deliverSignal(ids.source!, PLAIN.hook)).status).toBe(401);
  });

  it('sign relayed events with the decrypted secret', async () => {
    // Replacing a secret emits TenantSecretReplaced for this company.
    expect((await put(alice, 'MAX_SIZE', 'small now', ifm(1))).status).toBe(200);
    await drain();
    const got = hook.got.filter((g) => g.type === 'TenantSecretReplaced');
    expect(got.length).toBeGreaterThanOrEqual(1);
    expect(got.every((g) => g.valid)).toBe(true);
    expect(sinks.deliveries.join('\n')).toContain('"name":"MAX_SIZE"');
  });

  it('the run-bound worker decrypts a model key of its run company', async () => {
    const policy = ExecutionPolicy.parse(
      (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/companies/${p.company}/execution-policy`,
        {
          allowedTools: ['task_details'],
          allowedModelRoutes: ['openai-compatible:vaulted:scripted'],
          maxSteps: 5,
          maxToolCalls: 5,
          maxTotalTokens: 100_000,
          maxDurationSeconds: 240,
          maxCostMicros: policy.maxCostMicros,
          routing: policy.routing,
          sandboxNetwork: policy.sandboxNetwork,
        },
        ifm(policy.version),
      )
      .expect(200);
    const agentId = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'vaulted-analyst',
            name: 'Vaulted analyst',
            roleTitle: 'Analyst',
            instructions: 'Answer in one short sentence.',
            allowedTools: ['task_details'],
            modelRoutes: ['openai-compatible:vaulted:scripted'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    const t = await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        {
          title: 'Vault run',
          description: 'Answer.',
          acceptanceCriteria: ['One sentence'],
          repositoryId: null,
        },
        h,
      )
      .expect(201);
    await alice
      .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'scope agreed' }, ifm(1))
      .expect(200);
    model = new ScriptedModel(() => ({ content: 'Done.' }));
    const run = AgentRun.parse(
      (await alice.post(`/v1/tasks/${t.body.id}/runs`, { agentId }, h).expect(202)).body,
    );
    const done = AgentRun.parse(
      await waitForRun(
        alice,
        h['X-Tenant-Id']!,
        run.id,
        (r) => r.state !== 'queued' && r.state !== 'running',
      ),
    );
    expect(done.outcome).toBe('completed_unverified');
    expect(modelCalls.length).toBeGreaterThanOrEqual(1);
    expect(modelCalls.every((c) => c.credential === PLAIN.model)).toBe(true);
  });
});

describe('integrity', () => {
  it('fails closed when a ciphertext is altered or moved to another row', async () => {
    const orig = await secretRow('REST_TOKEN');
    const sig = await secretRow('SIGNAL_SECRET');
    const tamper = async (valueCt: Buffer, dataKeyCt: Buffer) => {
      await db.su.query(`SET session_replication_role = replica`);
      await db.su.query(`UPDATE tenant_secrets SET value_ct = $1, data_key_ct = $2 WHERE id = $3`, [
        valueCt,
        dataKeyCt,
        orig.id,
      ]);
      await db.su.query(`SET session_replication_role = origin`);
    };
    const flipped = Buffer.from(orig.value_ct!);
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 0x01;
    for (const [v, k] of [
      [flipped, orig.data_key_ct!],
      // Another secret's sealed value and key, valid in their own row, do not open here.
      [sig.value_ct!, sig.data_key_ct!],
      [orig.value_ct!, sig.data_key_ct!],
    ] as const) {
      await tamper(v, k);
      const c = await verify(ids.connection!, client(native.publicUrl, 'alice@alpha.test'));
      expect(c.status).toBe('failed');
      expect(c.lastError).toMatch(/could not be decrypted/);
    }
    await tamper(orig.value_ct!, orig.data_key_ct!);
    expect((await verify(ids.connection!)).status).toBe('active');
  });

  it('revocation destroys the value, keeps a tombstone, and references then fail clearly', async () => {
    expect((await rec(alice.delete(`${secretsPath()}/REST_TOKEN`, h))).status).toBe(428);
    expect((await rec(alice.delete(`${secretsPath()}/REST_TOKEN`, ifm(1)))).status).toBe(412);
    expect((await rec(alice.delete(`${secretsPath()}/NOT_THERE`, ifm(1)))).status).toBe(404);
    const r = await rec(alice.delete(`${secretsPath()}/REST_TOKEN`, ifm(2)));
    expect(r.status).toBe(200);
    expect(r.headers.etag).toBe('"3"');
    expect(TenantSecret.parse(r.body)).toMatchObject({ status: 'revoked', version: 3 });
    expect(TenantSecret.parse(r.body).revokedAt).not.toBeNull();
    expect(await secretRow('REST_TOKEN')).toMatchObject({
      status: 'revoked',
      value_ct: null,
      data_key_ct: null,
      key_version: null,
    });
    expect((await rec(alice.delete(`${secretsPath()}/REST_TOKEN`, ifm(3)))).status).toBe(409);
    const c = await verify(ids.connection!, client(native.publicUrl, 'alice@alpha.test'));
    expect(c.status).toBe('failed');
    expect(c.lastError).toMatch(/secret REST_TOKEN was revoked/);
    const refused = await httpConnection(
      client(native.publicUrl, 'alice@alpha.test'),
      'after-revoke',
      'vault:REST_TOKEN',
    );
    expect(refused.status).toBe(400);
    expect(refused.body.errors).toEqual([
      { path: 'credentialRef', message: 'secret REST_TOKEN was revoked' },
    ]);
    // Setting a revoked name again replaces its tombstone (If-Match required).
    expect((await put(alice, 'REST_TOKEN', PLAIN.restV2)).status).toBe(428);
    const again = await put(alice, 'REST_TOKEN', PLAIN.restV2, ifm(3));
    expect(again.status).toBe(200);
    expect(TenantSecret.parse(again.body)).toMatchObject({ status: 'active', version: 4 });
    const before = rest.auth.length;
    expect((await verify(ids.connection!)).status).toBe('active');
    expect(rest.auth.slice(before)).toContain(`Bearer ${PLAIN.restV2}`);
  });

  it('an in-flight use holds no lock: revocation and other uses proceed', async () => {
    expect((await put(alice, 'INFLIGHT_ONE', PLAIN.probe)).status).toBe(201);
    const connection = await httpConnection(alice, 'in-flight', 'vault:INFLIGHT_ONE');
    expect(connection.status).toBe(201);
    const pending = Promise.withResolvers<undefined>();
    const held = Promise.withResolvers<undefined>();
    rest.beforeReply = () => {
      rest.beforeReply = undefined;
      held.resolve(undefined);
      return pending.promise;
    };
    const inFlight = verify(connection.body.id);
    try {
      await Promise.race([
        held.promise,
        inFlight.then(() => {
          throw Error('verification completed before contacting the provider');
        }),
      ]);
      expect(rest.auth.at(-1)).toBe('Bearer ' + PLAIN.probe);
      expect((await verify(connection.body.id)).status).toBe('active');
      const r = await rec(alice.delete(`${secretsPath()}/INFLIGHT_ONE`, ifm(1)).timeout(5000));
      expect(r.status).toBe(200);
      expect(r.body.status).toBe('revoked');
    } finally {
      rest.beforeReply = undefined;
      pending.resolve(undefined);
      await inFlight;
    }
    await expect.poll(async () => (await secretRow('INFLIGHT_ONE')).last_used_at).not.toBeNull();
  });

  it('re-wraps data keys with the operator CLI only (aicos_owner), idempotently', async () => {
    // Neither the public API nor the management port rotates.
    expect((await rec(alice.post('/v1/admin/secret-store/rotate', {}, h))).status).toBe(404);
    const management = await fetch(api.managementUrl + '/v1/admin/secret-store/rotate', {
      method: 'POST',
    });
    expect(management.status).toBe(405);
    // The API role cannot reach the rotation functions.
    const asApi = new pg.Client({ connectionString: db.runtimeUrl });
    await asApi.connect();
    try {
      await expect(
        asApi.query(`SELECT * FROM auth.secret_store_rewrap_batch(2, NULL, 10)`),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await asApi.end();
    }
    const cli = async (env: Record<string, string>) => {
      try {
        const binary = process.env.AICOS_ROTATE_BIN;
        const r = await execFileP(
          binary ?? 'cargo',
          binary ? [] : ['run', '--quiet', '--locked', '--bin', 'aicos-rotate-secrets', '--'],
          {
            env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME, NODE_ENV: 'test', ...env },
          },
        );
        sinks.logs.push(r.stdout, r.stderr);
        return { code: 0, out: r.stdout + r.stderr };
      } catch (e) {
        const x = e as { code?: number; stdout?: string; stderr?: string };
        sinks.logs.push(x.stdout ?? '', x.stderr ?? '');
        return { code: x.code ?? -1, out: `${x.stdout ?? ''}${x.stderr ?? ''}` };
      }
    };
    const keys = { TEST_VAULT_K1: K1, TEST_VAULT_K2: K2 };
    const both = '1=env:TEST_VAULT_K1,2=env:TEST_VAULT_K2';
    // Refuses to run without the owner connection or without the previous key.
    expect((await cli({ SECRET_STORE_MASTER_KEY_REF: both, ...keys })).out).toMatch(
      /DATABASE_OWNER_URL is required/,
    );
    expect(
      (
        await cli({
          DATABASE_OWNER_URL: db.ownerUrl,
          SECRET_STORE_MASTER_KEY_REF: '2=env:TEST_VAULT_K2',
          ...keys,
        })
      ).out,
    ).toMatch(/must also list the previous key/);
    const active = await db.su.query(
      `SELECT count(*)::int AS n FROM tenant_secrets WHERE status = 'active'`,
    );
    const env = { DATABASE_OWNER_URL: db.ownerUrl, SECRET_STORE_MASTER_KEY_REF: both, ...keys };
    const first = await cli(env);
    expect(first.code).toBe(0);
    expect(first.out).toContain(
      `rotated to master key 2: rewrapped ${active.rows[0].n}, skipped 0, failed 0, remaining 0`,
    );
    const versions = await db.su.query(
      `SELECT DISTINCT key_version FROM tenant_secrets WHERE status = 'active'`,
    );
    expect(versions.rows).toEqual([{ key_version: 2 }]);
    // Idempotent: nothing left to re-wrap.
    expect((await cli(env)).out).toContain(
      'rotated to master key 2: rewrapped 0, skipped 0, failed 0, remaining 0',
    );
    // Only the new key is needed now; the old one alone no longer opens anything.
    const withV2 = await startRustApi(db, {
      env: { SECRET_STORE_MASTER_KEY_REF: '2=env:TEST_VAULT_K2', ...keys },
      onOutput: (line) => {
        sinks.logs.push(line);
      },
    });
    try {
      const start = rest.auth.length;
      const rotated = await verify(ids.connection!, alice.at(withV2.server));
      expect(rotated.status).toBe('active');
      expect(rest.auth.slice(start)).toContain('Bearer ' + PLAIN.restV2);
      const verifiedCalls = rest.auth.length;
      const withoutV2 = await verify(ids.connection!);
      expect(withoutV2.status).toBe('failed');
      expect(withoutV2.lastError).toMatch(/master key version 2/);
      expect(rest.auth).toHaveLength(verifiedCalls);
    } finally {
      await withV2.close();
    }
  });

  it('a switched-off store refuses vault: clearly and never stores plaintext', async () => {
    const r = await put(offAlice, 'OFF_SECRET', PLAIN.probe);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('not_ready');
    expect(r.body.detail).toMatch(/SECRET_STORE_MASTER_KEY_REF/);
    expect(await secretRow('OFF_SECRET')).toBeUndefined();
    // Metadata stays readable; vault: references are refused, at creation and at use.
    const offList = await rec(offAlice.get(secretsPath(), h));
    expect(offList.status).toBe(200);
    // The list tells the page up front, so it can explain instead of offering a doomed form.
    expect(TenantSecretList.parse(offList.body).storeConfigured).toBe(false);
    expect((await list()).storeConfigured).toBe(true);
    const c = await httpConnection(offAlice, 'off', 'vault:HOOK_SECRET');
    expect(c.status).toBe(503);
    const v = await rec(offAlice.post(`/v1/connections/${ids.connection}/verify`, {}, h));
    expect(v.status).toBe(503);
    expect(v.body.code).toBe('not_ready');
  });
});

describe('plaintext never leaks', () => {
  it('is absent from responses, problems, logs, deliveries and every stored column', async () => {
    const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex');
    const haystacks = {
      responses: sinks.responses.join('\n'),
      logs: sinks.logs.join('\n'),
      deliveries: sinks.deliveries.join('\n'),
    };
    expect(sinks.responses.length).toBeGreaterThan(40);
    expect(haystacks.logs).toContain('management on 127.0.0.1:');
    for (const [where, text] of Object.entries(haystacks))
      for (const v of ALL_PLAIN) {
        expect(text.includes(v), `${where} contains a secret value`).toBe(false);
        expect(text.includes(hex(v)), `${where} contains a secret value (hex)`).toBe(false);
      }
    // Every row of every table, as JSON (bytea as hex): audit, outbox, idempotency, secrets, …
    const tables = await db.su.query<{ t: string }>(
      `SELECT quote_ident(table_name) AS t FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    let scanned = 0;
    for (const { t } of tables.rows) {
      const rows = await db.su.query<{ j: string }>(
        `SELECT to_jsonb(x)::text AS j FROM public.${t} x`,
      );
      for (const { j } of rows.rows) {
        scanned += 1;
        for (const v of ALL_PLAIN) {
          expect(j.includes(v), `${t} stores a secret value`).toBe(false);
          expect(j.includes(hex(v)), `${t} stores a secret value (hex)`).toBe(false);
        }
      }
    }
    expect(scanned).toBeGreaterThan(100);
    const audit = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE resource_type = 'tenant_secret'`,
    );
    const outbox = await db.su.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_type = 'tenant_secret'`,
    );
    expect(audit.rows[0].n).toBeGreaterThanOrEqual(8);
    expect(outbox.rows[0].n).toBe(audit.rows[0].n);
  });
});
