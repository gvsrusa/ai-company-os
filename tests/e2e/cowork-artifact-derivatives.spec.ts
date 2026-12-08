import { createHash, randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor, type TestUser } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 22b browser journey (BATCH4 §22b, ADR-0233): from a criterion's evidence reader a
 * reviewer renders a safe view of the exact reviewed bytes (a CSV sheet, HTML flattened to text,
 * a paged Markdown write), traces it to the source digest and renderer build, and sees a converter
 * format refused as not qualified. Layout holds at 375/768/1440 px and axe finds no serious issue.
 * Records are created through the real API with real Keycloak tokens; what only a worker records
 * (a run's file writes, their artifacts and the evidence naming them) is arranged with the
 * superuser on the dev database, as in the 22a journey.
 */
const run = Date.now().toString(36);
const digest = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

async function signIn(page: Page, user: string) {
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
}

async function call(
  path: string,
  init: { method?: string; body?: unknown; h?: object; as?: TestUser } = {},
) {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${await tokenFor(init.as ?? 'alice@alpha.test')}`,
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

test('Artifact derivatives: render a safe view beside the criterion', async ({ page }) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Derive ${run}`, slug: `derive-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const code = (
    await call(`/v1/tenants/${tenant}/invitations`, { method: 'POST', body: { role: 'member' } })
  ).code as string;
  await call('/v1/invitations/redeem', { method: 'POST', body: { code }, as: 'dave@alpha.test' });
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
      h,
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
  const ada = (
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
  const criteria = ['Lists order count and total', 'Report reads clearly'];
  const task = (
    await call(`/v1/projects/${project}/tasks`, {
      method: 'POST',
      body: { title: 'Summarize orders', description: 'Weekly', acceptanceCriteria: criteria },
      h,
    })
  ).id as string;
  const version = async () => (await call(`/v1/tasks/${task}`, { h })).task.version as number;
  await call(`/v1/tasks/${task}/transitions`, {
    method: 'POST',
    body: { to: 'ready', reason: 'go' },
    h: { ...h, 'If-Match': `"${await version()}"` },
  });
  const runId = (
    await call(`/v1/tasks/${task}/runs`, {
      method: 'POST',
      body: { agentId: ada },
      h: { ...h, 'Idempotency-Key': randomUUID() },
    })
  ).id as string;
  await call(`/v1/agent-runs/${runId}/cancel`, { method: 'POST', body: {}, h }).catch(() => null);
  await expect
    .poll(async () => (await call(`/v1/agent-runs/${runId}`, { h })).state, { timeout: 90_000 })
    .toMatch(/succeeded|failed|cancelled/);

  const dbName = new URL(serverEnv.DATABASE_URL ?? 'postgres://x@h/aicos').pathname.slice(1);
  const su = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await su.connect();
  /**
   * Arrange a run as the worker would have finished it. The journey cancels its runs only so the
   * live worker leaves it alone, and the cancellation fence (migration 0079) refuses to let a
   * cancel-requested run succeed; this fixture write skips triggers for its own transaction.
   */
  const arrangeSucceeded = async (sql: string, id: string) => {
    await su.query('BEGIN');
    try {
      await su.query('SET LOCAL session_replication_role = replica');
      await su.query(sql, [id]);
      await su.query('COMMIT');
    } catch (e) {
      await su.query('ROLLBACK');
      throw e;
    }
  };
  try {
    const me = (await call('/v1/me')).id as string;
    const store = async (bytes: Buffer, type: string, kind: string) =>
      (
        await su.query<{ id: string }>(
          `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
          [tenant, company, kind, type, digest(bytes), bytes.length, bytes, runId],
        )
      ).rows[0]!.id;
    const seq0 =
      ((
        await su.query<{ m: number | null }>(
          'SELECT max(seq) AS m FROM run_events WHERE run_id=$1',
          [runId],
        )
      ).rows[0]!.m ?? 0) + 10;
    const writeAt = async (seq: number, text: string, path = 'summary.md') => {
      const bytes = Buffer.from(text);
      const id = await store(bytes, 'text/plain; charset=utf-8', 'file_content');
      await su.query(
        `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
         VALUES ($1,$2,$3,$4,'TOOL_SUCCEEDED',$5)`,
        [
          tenant,
          company,
          runId,
          seq,
          JSON.stringify({
            tool: 'workspace_write',
            path,
            sha256: digest(bytes),
            bytes: bytes.length,
            artifactId: id,
          }),
        ],
      );
      return { id, sha: digest(bytes) };
    };
    const ev = async (id: string, sha: string) =>
      (
        await su.query<{ id: string }>(
          `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
           VALUES ($1,$2,'run',$3,'run_artifact','sandbox:report',$4,$5,'{}',$6) RETURNING id`,
          [tenant, company, runId, `artifact:${id}`, sha, me],
        )
      ).rows[0]!.id;
    const csv = Buffer.from('region,orders,total\nNorth,12,120\n"South, West",3,"1,050"\n');
    const csvEv = await ev(
      await store(csv, 'text/csv; charset=utf-8', 'file_content'),
      digest(csv),
    );
    const html = Buffer.from(
      '<h1>Weekly orders</h1><script>document.title="pwned"</script><p>All 15 orders &amp; totals.</p><img src="https://example.test/x.png">',
    );
    const htmlEv = await ev(
      await store(html, 'text/html; charset=utf-8', 'prototype'),
      digest(html),
    );
    const long = await writeAt(seq0, 'line\n'.repeat(1200), 'notes.md');
    const longEv = await ev(long.id, long.sha);
    const deck = await writeAt(seq0 + 1, 'PK\u0003\u0004ppt/presentation.xml', 'deck.pptx');
    const deckEv = await ev(deck.id, deck.sha);
    await arrangeSucceeded(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      runId,
    );
    await su.query(`UPDATE tasks SET state = 'running' WHERE id = $1 AND state = 'ready'`, [task]);
    await su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [task]);

    await signIn(page, 'dave@alpha.test');
    const here = `/t/${tenant}/task/${task}`;
    const reader = page.getByRole('region', { name: 'Proposed citation for criterion 1' });
    const safe = reader.getByRole('region', { name: 'Safe view' });

    // CSV: render a sheet from the reviewed bytes, with its digests and renderer shown.
    await page.goto(`${here}?crit=0&ev=${csvEv}#criterion-reader`);
    await expect(safe).toContainText('Render a paged view of these exact bytes');
    const button = safe.getByRole('button', { name: 'Render safe view' });
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(safe.getByRole('cell', { name: 'South, West' })).toBeVisible();
    await expect(safe).toContainText(digest(csv));
    await expect(safe).toContainText('aicos-inert@2026.12.1 (inert-v1)');
    await expect(safe).toContainText('Until 30 days after last use');

    // HTML: flattened to text, the script never runs and nothing remote loads.
    await page.goto(`${here}?crit=0&ev=${htmlEv}#criterion-reader`);
    await safe.getByRole('button', { name: 'Render safe view' }).click();
    await expect(safe).toContainText('All 15 orders & totals.');
    await expect(safe).toContainText('scripts and styles removed');
    expect(await page.title()).not.toBe('pwned');
    await expect(safe.locator('img')).toHaveCount(0);

    // Markdown write over 500 lines: paged, Next keeps the criterion and evidence.
    await page.goto(`${here}?crit=0&ev=${longEv}#criterion-reader`);
    await safe.getByRole('button', { name: 'Render safe view' }).click();
    await expect(safe).toContainText('Page 1 of 3');
    await safe.getByRole('link', { name: 'Next' }).click();
    await expect(page).toHaveURL(new RegExp(`ev=${longEv}.*dpage=1`));
    await expect(safe).toContainText('Page 2 of 3');

    // A converter format is refused, never converted.
    await page.goto(`${here}?crit=0&ev=${deckEv}#criterion-reader`);
    await safe.getByRole('button', { name: 'Render safe view' }).click();
    await expect(safe).toContainText('PPTX is not rendered here yet.');

    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${here}?crit=0&ev=${csvEv}#criterion-reader`);
      await expect(safe.getByRole('cell', { name: 'North' })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(axe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual(
      [],
    );
    // Rendering recorded nothing on the task.
    expect((await call(`/v1/tasks/${task}`, { h })).task.state).toBe('in_review');
  } finally {
    await su.end();
  }
});
