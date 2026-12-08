import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 13b browser journey (BATCH4 §13b, ADR-0227 addendum): a run's Web sources keep every
 * citation's external link; where the deployment runs an isolated browser, a citation opens as
 * an isolated session whose page shows the source, destination, control holder and the worker's
 * cleanup result, with stop and a confirmed clear. Records are created through the real API with
 * a real Keycloak token; the completed run and its recorded search receipt (worker-written) are
 * arranged with the superuser on the dev database, as admin-ui.spec.ts does for runs.
 */
const run = Date.now().toString(36);
const isolated = serverEnv.AICOS_BROWSER_SESSIONS === 'enabled';

async function signIn(page: Page) {
  await page.goto('/');
  await page.fill('#username', 'alice@alpha.test');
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

async function a11y(page: Page, what: string) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
  expect(
    r.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious'),
    what,
  ).toEqual([]);
}

test('Web sources: external link always, isolated session only where the deployment runs one', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Browse ${run}`, slug: `browse-${run}` },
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
      body: { slug: 'research', name: 'Research' },
      h,
    })
  ).id as string;
  const agent = (
    await call(`/v1/companies/${company}/agents`, {
      method: 'POST',
      body: {
        slug: 'researcher',
        name: 'Researcher',
        roleTitle: 'Researcher',
        instructions: 'Search and cite.',
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    })
  ).id as string;
  const task = (
    await call(`/v1/projects/${project}/tasks`, {
      method: 'POST',
      body: { title: 'Research row security' },
      h,
    })
  ).id as string;

  const dbName = new URL(serverEnv.DATABASE_URL ?? 'postgres://x@h/aicos').pathname.slice(1);
  const su = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await su.connect();
  const runId = (
    await su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version,
         instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits,
         effective_tools, initiated_by, state, outcome, output, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, ag.id, ag.version,
              ag.instructions_digest, 'test', 'recorded', 'test', 'e2e-browse-' || t.id,
              '{"maxSteps":2,"maxToolCalls":1,"maxTotalTokens":1000,"maxDurationSeconds":60}',
              '{web_search}', t.created_by, 'succeeded', 'completed_unverified',
              'Use row-level security [1].', now()
         FROM tasks t JOIN agents ag ON ag.id=$2 AND ag.company_id=t.company_id
        WHERE t.id=$1 RETURNING id`,
      [task, agent],
    )
  ).rows[0]!.id;
  const receipt = {
    adapter: 'search-json-v1',
    connector: 'web',
    connectorName: 'Search',
    query: 'row level security',
    destination: 'https://search.example/search',
    requested: true,
    bounds: { maxResults: 3, maxBytes: 262144, timeoutMs: 10000 },
    outcome: 'ok',
    status: 200,
    retrievedAt: new Date().toISOString(),
    responseSha256: 'sha256:' + 'c'.repeat(64),
    credentialPath: 'broker',
    charge: 'unknown',
    dropped: 0,
    citations: [
      {
        ref: 1,
        rank: 1,
        kind: 'search_snippet',
        title: 'Row security policies',
        url: 'https://www.postgresql.org/docs/current/ddl-rowsecurity.html',
        excerpt: 'Tables can have row security policies.',
      },
    ],
  };
  for (const [seq, type, payload] of [
    [4, 'TOOL_REQUESTED', { tool: 'web_search', argumentsPreview: '{}' }],
    [5, 'TOOL_ALLOWED', { tool: 'web_search' }],
    [6, 'TOOL_SUCCEEDED', { tool: 'web_search', webRetrieval: receipt }],
  ] as const)
    await su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenant, company, runId, seq, type, JSON.stringify(payload)],
    );
  await su.end();

  await signIn(page);
  await page.goto(`/t/${tenant}/run/${runId}`);
  const sources = page.getByRole('region', { name: /Web sources/ });
  await expect(sources.getByText('Row security policies', { exact: true })).toBeVisible();
  const external = sources.getByRole('link', { name: /ddl-rowsecurity\.html/ });
  await expect(external).toHaveAttribute('target', '_blank');
  await expect(external).toHaveAttribute('rel', /noopener/);
  await expect(sources.getByText(/Open externally/)).toBeVisible();
  await a11y(page, 'run web sources');

  if (!isolated) {
    // No isolated browser on this deployment: no isolated action is offered, and the
    // inspection line says why.
    await expect(sources.getByRole('button', { name: 'Open in isolated browser' })).toHaveCount(0);
    await expect(sources.getByText(/Isolated page inspection: unavailable/)).toBeVisible();
    return;
  }

  await sources.getByRole('button', { name: 'Open in isolated browser' }).click();
  await expect(page).toHaveURL(new RegExp(`/run/${runId}/browser/`));
  await expect(page.getByRole('heading', { name: 'Row security policies' })).toBeVisible();
  await expect(page.getByText('Waiting for an isolated browser').first()).toBeVisible();
  await expect(
    page.getByText('https://www.postgresql.org', { exact: false }).first(),
  ).toBeVisible();
  await a11y(page, 'browser session (requested)');
  // Keyboard: the stop action is reachable and operable without a pointer.
  const stop = page.getByRole('button', { name: 'Stop' });
  await stop.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Stop: no browser had started')).toBeVisible();
  await page.getByRole('button', { name: 'Clear data' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('logins and local storage');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Clear data' }).click();
  await expect(page.getByText('Clear data: no browser data existed')).toBeVisible();
  await expect(page.getByText('Data cleared').first()).toBeVisible();
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('heading', { name: 'Row security policies' })).toBeVisible();
  }
  await a11y(page, 'browser session (cleared)');
});
