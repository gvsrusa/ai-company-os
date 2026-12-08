import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { PRIVATE_WORKER_REQUIRED } from '../../packages/domain/src/pools.js';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 12c browser journey (ADR-0241): an owner pairs a remote OpenClaw gateway on an enrolled
 * installation and receives the pairing text once; the installation claims it through the real
 * pool endpoint (standing in for the private worker's TLS observation with a fixed certificate
 * digest); the owner sees the pinned peer, the unmet live-use checks and a refused mode test,
 * then a changed identity, a disconnect and a terminal revocation. No gateway runs.
 */
const run = Date.now().toString(36);
const PEER = `sha256:${'a'.repeat(64)}`;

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

test('an owner pairs, observes, tests, disconnects and revokes a gateway route', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', { method: 'POST', body: { name: `GW ${run}`, slug: `gw-${run}` } })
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

  await signIn(page);
  const url = `/t/${tenant}/c/${company}/worker-pools/detected-agents/${pool.id}/${installation}`;
  await page.goto(url);
  const section = page.getByRole('region', { name: /Remote gateways/ });
  await expect(section).toContainText('Live remote use is off.');
  await expect(section).toContainText('No gateway is paired on this installation.');

  // Pair: the pairing text is shown once.
  await section.getByRole('button', { name: 'Pair gateway' }).click();
  const pair = page.getByRole('dialog', { name: 'Pair a remote OpenClaw gateway' });
  await pair.getByLabel('Endpoint').fill('wss://Gateway.example.com:443/');
  await pair.getByLabel('Label').fill('Home gateway');
  await pair.getByRole('button', { name: 'Issue pairing text' }).click();
  const text = pair.getByLabel('Pairing text (shown once)');
  await expect(text).toHaveValue(/^aicos-gateway-pair\/v1 /);
  const pairing = await text.inputValue();
  const [, , challengeId, endpoint, nonce] = pairing.split(' ');
  expect(endpoint).toBe('wss://gateway.example.com');
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(section).toContainText('Awaiting claim');

  // The installation claims it after observing the peer.
  const claimed = await call(`/v1/worker-pools/installations/${installation}/gateway-claims`, {
    method: 'POST',
    bearer: token,
    body: {
      challengeId,
      nonce,
      endpoint,
      redirected: false,
      peer: {
        identity: PEER,
        identityKind: 'tlsCertificate',
        transport: 'wss',
        protocol: null,
        build: null,
      },
      modes: [{ id: 'default', name: 'Default' }],
      capabilities: [],
      observedAt: new Date().toISOString(),
    },
  });
  const report = (identity: string) =>
    call(`/v1/worker-pools/installations/${installation}/gateway-connections`, {
      method: 'POST',
      bearer: token,
      body: {
        peerId: claimed.peerId,
        revision: claimed.revision,
        generation: claimed.generation,
        installationGeneration: claimed.installationGeneration,
        outcome: 'connected',
        observedIdentity: identity,
        observedAt: new Date().toISOString(),
      },
    });
  await report(PEER);
  await page.reload();
  await expect(section).toContainText('Paired');
  await expect(section).toContainText('aaaaaaaaaaaa');
  await expect(section).toContainText('2 of 7 prerequisites unmet');
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(axe.violations).toEqual([]);

  // A mode test is recorded as refused; nothing is sent to the gateway.
  await section.getByRole('button', { name: 'Test a mode' }).click();
  const t = page.getByRole('dialog', { name: 'Test a mode of Home gateway' });
  await t.getByRole('button', { name: 'Record test request' }).click();
  await expect(page.getByText(/Recorded as refused:/)).toBeVisible();
  await page.reload();
  await expect(section).toContainText('Refused');

  // A changed identity is shown as such.
  await report(`sha256:${'b'.repeat(64)}`);
  await page.reload();
  await expect(section).toContainText('Identity changed');

  // Keyboard: the pair control is reachable and returns focus on Escape.
  const trigger = section.getByRole('button', { name: 'Pair gateway' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Pair a remote OpenClaw gateway' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();

  // Disconnect, then revoke (terminal).
  await section.getByRole('button', { name: 'Disconnect' }).click();
  const dis = page.getByRole('dialog', { name: 'Disconnect Home gateway' });
  await dis.getByLabel('Reason').fill('Peer certificate changed');
  await dis.getByRole('button', { name: 'Disconnect route' }).click();
  await expect(page.getByText(/Route disconnected\./)).toBeVisible();
  await page.reload();
  await expect(section).toContainText('Disconnected');
  await section.getByRole('button', { name: 'Revoke' }).click();
  const rv = page.getByRole('dialog', { name: 'Revoke Home gateway' });
  await rv.getByLabel('Reason').fill('Gateway retired');
  await rv.getByRole('button', { name: 'Revoke route' }).click();
  const confirm = page.getByRole('alertdialog');
  if (await confirm.isVisible().catch(() => false))
    await confirm.getByRole('button', { name: /Revoke/ }).click();
  await expect(page.getByText(/Route revoked\./)).toBeVisible();
  await page.reload();
  await expect(section).toContainText('Revoked');
  await expect(section.getByRole('button', { name: 'Revoke' })).toHaveCount(0);
});
