import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { PRIVATE_WORKER_REQUIRED } from '../../packages/domain/src/pools.js';
import { tokenFor } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 11 browser journey (ADR-0220): from the Worker pools page an owner opens one
 * installation's detected agents, sees Codex detected but not certified and not eligible, sees it
 * go stale when the report expires (the history stays), and sees it detected again after the
 * installation reports. The installation enrolls, signs in and reports through the real pool
 * endpoints, as the worker binary does. One arrangement uses the superuser on the dev database:
 * the report is moved two hours into the past so it has expired. Needs worker pools enabled on
 * the API (development and test enable them).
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

let sequence = Date.now();
const report = (bearer: string, installation: string) =>
  call(`/v1/worker-pools/installations/${installation}/cli-inventory`, {
    method: 'POST',
    bearer,
    body: {
      reportId: randomUUID(),
      sequence: ++sequence,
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
        {
          probe: 'claude_code',
          status: 'missing',
          version: null,
          executableSha256: null,
          failure: null,
        },
        {
          probe: 'hermes',
          status: 'unsupportedProbe',
          version: null,
          executableSha256: null,
          failure: null,
        },
      ],
    },
  });

test('an owner follows an installation to its last CLI observation and sees it refresh', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `CLI ${run}`, slug: `cli-${run}` },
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

  // An installation enrolls with its own key, proves possession, heartbeats and reports.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const enrolled = await call('/v1/worker-pools/installations', {
    method: 'POST',
    bearer: pool.token,
    body: {
      publicKey: publicKey.export({ format: 'jwk' }).x,
      version: PRIVATE_WORKER_REQUIRED,
    },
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
  await report(token, installation);

  await signIn(page);
  await page.goto(`/t/${tenant}/c/${company}/worker-pools`);
  const region = page.getByRole('region', { name: 'Detected agents' });
  await expect(region).toContainText('Codex 0.172.0');
  await region
    .getByRole('link', { name: `Detected agents on installation ${installation.slice(0, 8)}` })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: 'Detected agents' })).toBeVisible();
  const codex = page.locator('#backend-codex');
  await expect(codex).toContainText('Detected');
  await expect(codex).toContainText('0.172.0');
  await expect(codex).toContainText('Not certified');
  await expect(page.locator('#backend-claude_code')).toContainText('Not installed');
  await expect(page.locator('#backend-hermes')).toContainText('No probe');
  await expect(page.locator('#backend-gemini_cli')).toContainText('Never probed');
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(axe.violations).toEqual([]);

  // The report expires: the observation stays as history, the state turns stale.
  const dbName = new URL(serverEnv.DATABASE_URL ?? 'postgres://x@h/aicos').pathname.slice(1);
  const su = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await su.connect();
  try {
    await su.query('BEGIN');
    await su.query('SET LOCAL session_replication_role = replica');
    await su.query(
      `UPDATE installation_cli_reports
          SET observed_at = observed_at - interval '2 hours', received_at = received_at - interval '2 hours',
              expires_at = expires_at - interval '2 hours'
        WHERE installation_id = $1`,
      [installation],
    );
    await su.query('COMMIT');
  } finally {
    await su.end();
  }
  await page.getByRole('link', { name: 'Check again' }).click();
  await expect(codex).toContainText('Stale');
  // The page-level notice (each stale row also explains itself).
  await expect(
    page.getByRole('status').filter({ hasText: 'The latest report expired' }),
  ).toBeVisible();

  // The installation reports again: detected now.
  await call('/v1/worker-pools/heartbeat', {
    method: 'POST',
    bearer: token,
    body: { version: PRIVATE_WORKER_REQUIRED },
  });
  await report(token, installation);
  await page.getByRole('link', { name: 'Check again' }).click();
  await expect(codex).toContainText('Detected');
  await expect(codex).not.toContainText('Stale');

  // Keyboard: from the top of a freshly loaded page, Check again is reachable by Tab and every
  // stop on the way shows its focus. (Clicking Check again re-renders the same URL and leaves
  // focus on it; the next Tab would leave the page, as nothing focusable follows it.)
  await page.reload();
  const again = page.getByRole('link', { name: 'Check again' });
  for (let i = 0; i < 40 && !(await again.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press('Tab');
    await expect(page.locator(':focus')).toBeVisible();
  }
  await expect(again).toBeFocused();
});
