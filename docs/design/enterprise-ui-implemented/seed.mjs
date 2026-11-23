// Creates real records through the public API for UI verification (local dev stack only):
// an organization, company Northwind, project Invoicing, three tasks, two AI employees and an
// auditor. Prints the ids as JSON. Run: node docs/design/enterprise-ui-implemented/seed.mjs
const API = process.env.API_BASE_URL ?? 'http://127.0.0.1:4000';
const TOKEN_URL = 'http://localhost:8080/realms/aicos/protocol/openid-connect/token';
const run = Date.now().toString(36);

async function token(username) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'aicos-test',
      username,
      password: 'dev-only-Password1!', // DEV-ONLY realm user (infrastructure/compose/keycloak)
      scope: 'openid',
    }),
  });
  if (!res.ok) throw new Error(`token for ${username}: ${res.status}`);
  return (await res.json()).access_token;
}

function client(tok, tenant) {
  return async (method, path, body, extra = {}) => {
    const res = await fetch(API + path, {
      method,
      headers: {
        authorization: `Bearer ${tok}`,
        'content-type': 'application/json',
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...extra,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };
}

const aliceToken = await token('alice@alpha.test');
const tenant = (
  await client(aliceToken)('POST', '/v1/tenants', {
    slug: `ledger-${run}`,
    name: `Ledger check ${run}`,
  })
).id;
const alice = client(aliceToken, tenant);
const company = (
  await alice('POST', `/v1/tenants/${tenant}/companies`, { slug: 'northwind', name: 'Northwind' })
).id;
const project = (
  await alice('POST', `/v1/companies/${company}/projects`, { slug: 'invoicing', name: 'Invoicing' })
).id;
const tasks = [];
for (const title of [
  'Summarise the refund policy for support',
  'Suggest a subject line for payment reminders',
  'Name three invoice statuses',
])
  tasks.push((await alice('POST', `/v1/projects/${project}/tasks`, { title })).id);
await alice(
  'PUT',
  `/v1/companies/${company}/execution-policy`,
  {
    allowedTools: ['task_details'],
    allowedModelRoutes: ['ollama:qwen3:4b'],
    maxSteps: 8,
    maxToolCalls: 10,
    maxTotalTokens: 60_000,
    maxDurationSeconds: 600,
  },
  { 'If-Match': '"0"' },
);
const agents = [];
for (const [slug, name] of [
  ['rae', 'Rae'],
  ['ghost', 'Ghost'],
])
  agents.push(
    (
      await alice('POST', `/v1/companies/${company}/agents`, {
        slug,
        name,
        roleTitle: 'Analyst',
        instructions: 'Do the task. Keep answers short.',
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      })
    ).id,
  );
const invite = await alice('POST', `/v1/tenants/${tenant}/invitations`, { role: 'auditor' });
await client(await token('carol@alpha.test'))('POST', '/v1/invitations/redeem', {
  code: invite.code,
});
console.log(JSON.stringify({ tenant, company, project, tasks, agents }, null, 2));
