import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 18 browser journey (BATCH6 §18, ADR-0246): from a ready task with a repository, preview
 * two attempts (employees and reservations against the headroom), start both, open each
 * attempt's evidence, select Attempt B and read the selection receipt beside the loser's kept
 * spend; the publication confirmation names its destination. Records go through the real API
 * with a real Keycloak token; only what a worker would record (verified repository, the attempts'
 * prepared workspace, file writes and end) is arranged with the superuser on the dev database.
 */
const run = Date.now().toString(36);
const sha = (t: string) => `sha256:${createHash('sha256').update(t).digest('hex')}`;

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

test('Compare attempts: preview, start two, open evidence, select one, confirm publication', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Compare ${run}`, slug: `cmp-${run}` },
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
  const product = (
    await call(`/v1/companies/${company}/products`, {
      method: 'POST',
      body: { slug: 'shop', name: 'Shop' },
      h,
    })
  ).id as string;
  const app = (
    await call(`/v1/companies/${company}/applications`, {
      method: 'POST',
      body: { slug: 'shop', name: 'Shop', productId: product, owningProjectId: project },
      h,
    })
  ).id as string;
  const policy = await call(`/v1/companies/${company}/execution-policy`, { h });
  await call(`/v1/companies/${company}/execution-policy`, {
    method: 'PUT',
    body: {
      allowedTools: ['workspace_read', 'workspace_write', 'workspace_list'],
      allowedModelRoutes: ['ollama:qwen3:4b'],
      maxSteps: 3,
      maxToolCalls: 10,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 600,
      maxCostMicros: 2_000_000,
    },
    h: { ...h, 'If-Match': `"${policy.version}"` },
  });
  const employee = async (slug: string, name: string) =>
    (
      await call(`/v1/companies/${company}/agents`, {
        method: 'POST',
        body: {
          slug,
          name,
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list'],
          modelRoute: 'ollama:qwen3:4b',
        },
        h,
      })
    ).id as string;
  await employee('ada', 'Ada');
  await employee('rex', 'Rex');
  const connection = (
    await call(`/v1/companies/${company}/connections`, {
      method: 'POST',
      body: {
        displayName: 'GitHub',
        credentialRef: `env:T_${tenant.replace(/-/g, '').toUpperCase()}_GH`,
      },
      h,
    })
  ).id as string;
  const repo = (
    await call(`/v1/applications/${app}/repositories`, {
      method: 'POST',
      body: { url: `https://github.com/acme/shop-${run}` },
      h,
    })
  ).id as string;
  const dbName = new URL(serverEnv.DATABASE_URL ?? 'postgres://x@h/aicos').pathname.slice(1);
  const su = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await su.connect();
  try {
    await su.query(
      `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
      [connection],
    );
    await su.query(
      `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
      [repo, connection],
    );
  } finally {
    await su.end();
  }
  const task = await call(`/v1/projects/${project}/tasks`, {
    method: 'POST',
    body: {
      title: 'Round totals to cents',
      description: 'Round the order total.',
      acceptanceCriteria: ['Totals are rounded'],
      repositoryId: repo,
    },
    h,
  });
  await call(`/v1/tasks/${task.id}/transitions`, {
    method: 'POST',
    body: { to: 'ready', reason: 'go' },
    h: { ...h, 'If-Match': `"${task.version}"` },
  });

  await signIn(page);
  await page.goto(`/t/${tenant}/task/${task.id}`);
  await page.getByRole('link', { name: 'Compare two attempts' }).click();
  await expect(page.getByText('No comparison has been started for this task.')).toBeVisible();
  await page.getByLabel('Attempt A employee').selectOption({ label: 'Ada (Engineer)' });
  await page.getByLabel('Attempt B employee').selectOption({ label: 'Rex (Engineer)' });
  await page.getByLabel('Attempt A reservation (USD)').fill('0.30');
  await page.getByLabel('Attempt B reservation (USD)').fill('0.40');
  await page.getByRole('button', { name: 'Preview' }).click();
  const preview = page.getByLabel('Preview');
  await expect(preview.getByText('$0.70', { exact: false })).toBeVisible();
  await preview.getByRole('button', { name: 'Start both attempts' }).click();
  await expect(page.getByRole('heading', { name: 'Attempt A' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Attempt B' })).toBeVisible();
  await expect(page.getByText(/^comparison\//).first()).toBeVisible();

  // What the workers record: each attempt prepared its copy, wrote one file and finished. The
  // live hosted worker picks both runs up at once and ends them (no model is reachable here), so
  // wait for that end, then replace what it recorded after RUN_STARTED with the finished attempt.
  // Run events are append-only and a terminal run is fenced; this fixture write skips those
  // triggers for its own transaction only, as cowork-workbench-viewers does.
  const group = page.url().split('/').pop()!;
  const g = await call(`/v1/comparison-groups/${group}`, { h });
  for (const a of g.attempts as { run: { id: string } }[])
    await expect
      .poll(async () => (await call(`/v1/agent-runs/${a.run.id}`, { h })).state, {
        timeout: 90_000,
      })
      .toMatch(/succeeded|failed|cancelled/);
  const su2 = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await su2.connect();
  try {
    for (const [i, text] of ['Math.round(c)\n', 'Math.round(c * 100) / 100\n'].entries()) {
      const r = g.attempts[i].run.id as string;
      const ev = (seq: number, type: string, payload: unknown) =>
        su2.query(
          `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
          [tenant, company, r, seq, type, JSON.stringify(payload)],
        );
      await su2.query('BEGIN');
      try {
        await su2.query('SET LOCAL session_replication_role = replica');
        await su2.query('DELETE FROM run_events WHERE run_id = $1 AND seq > 1', [r]);
        await ev(2, 'WORKSPACE_PREPARED', { baseSha: 'a'.repeat(40), defaultBranch: 'main' });
        const a = (
          await su2.query<{ id: string }>(
            `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
             VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
            [tenant, company, sha(text), Buffer.byteLength(text), Buffer.from(text), r],
          )
        ).rows[0]!.id;
        await ev(3, 'TOOL_SUCCEEDED', {
          tool: 'workspace_write',
          path: 'src/total.mjs',
          artifactId: a,
          sha256: sha(text),
        });
        await ev(5, 'RUN_COMPLETED', { reason: 'done' });
        await su2.query(
          `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', failure_reason = NULL, ended_at = now() WHERE id = $1`,
          [r],
        );
        await su2.query('COMMIT');
      } catch (e) {
        await su2.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await su2.end();
  }
  await page.reload();
  await expect(page.getByText('Open this attempt’s evidence before selecting it.')).toHaveCount(2);

  // Open B's evidence (recorded), then select it with the keyboard; the confirmation names it.
  await page
    .getByRole('region', { name: 'Attempt B' })
    .getByRole('link', { name: 'Open evidence' })
    .click();
  await expect(page.getByRole('heading', { name: 'Attempt B evidence' })).toBeVisible();
  const b = page.getByRole('region', { name: 'Attempt B' });
  await b.getByRole('button', { name: 'Select this result' }).focus();
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('alertdialog');
  await expect(confirm.getByText(/can never publish/)).toBeVisible();
  await confirm.getByRole('button', { name: 'Select this result' }).click();
  await expect(page.getByRole('heading', { name: 'Selection receipt' })).toBeVisible();
  await expect(page.getByText(/Attempt A keeps its evidence/)).toBeVisible();

  // Publication shows its destination before anything starts; cancel leaves nothing started.
  await page.getByRole('button', { name: 'Publish selected result' }).click();
  const pub = page.getByRole('alertdialog');
  await expect(pub.getByText(/Round totals to cents/)).toBeVisible();
  await pub.getByRole('button', { name: 'Cancel' }).click();
  // The dialog fades out; wait until it has closed before measuring the page.
  await expect(pub).toBeHidden();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('heading', { name: 'Selection receipt' })).toBeVisible();
  }
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual(
    [],
  );
});
