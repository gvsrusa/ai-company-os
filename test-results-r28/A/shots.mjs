// Round 28 stream A screenshots: the "Repository change required" start option and the run page's
// Repository change row. Creates one ready task through the dev API (valid rows), captures the
// start form, then cancels the task. The run page is an existing run (read only).
import { writeFileSync } from 'node:fs';
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';

const API = 'http://localhost:4000';
const TENANT = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const COMPANY = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const PROJECT = '596c5fd8-5d1f-4163-9a70-f6886169218a';
const REPO = '933acb28-5576-4ebb-8a6c-fdb84990d8ef';
const AGENT = '0b3458fd-f972-435a-b84a-9a83876b2bc1';
const RUN_TENANT = '8e6c7efa-b86c-4569-bf02-fdd11962cb1c';
const RUN = '822aa465-7ff9-47a3-aeec-be2cb3f504aa';
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r28/A';

const tok = await (
  await fetch('http://localhost:8080/realms/aicos/protocol/openid-connect/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'aicos-test',
      username: 'alice@alpha.test',
      password: 'dev-only-Password1!',
      scope: 'openid',
    }),
  })
).json();
const call = async (method, path, body, ifMatch) => {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${tok.access_token}`,
      'x-tenant-id': TENANT,
      'content-type': 'application/json',
      ...(ifMatch !== undefined ? { "if-match": `"${ifMatch}"` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const version = async (id) => (await call('GET', `/v1/tasks/${id}`)).body.task.version;
const results = {};
// The company policy is widened to allow workspace writes for the capture and restored after.
const pol = await call('GET', `/v1/companies/${COMPANY}/execution-policy`);
if (pol.status !== 200) throw new Error(`policy ${pol.status}`);
const { version: polVersion, allowedTools, allowedModelRoutes, maxSteps, maxToolCalls, maxTotalTokens,
  maxDurationSeconds, maxCostMicros, routing, sandboxNetwork } = pol.body;
const base = { allowedModelRoutes, maxSteps, maxToolCalls, maxTotalTokens, maxDurationSeconds,
  maxCostMicros, routing, sandboxNetwork };
const widened = await call('PUT', `/v1/companies/${COMPANY}/execution-policy`,
  { ...base, allowedTools: [...new Set([...allowedTools, 'workspace_read', 'workspace_write'])] }, polVersion);
if (widened.status !== 200) throw new Error(`widen ${widened.status} ${JSON.stringify(widened.body)}`);
let taskId = null;
try {
const t = await call('POST', `/v1/projects/${PROJECT}/tasks`, {
  title: 'Add a refunds column to the orders page',
  repositoryId: REPO,
  description: 'Screenshot fixture for the repository change option.',
  acceptanceCriteria: ['The orders page shows refunds'],
});
if (t.status !== 201) throw new Error(`task ${t.status} ${JSON.stringify(t.body)}`);
taskId = t.body.id;
  const r = await call('POST', `/v1/tasks/${taskId}/transitions`, { to: 'ready', reason: 'screenshot' }, await version(taskId));
  if (r.status !== 200) throw new Error(`ready ${r.status} ${JSON.stringify(r.body)}`);
  for (const [name, opts] of [
    ['start-run-1440-light', { width: 1440, height: 900, dark: false }],
    ['start-run-375-dark', { width: 375, height: 812, dark: true }],
  ]) {
    const { page, close } = await open('alice@alpha.test', opts);
    try {
      await page.goto(`http://localhost:3000/t/${TENANT}/task/${taskId}#start-run`);
      const sel = page.locator('select[name="agentId"]');
      await sel.waitFor({ timeout: 30_000 });
      await sel.selectOption(AGENT);
      await page.getByText('Repository change required').waitFor({ timeout: 30_000 });
      results[name] = await shot(page, `${OUT}/${name}.png`);
    } finally {
      await close();
    }
  }
} finally {
  if (taskId) {
    const c = await call('POST', `/v1/tasks/${taskId}/transitions`, { to: 'cancelled', reason: 'screenshot fixture done' }, await version(taskId));
    results.cleanup = c.status;
  }
  const back = await call('PUT', `/v1/companies/${COMPANY}/execution-policy`, { ...base, allowedTools }, widened.body.version);
  results.policyRestored = back.status;
}
writeFileSync(`${OUT}/shots.json`, JSON.stringify(results, null, 1));
console.log(JSON.stringify(results, null, 1));
