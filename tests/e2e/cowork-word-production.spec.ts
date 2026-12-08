import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor, type TestUser } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 23c browser journey (BATCH6 §23c, ADR-0238 addendum): from a criterion's Markdown
 * evidence the reviewer previews a Word form (input digest, sections with source paragraphs,
 * typed fields, stated losses, the validator's checks), produces it, sees it validated with its
 * digest and field inventory, downloads the actual .docx and finds it offered as task evidence
 * without the task being accepted. Layout holds at 375/768/1440 px and axe finds no
 * serious issue. Records are created through the real API with real Keycloak tokens; what only a
 * worker records (the run's artifact and the evidence naming it) is arranged with the superuser on
 * the dev database, as in the 22a/22b journeys.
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

test('Word production: produce and validate a fillable form beside the criterion', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Words ${run}`, slug: `words-${run}` },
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
  const criteria = ['Supplier form is fillable', 'Report reads clearly'];
  const task = (
    await call(`/v1/projects/${project}/tasks`, {
      method: 'POST',
      body: {
        title: 'Supplier onboarding form',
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
    const source = Buffer.from(
      '# Background\r\n\r\nNorthwind supplies desks.\r\n\r\nChairs come from Porto.\r\n\r\n' +
        '## Risks #\r\n\r\nOne chair supplier only.\r\n',
    );
    const sourceEv = await ev(
      await store(source, 'text/plain; charset=utf-8', 'file_content'),
      digest(source),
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
    const word = reader.getByRole('region', { name: 'Word document or form from this evidence' });
    await page.goto(`${here}?crit=0&ev=${sourceEv}#criterion-reader`);
    await expect(word).toContainText(
      'No Word document or form has been produced for this criterion.',
    );

    // Describe the form; the sections start from the evidence's Markdown headings.
    const form = word.getByRole('form', { name: 'Produce Word document' });
    await form.getByLabel('Word form').check();
    await form.getByLabel('Title').fill('Supplier onboarding form');
    await expect(form.getByLabel(/^Sections, one per line/)).toHaveValue(
      'background | Background | 1 | Background\nrisks | Risks | 1 | Risks',
    );
    await form
      .getByLabel(/^Fields, one per line/)
      .fill(
        'legal_name | Legal name | text | background | required\n' +
          'tier | Tier | dropdown | risks | | Gold, Silver\n' +
          'terms_ok | Terms accepted | checkbox | risks | required',
      );

    // Preview: input digest, sections, fields, losses and checks before anything runs.
    await form.getByRole('button', { name: 'Preview form' }).click();
    const before = form.getByRole('region', { name: 'Before producing' });
    await expect(before).toContainText(digest(source));
    await expect(before).toContainText('Produced by Ada on the platform with no network access');
    await expect(before).toContainText(
      'Background (level 1, background): 2 paragraphs, 2 from the source',
    );
    await expect(before).toContainText('Legal name (legal_name, text, required) in background');
    await expect(before).toContainText('Word does not enforce required fields');

    // Produce: validated, with a digest-checked .docx download and every field delivered.
    await form.getByRole('button', { name: 'Produce form' }).click();
    await expect(word).toContainText('Validated');
    await expect(word).toContainText(/2 sections, \d+ paragraphs, 0 tables, 3 fields\./);
    await expect(word).not.toContainText('Missing fields');
    await expect(word).toContainText(
      'Not yet opened, filled and reopened in an independent reader.',
    );
    await word.getByText(/Validation report: 9 of 9 checks passed/).click();
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      word.getByRole('link', { name: /Download form/ }).click(),
    ]);
    expect(file.suggestedFilename()).toBe('form.docx');
    const bytes = readFileSync((await file.path())!);
    expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK');
    await expect(word).toContainText(digest(bytes));

    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${here}?crit=0&ev=${sourceEv}#criterion-reader`);
      await expect(word).toContainText('Validated');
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
    // Producing offered evidence and accepted nothing.
    const evidence = (await call(`/v1/tasks/${task}/evidence`, { h })).evidence as {
      evidenceType: string;
    }[];
    expect(evidence.some((e) => e.evidenceType === 'artifact_production')).toBe(true);
    expect((await call(`/v1/tasks/${task}`, { h })).task.state).toBe('in_review');
  } finally {
    await su.end();
  }
});
