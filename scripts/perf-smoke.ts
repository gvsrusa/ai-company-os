/**
 * NFR-005 performance smoke: p50/p95 latency of common authenticated CRUD calls and of the list
 * endpoints added by the PRD-completion tasks, against the locally running API (no model calls).
 * The lists are measured after the run itself created N tasks and N requirements, so they page
 * over real rows. Documented, not gated (SAD §19.4); the run fails if any call errors.
 * Usage: pnpm tsx scripts/perf-smoke.ts   (API on API_BASE_URL, Keycloak test client)
 */
import os from 'node:os';

const API = process.env.API_BASE_URL ?? 'http://127.0.0.1:4000';
const ISSUER = process.env.OIDC_ISSUER ?? 'http://localhost:8080/realms/aicos';
const N = Number(process.env.PERF_REQUESTS ?? 200);
const CONCURRENCY = Number(process.env.PERF_CONCURRENCY ?? 10);

async function token(): Promise<string> {
  const r = await fetch(`${ISSUER}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'aicos-test',
      username: 'alice@alpha.test',
      password: 'dev-only-Password1!',
    }),
  });
  if (!r.ok) throw new Error(`token: ${r.status}`);
  return ((await r.json()) as { access_token: string }).access_token;
}

async function measure(name: string, fn: (i: number) => Promise<Response>, expect: number) {
  const times: number[] = [];
  let next = 0;
  let failures = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < N) {
        const i = next++;
        const t = performance.now();
        const res = await fn(i);
        await res.arrayBuffer();
        times.push(performance.now() - t);
        if (res.status !== expect) failures++;
      }
    }),
  );
  times.sort((a, b) => a - b);
  const p = (q: number) =>
    (times[Math.min(times.length - 1, Math.floor(q * times.length))] ?? NaN).toFixed(1);
  console.log(
    `${name.padEnd(42)} n=${times.length} p50=${p(0.5)}ms p95=${p(0.95)}ms max=${(times.at(-1) ?? NaN).toFixed(1)}ms failures=${failures}`,
  );
  if (failures) process.exitCode = 1;
}

const t = await token();
const auth = { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' };
const run = Date.now().toString(36);
const tenant = (await (
  await fetch(`${API}/v1/tenants`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ slug: `perf-${run}`, name: 'Perf' }),
  })
).json()) as { id: string };
const company = (await (
  await fetch(`${API}/v1/tenants/${tenant.id}/companies`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ slug: 'perf-co', name: 'Perf Co' }),
  })
).json()) as { id: string };

console.log(
  `env: node ${process.version}, ${os.cpus().length} cpu, ${os.platform()}/${os.arch()}, concurrency=${CONCURRENCY}, local Docker Postgres`,
);
await measure('GET /v1/me', () => fetch(`${API}/v1/me`, { headers: auth }), 200);
await measure(
  'GET /v1/tenants/:id/companies',
  () => fetch(`${API}/v1/tenants/${tenant.id}/companies?limit=25`, { headers: auth }),
  200,
);
await measure(
  'GET /v1/companies/:id',
  () =>
    fetch(`${API}/v1/companies/${company.id}`, { headers: { ...auth, 'X-Tenant-Id': tenant.id } }),
  200,
);
await measure(
  'POST /v1/companies/:id/projects',
  (i) =>
    fetch(`${API}/v1/companies/${company.id}/projects`, {
      method: 'POST',
      headers: { ...auth, 'X-Tenant-Id': tenant.id },
      body: JSON.stringify({ slug: `p-${i}-${run}`, name: `P${i}` }),
    }),
  201,
);

// ------------------------------------------------------------------ lists added since M6
const th = { ...auth, 'X-Tenant-Id': tenant.id };
const project = (await (
  await fetch(`${API}/v1/companies/${company.id}/projects`, {
    method: 'POST',
    headers: th,
    body: JSON.stringify({ slug: `work-${run}`, name: 'Work' }),
  })
).json()) as { id: string };
await measure(
  'POST /v1/projects/:id/tasks',
  (i) =>
    fetch(`${API}/v1/projects/${project.id}/tasks`, {
      method: 'POST',
      headers: th,
      body: JSON.stringify({ title: `Task ${i}`, acceptanceCriteria: ['It works.'] }),
    }),
  201,
);
await measure(
  'POST /v1/projects/:id/requirements',
  (i) =>
    fetch(`${API}/v1/projects/${project.id}/requirements`, {
      method: 'POST',
      headers: th,
      body: JSON.stringify({ statement: `Requirement ${i}` }),
    }),
  201,
);
const lists: [string, string][] = [
  ['GET /v1/companies/:id/projects', `/v1/companies/${company.id}/projects?limit=25`],
  ['GET /v1/projects/:id/tasks', `/v1/projects/${project.id}/tasks?limit=50`],
  ['GET /v1/projects/:id/requirements', `/v1/projects/${project.id}/requirements`],
  ['GET /v1/projects/:id/dashboard', `/v1/projects/${project.id}/dashboard`],
  ['GET /v1/projects/:id/timeline', `/v1/projects/${project.id}/timeline`],
  ['GET /v1/projects/:id/capability-queue', `/v1/projects/${project.id}/capability-queue`],
  ['GET /v1/companies/:id/objectives', `/v1/companies/${company.id}/objectives`],
  ['GET /v1/companies/:id/agents', `/v1/companies/${company.id}/agents`],
  ['GET /v1/companies/:id/approval-policies', `/v1/companies/${company.id}/approval-policies`],
  ['GET /v1/companies/:id/approval-requests', `/v1/companies/${company.id}/approval-requests`],
  ['GET /v1/companies/:id/signals', `/v1/companies/${company.id}/signals`],
  ['GET /v1/companies/:id/service-ownership', `/v1/companies/${company.id}/service-ownership`],
  ['GET /v1/companies/:id/policy-attestations', `/v1/companies/${company.id}/policy-attestations`],
  ['GET /v1/companies/:id/drift-findings', `/v1/companies/${company.id}/drift-findings`],
  ['GET /v1/companies/:id/design-systems', `/v1/companies/${company.id}/design-systems`],
  ['GET /v1/companies/:id/knowledge/search', `/v1/companies/${company.id}/knowledge/search?q=task`],
  ['GET /v1/tenants/:id/approvals', `/v1/tenants/${tenant.id}/approvals`],
  ['GET /v1/tenants/:id/audit-events', `/v1/tenants/${tenant.id}/audit-events?limit=50`],
  ['GET /v1/tenants/:id/operations', `/v1/tenants/${tenant.id}/operations`],
  ['GET /v1/blueprints', `/v1/blueprints`],
];
for (const [name, path] of lists)
  await measure(name, () => fetch(`${API}${path}`, { headers: th }), 200);
