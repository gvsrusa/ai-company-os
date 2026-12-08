import { createHash, randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor, type TestUser } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 22c browser journey (BATCH4 §22c, ADR-0233): from a criterion's evidence reader a
 * reviewer opens two same-name files from distinct revisions, edits one, switches to the other and
 * back without losing either draft, saves a successor, compares it with its base, meets a
 * concurrent save as a recoverable conflict that keeps the edit, and sees HTML only as inert
 * editor text. Layout holds at 375/768/1440 px and axe finds no serious issue.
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

test('Artifact edits: save a successor revision beside the criterion', async ({ page }) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Edit ${run}`, slug: `edit-${run}` },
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
    const first = await writeAt(seq0, '# Plan\nstep 1\n', 'docs/plan.md');
    const firstEv = await ev(first.id, first.sha);
    const second = await writeAt(seq0 + 1, '# Plan\nstep 1\nstep 2\n', 'docs/plan.md');
    const secondEv = await ev(second.id, second.sha);
    const html = Buffer.from('<h1>Weekly</h1><script>document.title="pwned"</script>');
    const htmlEv = await ev(
      await store(html, 'text/html; charset=utf-8', 'prototype'),
      digest(html),
    );
    await arrangeSucceeded(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      runId,
    );
    await su.query(`UPDATE tasks SET state = 'running' WHERE id = $1 AND state = 'ready'`, [task]);
    await su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [task]);

    await signIn(page, 'dave@alpha.test');
    const here = `/t/${tenant}/task/${task}`;
    const reader = page.getByRole('region', { name: 'Proposed citation for criterion 1' });
    const editor = reader.getByRole('region', { name: 'Edit as successor' });
    const text = editor.getByLabel('Text', { exact: true });
    const files = editor.getByRole('group', { name: 'Open files' });

    // Open the first write: the reviewing revision is the reviewed source.
    await page.goto(`${here}?crit=0&ev=${firstEv}#criterion-reader`);
    await expect(text).toHaveValue('# Plan\nstep 1\n');
    await expect(editor).toContainText('Revision 0 (reviewed source)');
    await text.fill('# Plan\nstep 1 (done)\n');
    await expect(editor).toContainText('Unsaved changes');

    // Switch to the same-name file of the later write and back: both drafts and bases are kept.
    // Unopened files carry their evidence label; an opened one shows its path and write.
    for (let tries = 0; tries < 2; tries++) {
      await files
        .getByRole('button', { name: /^Run artifact/ })
        .first()
        .click();
      await expect(text).toBeVisible();
      if ((await text.inputValue().catch(() => '')) === '# Plan\nstep 1\nstep 2\n') break;
    }
    await expect(text).toHaveValue('# Plan\nstep 1\nstep 2\n');
    await text.fill('# Plan\nonly step 2\n');
    await files.getByRole('button', { name: new RegExp(`write ${seq0}\\) · unsaved`) }).click();
    await expect(text).toHaveValue('# Plan\nstep 1 (done)\n');

    // Save one successor, keyboard only.
    await editor.getByRole('button', { name: 'Save successor' }).focus();
    await page.keyboard.press('Enter');
    await expect(editor).toContainText('Saved as revision 1');
    await expect(editor).toContainText('Revision 1');
    await editor.getByRole('button', { name: 'Compare' }).click();
    await expect(
      editor.getByRole('region', { name: /Changes from revision 0 to 1/ }),
    ).toContainText('step 1 (done)');
    // The other file still holds its draft and its own base.
    await files.getByRole('button', { name: /unsaved/ }).click();
    await expect(text).toHaveValue('# Plan\nonly step 2\n');
    await expect(editor).toContainText('Revision 0 (reviewed source)');

    // A concurrent save from another tab: the conflict keeps this edit and asks for a decision.
    const q = new URLSearchParams({
      position: '0',
      criterion: criteria[0]!,
      taskVersion: String(await version()),
      evidenceId: secondEv,
    });
    await call(`/v1/tasks/${task}/artifact-edits/revisions?${q}`, {
      method: 'POST',
      body: { destinationTaskId: task, sourceSha256: second.sha, content: '# Plan\nother tab\n' },
      h: { ...h, 'If-Match': '"0"', 'Idempotency-Key': randomUUID() },
      as: 'alice@alpha.test',
    });
    await editor.getByRole('button', { name: 'Save successor' }).click();
    await expect(editor.getByRole('alert')).toContainText('Someone saved a newer revision.');
    await expect(text).toHaveValue('# Plan\nonly step 2\n');
    await expect(editor.getByRole('alert')).toContainText('other tab');
    await editor.getByRole('button', { name: 'Put my edit on top of revision 1' }).click();
    await editor.getByRole('button', { name: 'Save successor' }).click();
    await expect(editor).toContainText('Saved as revision 2');

    // HTML is edited as text: the script is a string in a textarea, never run.
    await page.goto(`${here}?crit=0&ev=${htmlEv}#criterion-reader`);
    await expect(text).toHaveValue(html.toString());
    expect(await page.title()).not.toBe('pwned');

    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${here}?crit=0&ev=${firstEv}#criterion-reader`);
      await expect(text).toBeVisible();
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
    // Saving recorded no acceptance, citation or new evidence on the task.
    expect((await call(`/v1/tasks/${task}`, { h })).task.state).toBe('in_review');
    const original = await su.query<{ sha: string }>(
      `SELECT 'sha256:'||encode(sha256(bytes),'hex') AS sha FROM artifacts WHERE id=$1`,
      [first.id],
    );
    expect(original.rows[0]!.sha).toBe(first.sha);
  } finally {
    await su.end();
  }
});
