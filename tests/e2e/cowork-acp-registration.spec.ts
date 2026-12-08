import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { PRIVATE_WORKER_REQUIRED } from '../../packages/domain/src/pools.js';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 12b browser journey (ADR-0236): an owner registers a custom ACP agent on an enrolled
 * installation (path, argument vector, credential reference), the installation resolves its
 * executable through the real pool endpoint, the owner requests a handshake test and sees it
 * refused with nothing run, repairs the arguments (the repair diff and "retest required" show),
 * reads the empty mode matrix with its missing proofs, and revokes the registration. No agent
 * binary runs. Needs worker pools and the secret store enabled on the API.
 */
const run = Date.now().toString(36);

async function signIn(page: Page, user = 'alice@alpha.test') {
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
}

async function call(
  path: string,
  init: { method?: string; body?: unknown; h?: object; bearer?: string } = {},
) {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${init.bearer ?? (await tokenFor('alice@alpha.test'))}`,
      'Content-Type': 'application/json',
      ...init.h,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const json = res.status === 204 ? null : await res.json();
  if (!res.ok)
    throw new Error(`${init.method ?? 'GET'} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

test('an owner registers, tests, repairs and revokes a custom ACP agent', async ({ page }) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', { method: 'POST', body: { name: `ACP ${run}`, slug: `acp-${run}` } })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
  await call(`/v1/companies/${company}/secrets/ACME_KEY`, {
    method: 'PUT',
    body: { value: `k-${run}` },
    h,
  });
  const pool = await call(`/v1/companies/${company}/worker-pools`, {
    method: 'POST',
    body: { name: 'Build servers' },
    h,
  });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const enrolled = await call('/v1/worker-pools/installations', {
    method: 'POST',
    bearer: pool.token,
    body: { publicKey: publicKey.export({ format: 'jwk' }).x, version: PRIVATE_WORKER_REQUIRED },
  });
  const installation = enrolled.installationId as string;
  const { challenge } = await call(`/v1/worker-pools/installations/${installation}/challenge`, {
    method: 'POST',
  });
  const message = Buffer.from(`aicos-installation-credential/v1\n${installation}\n${challenge}`);
  const { token } = await call(`/v1/worker-pools/installations/${installation}/credentials`, {
    method: 'POST',
    body: { challenge, signature: sign(null, message, privateKey).toString('base64url') },
  });
  const heartbeat = () =>
    call('/v1/worker-pools/heartbeat', {
      method: 'POST',
      bearer: token,
      body: { version: PRIVATE_WORKER_REQUIRED },
    });
  await heartbeat();
  /** The installation resolves every listed registration to the same stand-in digest. */
  const resolveAll = async () => {
    const { registrations } = await call(
      `/v1/worker-pools/installations/${installation}/acp-registrations`,
      { bearer: token },
    );
    for (const r of registrations)
      await call(`/v1/worker-pools/installations/${installation}/acp-resolutions`, {
        method: 'POST',
        bearer: token,
        body: {
          registrationId: r.registrationId,
          revision: r.revision,
          status: 'resolved',
          executableSha256: `sha256:${'a'.repeat(64)}`,
          observedAt: new Date().toISOString(),
        },
      });
  };

  await signIn(page);
  const url = `/t/${tenant}/c/${company}/worker-pools/detected-agents/${pool.id}/${installation}`;
  await page.goto(url);
  const section = page.getByRole('region', { name: /Custom ACP agents/ });
  await expect(section).toContainText('Live ACP handshakes and runs are off.');
  await expect(section).toContainText('No custom ACP agent is registered on this installation.');

  // Register: structured fields only.
  await section.getByRole('button', { name: 'Register ACP agent' }).click();
  const reg = page.getByRole('dialog', { name: 'Register a custom ACP agent' });
  await reg.getByLabel('Name').fill('Acme agent');
  await reg.getByLabel('Executable path').fill('/opt/agents/acme-acp');
  await reg.getByLabel('Arguments').fill('--acp\n--log-level\nwarn');
  await reg.getByLabel('Credential references').fill('ACME_API_KEY=ACME_KEY');
  await reg.getByRole('button', { name: 'Register agent' }).click();
  await expect(page.getByText(/Registered Acme agent\./)).toBeVisible();
  await page.reload();
  await expect(section).toContainText('Not resolved');

  await resolveAll();
  await heartbeat();
  await page.reload();
  await expect(section).toContainText('Not tested');
  await expect(section).toContainText('5 of 10 prerequisites unmet.');
  await expect(section).toContainText('Reported by the customer host');
  await expect(section).toContainText('No mode is known for this revision');
  await expect(section).toContainText('Bounded full-auto: not offered.');
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(axe.violations).toEqual([]);

  // Test: recorded as refused, nothing runs.
  await section.getByRole('button', { name: 'Test handshake' }).click();
  const test1 = page.getByRole('dialog', { name: 'Test Acme agent, revision 1' });
  await expect(test1).toContainText('nothing runs, is dispatched or is charged');
  await test1.getByRole('button', { name: 'Record test request' }).click();
  await expect(page.getByText(/Recorded as refused: 5 of 10 prerequisites unmet\./)).toBeVisible();
  await page.reload();
  await expect(section).toContainText('Test refused');

  // Repair the arguments: a new revision that needs a retest, with its diff.
  await section.getByRole('button', { name: 'Repair' }).click();
  const repair = page.getByRole('dialog', { name: 'Repair Acme agent' });
  await repair.getByLabel('Arguments').fill('--acp');
  await repair.getByRole('button', { name: 'Repair registration' }).click();
  await expect(page.getByText(/Repaired as revision 2\./)).toBeVisible();
  await resolveAll();
  await page.reload();
  await expect(section).toContainText('Repaired, retest required');
  await expect(section).toContainText('Last repair changed');
  await expect(section.getByRole('button', { name: 'Retest' })).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Test handshake' })).toBeVisible();

  // Keyboard: the register control is reachable and returns focus on Escape.
  const trigger = section.getByRole('button', { name: 'Register ACP agent' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Register a custom ACP agent' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();

  // Revoke: terminal; no further test, repair or revoke is offered.
  await section.getByRole('button', { name: 'Revoke' }).click();
  const revoke = page.getByRole('dialog', { name: 'Revoke Acme agent' });
  await revoke.getByLabel('Reason').fill('Replaced by another agent');
  await revoke.getByRole('button', { name: 'Revoke registration' }).click();
  const confirm = page.getByRole('alertdialog');
  if (await confirm.isVisible().catch(() => false))
    await confirm.getByRole('button', { name: /Revoke/ }).click();
  await expect(page.getByText(/Registration revoked\./)).toBeVisible();
  await page.reload();
  await expect(section).toContainText('Revoked');
  await expect(section.getByRole('button', { name: 'Test handshake' })).toHaveCount(0);
});
