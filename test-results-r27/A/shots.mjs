// Round 27 stream A screenshots: an authorization that expired while its blocker is open.
// Creates a task, its open prerequisite and an authorization through the dev API (valid rows),
// waits for the real expiry, captures Home and the task page, then cancels everything it made.
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';

const API = 'http://localhost:4000';
const TENANT = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const PROJECT = '596c5fd8-5d1f-4163-9a70-f6886169218a';
const AGENT = '0b3458fd-f972-435a-b84a-9a83876b2bc1'; // Ada
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r27/A';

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
      ...(ifMatch ? { 'if-match': `"${ifMatch}"` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const mk = async (title, repositoryId) => {
  const r = await call('POST', `/v1/projects/${PROJECT}/tasks`, {
    title,
    ...(repositoryId ? { repositoryId } : {}),
    description: 'Screenshot fixture for an expired authorization.',
    acceptanceCriteria: ['Done'],
  });
  if (r.status !== 201) throw new Error(`task ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const version = async (id) => (await call('GET', `/v1/tasks/${id}`)).body.task.version;

const made = [];
let intentMade = false;
const results = {};
try {
  const blocker = await mk('Publish the refunds contract');
  made.push(blocker.id);
  const task = await mk('Show refunds on the orders page', process.env.REPO || undefined);
  made.push(task.id);
  const dep = await call('POST', `/v1/tasks/${task.id}/dependencies`, {
    dependsOnTaskId: blocker.id,
    reason: 'needs the refunds contract',
  });
  if (dep.status !== 201) throw new Error(`dep ${dep.status} ${JSON.stringify(dep.body)}`);
  const put = await call(
    'PUT',
    `/v1/tasks/${task.id}/run-intent`,
    { agentId: AGENT, expiresAt: new Date(Date.now() + 61_500).toISOString(), replacesIntentId: null },
    await version(task.id),
  );
  if (put.status !== 200) throw new Error(`intent ${put.status} ${JSON.stringify(put.body)}`);
  intentMade = true;
  await new Promise((r) => setTimeout(r, 64_000));
  for (const [name, opts] of [
    ['1440-light', { width: 1440, height: 900, dark: false }],
    ['375-dark', { width: 375, height: 812, dark: true }],
  ]) {
    const { page, close } = await open('alice@alpha.test', opts);
    try {
      await page.goto(`http://localhost:3000/t/${TENANT}?kind=authorization_expired`);
      await page.waitForSelector('text=Authorization expired');
      results[`home-${name}`] = await shot(page, `${OUT}/home-expired-${name}.png`);
      await page.goto(`http://localhost:3000/t/${TENANT}/task/${task.id}#handoff`);
      await page.waitForSelector('text=Review terms and renew');
      results[`task-${name}`] = await shot(page, `${OUT}/task-expired-${name}.png`);
      await page.getByRole('button', { name: 'Review terms and renew' }).click();
      await page.waitForSelector('text=Renew the authorization');
      results[`renew-${name}`] = await shot(page, `${OUT}/task-renew-form-${name}.png`);
    } finally {
      await close();
    }
  }
} finally {
  const [blockerId, taskId] = made;
  if (intentMade && taskId) results.cancelIntent = (await call('DELETE', `/v1/tasks/${taskId}/run-intent`)).status;
  for (const id of [taskId, blockerId].filter(Boolean))
    results[`cancel-${id}`] = (
      await call('POST', `/v1/tasks/${id}/transitions`, { to: 'cancelled', reason: 'screenshot fixture' }, await version(id))
    ).status;
  console.log(JSON.stringify(results, null, 2));
}
