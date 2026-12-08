import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor, type TestUser } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 23e browser journey (BATCH6 §23e, ADR-0238 addendum): from a criterion's Markdown
 * evidence the reviewer sees which conversion profiles are qualified (DOCX unavailable, with its
 * reason), previews Markdown → PDF (expected losses per element, the validator's checks), converts
 * it, sees it validated, downloads the actual PDF (`%PDF-`, digest shown) and finds it offered as
 * task evidence without the task being accepted. Layout holds at 375/768/1440 px and axe finds no
 * serious issue. Records are created through the real API with real Keycloak tokens; what only a
 * worker records (the run's artifact and the evidence naming it) is arranged with the superuser on
 * the dev database, as in the 23a journey.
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

test('Document conversion: convert Markdown evidence to a validated PDF beside the criterion', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Convert ${run}`, slug: `convert-${run}` },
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
  const criteria = ['A readable PDF of the report', 'Report reads clearly'];
  const task = (
    await call(`/v1/projects/${project}/tasks`, {
      method: 'POST',
      body: {
        title: 'Quarterly field report',
        description: 'Weekly',
        acceptanceCriteria: criteria,
      },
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
    const ev = async (id: string, sha: string) =>
      (
        await su.query<{ id: string }>(
          `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
           VALUES ($1,$2,'run',$3,'run_artifact','sandbox:report',$4,$5,'{}',$6) RETURNING id`,
          [tenant, company, runId, `artifact:${id}`, sha, me],
        )
      ).rows[0]!.id;
    const report = readFileSync(
      join(process.cwd(), 'tests/fixtures/artifact-production/conversion/report.md'),
    );
    const reportEv = await ev(
      await store(report, 'text/plain; charset=utf-8', 'file_content'),
      digest(report),
    );
    await arrangeSucceeded(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      runId,
    );
    await su.query(`UPDATE tasks SET state = 'running' WHERE id = $1 AND state = 'ready'`, [task]);
    await su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [task]);

    // Alice created the task, so the reviewer reading the evidence is Dave (invited above).
    await signIn(page, 'dave@alpha.test');
    const here = `/t/${tenant}/task/${task}`;
    const reader = page.getByRole('region', { name: 'Proposed citation for criterion 1' });
    const panel = reader.getByRole('region', { name: 'Conversions of this evidence' });
    await page.goto(`${here}?crit=0&ev=${reportEv}#criterion-reader`);
    await expect(panel).toContainText('Nothing has been converted for this criterion.');

    // Each pair is qualified separately; the DOCX target is shown as unavailable, with why.
    const form = panel.getByRole('form', { name: 'Convert document' });
    await expect(form.getByRole('radio', { name: /Markdown → PDF/ })).toBeChecked();
    await expect(form.getByRole('radio', { name: /Markdown → editable DOCX/ })).toBeDisabled();
    await expect(form).toContainText('Needs the Word writer (23c)');
    await form.getByLabel('Tables').check();
    await form.getByLabel('PDF title (optional)').fill('Quarterly field report');

    // Preview: the source digest, expected losses and checks are shown before anything runs.
    await form.getByRole('button', { name: 'Preview' }).click();
    const before = form.getByRole('region', { name: 'Before converting' });
    await expect(before).toContainText(digest(report));
    await expect(before).toContainText('image 1: an image is not fetched or embedded');
    await expect(before).toContainText('Source text appears in the same order');

    // Convert: validated, with a digest-checked PDF download.
    await form.getByRole('button', { name: 'Convert', exact: true }).click();
    await expect(panel).toContainText('Validated');
    await expect(panel).toContainText('Not yet opened in an independent reader.');
    await panel.getByText(/Validation: 9 of 9 checks passed/).click();
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      panel.getByRole('link', { name: 'Download' }).click(),
    ]);
    expect(file.suggestedFilename()).toBe('converted.pdf');
    const bytes = readFileSync((await file.path())!);
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    await expect(panel).toContainText(digest(bytes));

    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${here}?crit=0&ev=${reportEv}#criterion-reader`);
      await expect(panel).toContainText('Validated');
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
    // Converting offered evidence and accepted nothing.
    const evidence = (await call(`/v1/tasks/${task}/evidence`, { h })).evidence as {
      evidenceType: string;
    }[];
    expect(evidence.some((e) => e.evidenceType === 'artifact_production')).toBe(true);
    expect((await call(`/v1/tasks/${task}`, { h })).task.state).toBe('in_review');
  } finally {
    await su.end();
  }
});
