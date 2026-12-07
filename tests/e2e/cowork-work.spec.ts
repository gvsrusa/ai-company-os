import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 03 browser journey (DECISIONS §4): the work inbox and activity open the exact records
 * they were read from, and Back returns to the same row. Records are created through the real API
 * with a real Keycloak token. One arrangement is made with the superuser on the dev database: the
 * run's own events are moved after 600 copies of a timeline event, so its queued event sits beyond
 * the first timeline page (ADR-0149) and the link must name `?after=` of the page that holds it.
 *
 * Expects the Cowork landing (`/c/{companyId}/cowork`, owned by the batch lead) to mount
 * `CoworkWork` and `ActivitySummary`.
 */
const run = Date.now().toString(36);

async function signIn(page: Page, user = 'alice@alpha.test') {
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
}

async function call(path: string, init: { method?: string; body?: unknown; h?: object } = {}) {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${await tokenFor('alice@alpha.test')}`,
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

test('Cowork work and activity lead to exact records and back', async ({ page }) => {
  test.setTimeout(180_000);
  // Seed: tenant, company, project, agent, a proposed task and a task with one run.
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Cowork ${run}`, slug: `cowork-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
  const project = (
    await call(`/v1/companies/${company}/projects`, {
      method: 'POST',
      body: { slug: 'commerce', name: 'Commerce' },
      h,
    })
  ).id as string;
  await call(`/v1/companies/${company}/execution-policy`, {
    method: 'PUT',
    body: {
      allowedTools: ['task_details'],
      allowedModelRoutes: ['ollama:qwen3:4b'],
      maxSteps: 3,
      maxToolCalls: 2,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 120,
    },
    h: { ...h, 'If-Match': '"0"' },
  });
  const agent = (
    await call(`/v1/companies/${company}/agents`, {
      method: 'POST',
      body: {
        slug: 'ada',
        name: 'Ada',
        roleTitle: 'Analyst',
        instructions: 'Do the task.',
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    })
  ).id as string;
  const proposed = (
    await call(`/v1/projects/${project}/tasks`, {
      method: 'POST',
      body: { title: 'Rank export markets' },
      h,
    })
  ).id as string;
  const worked = (
    await call(`/v1/projects/${project}/tasks`, {
      method: 'POST',
      body: { title: 'Summarize orders' },
      h,
    })
  ).id as string;
  await call(`/v1/tasks/${worked}/transitions`, {
    method: 'POST',
    body: { to: 'ready', reason: 'go' },
    h: { ...h, 'If-Match': '"1"' },
  });
  const runId = (
    await call(`/v1/tasks/${worked}/runs`, { method: 'POST', body: { agentId: agent }, h })
  ).id as string;
  // Let the run end (whatever the dev worker and model do), then never touch it again.
  await call(`/v1/agent-runs/${runId}/cancel`, { method: 'POST', body: {}, h }).catch(() => null);
  await expect
    .poll(async () => (await call(`/v1/agent-runs/${runId}`, { h })).state, { timeout: 90_000 })
    .toMatch(/succeeded|failed|cancelled/);

  const dbName = new URL(serverEnv.DATABASE_URL ?? 'postgres://x@h/aicos').pathname.slice(1);
  const su = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await su.connect();
  try {
    await su.query('BEGIN');
    await su.query('SET LOCAL session_replication_role = replica');
    await su.query('UPDATE run_events SET seq = seq + 10000 WHERE run_id = $1', [runId]);
    await su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, schema_version, payload, created_at)
       SELECT e.tenant_id, e.company_id, e.run_id, g, 'MODEL_REQUESTED', 1, '{}'::jsonb, e.created_at
         FROM (SELECT * FROM run_events WHERE run_id = $1 ORDER BY seq LIMIT 1) e
        CROSS JOIN generate_series(0, 599) g`,
      [runId],
    );
    await su.query('COMMIT');
  } finally {
    await su.end();
  }

  await signIn(page);
  const base = `/t/${tenant}/c/${company}/cowork`;

  // Activity: the queued line opens the event on the timeline page that holds it.
  await page.goto(`${base}/activity`);
  await expect(page.getByRole('heading', { level: 1, name: 'Cowork activity' })).toBeVisible();
  const queued = page.getByRole('link', { name: /queued Ada on Summarize orders/ });
  await expect(queued).toHaveAttribute(
    'href',
    new RegExp(`/run/${runId}\\?after=\\d+#event-10000$`),
  );
  await queued.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/run/${runId}\\?after=\\d+#event-10000$`));
  await expect(page.locator('#event-10000')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${base}/activity`));
  await expect(queued).toBeVisible();
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(axe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual(
    [],
  );

  // Work inbox on the landing: select a row in the list pane, open its task, return to it.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(base);
  const pane = page.getByRole('navigation', { name: 'Work in this company' });
  await pane.getByRole('link', { name: /Rank export markets/ }).click();
  await expect(page).toHaveURL(new RegExp(`work=${proposed}`));
  const summary = page.getByLabel('Selected task');
  // A successful evidence read that found none says so (a failed read says "Couldn’t be read").
  await expect(summary).toContainText('None recorded');
  await expect(summary).toContainText('Since it was created');
  await summary.getByRole('link', { name: 'Open task' }).click();
  await expect(page).toHaveURL(new RegExp(`/task/${proposed}`));
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`work=${proposed}`));
  await expect(pane.getByRole('link', { name: /Rank export markets/ })).toHaveAttribute(
    'aria-current',
    'page',
  );
  // Keyboard: J/K move through the list pane.
  await pane.getByRole('link', { name: /Rank export markets/ }).focus();
  await page.keyboard.press('k');
  await expect(pane.getByRole('link', { name: /Summarize orders/ })).toBeFocused();

  // Narrow: every row in place, no horizontal scroll.
  for (const width of [375, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator(`#work-${worked}`)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
});
