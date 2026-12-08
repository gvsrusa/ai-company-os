import { createHash, randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor, type TestUser } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 22e browser journey (BATCH6 §22e): from a criterion's evidence reader a reviewer pins a
 * Markdown write holding math and Mermaid blocks, draws each through the qualified viewers (an
 * unqualified diagram stays source with its reason), zooms and fits; then pins an
 * HTML artifact with a private form value and a script, selects two blocks with the keyboard,
 * reviews exactly the text and the destination, cancels (focus returns, selection kept), reviews
 * again and attaches it once to one conversation. The stored message is exactly the reviewed text;
 * no run starts. Layout holds at 375/768/1440 px and axe finds no serious issue.
 *
 *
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

test('Workbench viewers: math, Mermaid and a reviewed HTML excerpt to a chat', async ({ page }) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Viewers ${run}`, slug: `viewers-${run}` },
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
    const md = await writeAt(
      seq0,
      '# Notes\n\n$$\\frac{a}{b}$$\n\n```mermaid\ngraph TD\n  A[Collect] --> B[Publish]\n```\n\n```mermaid\npie title Share\n  "a" : 1\n```\n',
      'docs/notes.md',
    );
    const mdEv = await ev(md.id, md.sha);
    const html = Buffer.from(
      '<html><body><h1>Totals</h1><p>North 1,200</p><form><input name="card" value="4111-1111"></form>' +
        '<script>document.cookie</script><p>South 900</p></body></html>',
    );
    const htmlId = await store(html, 'text/html; charset=utf-8', 'file_content');
    const htmlEv = await ev(htmlId, digest(html));
    await arrangeSucceeded(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      runId,
    );
    await su.query(`UPDATE tasks SET state = 'running' WHERE id = $1 AND state = 'ready'`, [task]);
    await su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [task]);
    const chat = (
      await call(`/v1/projects/${project}/cowork-sessions`, {
        method: 'POST',
        body: { title: 'Review notes', clientSessionId: randomUUID() },
        h,
        as: 'dave@alpha.test',
      })
    ).session.id as string;
    const runsBefore = (
      await su.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM agent_runs WHERE tenant_id=$1`,
        [tenant],
      )
    ).rows[0]!.n;

    await signIn(page, 'dave@alpha.test');
    const here = `/t/${tenant}/task/${task}`;
    const reader = page.getByRole('region', { name: 'Proposed citation for criterion 1' });
    const bench = reader.getByRole('region', { name: 'Workbench' });

    // Math and Mermaid, drawn on the server from this exact revision.
    await page.goto(`${here}?crit=0&ev=${mdEv}#criterion-reader`);
    await bench.getByRole('button', { name: /^Pin “/ }).click();
    const viewer = bench.getByRole('region', { name: 'Viewer' });
    await expect(viewer.getByLabel('View as')).toHaveValue('math-v1');
    await viewer.getByRole('button', { name: 'Draw' }).click();
    await expect(viewer).toContainText('Formula:');
    await viewer.getByLabel('View as').selectOption('mermaid-v1');
    await viewer.getByRole('button', { name: 'Draw' }).click();
    await expect(viewer.getByRole('img', { name: /Flowchart/ })).toBeVisible();
    await expect(viewer).toContainText('This diagram type is not qualified for drawing yet.');
    await expect(viewer).toContainText('pie title Share');
    await viewer.getByRole('button', { name: 'Zoom in' }).first().click();
    await expect(viewer).toContainText('125%');
    await viewer.getByRole('button', { name: 'Fit' }).first().click();
    // The tab's text and revision are untouched by the viewer.
    await expect(bench.getByLabel(/^Text/)).toHaveValue(/# Notes/);

    // The HTML excerpt: visible text only, keyboard selection, review, cancel, attach once.
    await page.goto(`${here}?crit=0&ev=${htmlEv}#criterion-reader`);
    await bench.getByRole('button', { name: /^Pin “/ }).click();
    // Pinning is a server round trip: wait for the new tab before choosing it, or the click lands
    // on the notes tab (then last) and its layout write reverts the pin's choice.
    await expect(bench.getByRole('tab')).toHaveCount(2);
    await bench.getByRole('tab').last().click();
    await expect(bench.getByRole('tab').last()).toHaveAttribute('aria-selected', 'true');
    await viewer.getByRole('button', { name: 'Read visible text' }).click();
    const list = viewer.getByRole('listbox', { name: 'HTML text blocks' });
    await expect(list.getByRole('option')).toHaveCount(3);
    await expect(list).not.toContainText('4111');
    await expect(list).not.toContainText('cookie');
    await list.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Shift+ArrowDown');
    await expect(viewer).toContainText('Selected blocks 2 to 3.');
    await viewer.getByLabel('Attach to conversation').selectOption(chat);
    await viewer.getByRole('button', { name: 'Review excerpt' }).click();
    const review = viewer.getByRole('region', { name: 'Excerpt to attach' });
    await expect(review).toContainText('North 1,200\n\nSouth 900');
    await expect(review).toContainText('Only the owner of this conversation');
    await review.getByRole('button', { name: 'Cancel' }).click();
    await expect(list).toBeFocused();
    await expect(viewer).toContainText('Selected blocks 2 to 3.');
    await viewer.getByRole('button', { name: 'Review excerpt' }).click();
    await review.getByRole('button', { name: 'Attach to conversation' }).click();
    await expect(viewer).toContainText('Attached to “Review notes” as your message.');
    const stored = await su.query<{ body: string }>(
      `SELECT body FROM cowork_session_messages WHERE session_id = $1`,
      [chat],
    );
    expect(stored.rows).toEqual([{ body: 'North 1,200\n\nSouth 900' }]);
    expect(
      (
        await su.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM agent_runs WHERE tenant_id=$1`,
          [tenant],
        )
      ).rows[0]!.n,
    ).toBe(runsBefore);

    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${here}?crit=0&ev=${mdEv}#criterion-reader`);
      await expect(bench).toBeVisible();
      await page.screenshot({
        path: `test-results/cowork-workbench-viewers-${width}.png`,
        fullPage: true,
      });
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
    expect((await call(`/v1/tasks/${task}`, { h })).task.state).toBe('in_review');
  } finally {
    await su.end();
  }
});
