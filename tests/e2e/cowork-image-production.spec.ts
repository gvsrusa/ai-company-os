import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor, type TestUser } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 23b browser journey (BATCH6 §23b, ADR-0238 addendum): from a criterion's screenshot
 * evidence the reviewer sees which image operations are qualified (generate, edit and recognize
 * are honestly unavailable), previews a resize (source digest, output size, losses, the
 * validator's checks, charge 0), produces it, sees it validated by the independent decoder,
 * downloads the actual PNG and finds it offered as task evidence without the task being accepted.
 * Layout holds at 375/768/1440 px and axe finds no serious issue. Records are created through the
 * real API with real Keycloak tokens; the run's artifact and the evidence naming it are arranged
 * with the superuser on the dev database, as in the 23a journey.
 */
const run = Date.now().toString(36);
const digest = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const gradient = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    '../fixtures/artifact-production/image/known-gradient.png',
  ),
);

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

test('Image production: resize a screenshot beside the criterion and validate it', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Images ${run}`, slug: `images-${run}` },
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
      body: { slug: 'site', name: 'Site' },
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
        roleTitle: 'Designer',
        instructions: 'Do the task.',
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    })
  ).id as string;
  const criteria = ['Screenshot shows the dashboard', 'Thumbnail is legible'];
  const task = (
    await call(`/v1/projects/${project}/tasks`, {
      method: 'POST',
      body: { title: 'Dashboard thumbnail', description: 'Weekly', acceptanceCriteria: criteria },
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
  /** Arrange a run as the worker would have finished it (see the 23a journey). */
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
    const shot = (
      await su.query<{ id: string }>(
        `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
         VALUES ($1,$2,'screenshot','image/png',$3,$4,$5,$6) RETURNING id`,
        [tenant, company, digest(gradient), gradient.length, gradient, runId],
      )
    ).rows[0]!.id;
    const shotEv = (
      await su.query<{ id: string }>(
        `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
         VALUES ($1,$2,'run',$3,'run_artifact','sandbox:report',$4,$5,'{}',$6) RETURNING id`,
        [tenant, company, runId, `artifact:${shot}`, digest(gradient), me],
      )
    ).rows[0]!.id;
    await arrangeSucceeded(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      runId,
    );
    await su.query(`UPDATE tasks SET state = 'running' WHERE id = $1 AND state = 'ready'`, [task]);
    await su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [task]);

    await signIn(page, 'dave@alpha.test');
    const here = `/t/${tenant}/task/${task}`;
    const reader = page.getByRole('region', { name: 'Proposed citation for criterion 1' });
    const images = reader.getByRole('region', { name: 'Images from this evidence' });
    await page.goto(`${here}?crit=0&ev=${shotEv}#criterion-reader`);
    await expect(images).toContainText('No image has been produced for this criterion.');
    // Model operations are honestly unavailable; only local processing is offered.
    const ops = images.getByRole('list', { name: 'Operations' });
    await expect(ops).toContainText('Crop, resize or convert: available on the platform');
    await expect(ops).toContainText('Generate: unavailable.');
    await expect(ops).toContainText('Read text from an image: unavailable.');

    const form = images.getByRole('form', { name: 'Process images' });
    await form.getByRole('checkbox').first().check();
    const resize = form.getByRole('group', { name: 'Resize (optional)' });
    await resize.getByLabel('Width').fill('32');
    await resize.getByLabel('Height').fill('32');
    await form.getByRole('button', { name: 'Preview images' }).click();
    const before = form.getByRole('region', { name: 'Before producing' });
    await expect(before).toContainText(digest(gradient));
    await expect(before).toContainText('PNG 64×48 becomes PNG 32×24');
    await expect(before).toContainText('Maximum charge: 0.');

    await form.getByRole('button', { name: 'Produce images' }).click();
    await expect(images).toContainText('Image 1: Validated');
    await expect(images).toContainText('Not yet opened in an independent image viewer.');
    await images.getByText(/Validation: 7 of 7 checks passed/).click();
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      images.getByRole('link', { name: 'Download' }).click(),
    ]);
    const bytes = readFileSync((await file.path())!);
    expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
    await expect(images).toContainText(digest(bytes));

    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${here}?crit=0&ev=${shotEv}#criterion-reader`);
      await expect(images).toContainText('Image 1: Validated');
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
    const evidence = (await call(`/v1/tasks/${task}/evidence`, { h })).evidence as {
      evidenceType: string;
    }[];
    expect(evidence.some((e) => e.evidenceType === 'artifact_production')).toBe(true);
    expect((await call(`/v1/tasks/${task}`, { h })).task.state).toBe('in_review');
  } finally {
    await su.end();
  }
});
