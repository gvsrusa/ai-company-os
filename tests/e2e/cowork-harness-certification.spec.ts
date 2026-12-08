import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { PRIVATE_WORKER_REQUIRED } from '../../packages/domain/src/pools.js';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 12 browser journey (ADR-0229): an owner opens an installation's detected agents, reads
 * the Codex harness certification (detected, not eligible for a test, live harness runs off, each
 * prerequisite with who observed it), requests a certification test, and sees it recorded as
 * refused with nothing run or charged. The installation enrolls, signs in and reports through the
 * real pool endpoints. No harness binary runs. Needs worker pools enabled on the API.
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

test('an owner requests a Codex certification test and sees it refused with its prerequisites', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Harness ${run}`, slug: `harness-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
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
  await call('/v1/worker-pools/heartbeat', {
    method: 'POST',
    bearer: token,
    body: { version: PRIVATE_WORKER_REQUIRED },
  });
  await call(`/v1/worker-pools/installations/${installation}/cli-inventory`, {
    method: 'POST',
    bearer: token,
    body: {
      reportId: randomUUID(),
      sequence: Date.now(),
      observedAt: new Date().toISOString(),
      expiresInSeconds: 1800,
      observations: [
        {
          probe: 'codex',
          status: 'detected',
          version: '0.172.0',
          executableSha256: `sha256:${'a'.repeat(64)}`,
          failure: null,
        },
      ],
    },
  });

  await signIn(page);
  await page.goto(
    `/t/${tenant}/c/${company}/worker-pools/detected-agents/${pool.id}/${installation}`,
  );
  const section = page.getByRole('region', { name: 'Harness certification' });
  await expect(section).toContainText('Live harness runs are off.');
  await expect(section).toContainText('Detected, not eligible for a test');
  await expect(section).toContainText('5 of 9 prerequisites unmet.');
  await expect(section).toContainText('Reported by the customer host');
  await expect(section).toContainText('None: no mode can be launched on this binary');
  await expect(section).toContainText('No attempt recorded.');
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(axe.violations).toEqual([]);

  // Request a test: it is recorded as refused, and nothing runs.
  await section.getByRole('button', { name: 'Request certification test' }).click();
  const dialog = page.getByRole('dialog', { name: 'Test Codex 0.172.0' });
  await expect(dialog).toContainText('nothing runs, is dispatched or is charged');
  await dialog.getByRole('button', { name: 'Record test request' }).click();
  await expect(page.getByText(/Recorded as refused: 5 of 9 prerequisites unmet\./)).toBeVisible();
  await page.reload();
  await expect(section.getByRole('table')).toContainText('Refused');
  await expect(section.getByRole('table')).toContainText('Nothing ran, nothing charged');

  // Keyboard: the test control is reachable and opens with Enter.
  await page.reload();
  const trigger = section.getByRole('button', { name: 'Request certification test' });
  await trigger.focus();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Test Codex 0.172.0' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});
