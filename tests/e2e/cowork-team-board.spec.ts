import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 16 browser journey (BATCH2 §16): the objective's Team tab follows a blocker to its
 * source task, opens that task's pinned independent review and its evidence, and Back returns to
 * the same selection; then a stale launch preview is refused by the existing launch handler.
 * Records are created through the real API with a real Keycloak token. What only the planner,
 * a worker or GitHub produce is arranged with the superuser on the dev database, as in
 * run-review.api.test.ts: the ready plan draft (applied through the API), the run's success,
 * its pull request and the reviewer's findings.
 */
const run = Date.now().toString(36);
const sha = (c: string) => c.repeat(40);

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

test('Team board: blocker → source task → pinned review → Back, and a stale launch', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Team ${run}`, slug: `team-${run}` },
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
      body: { slug: 'shop-api', name: 'Shop API', productId: product, owningProjectId: project },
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
  const employee = async (slug: string, name: string) =>
    (
      await call(`/v1/companies/${company}/agents`, {
        method: 'POST',
        body: {
          slug,
          name,
          roleTitle: 'Engineer',
          instructions: 'Do the task.',
          allowedTools: ['task_details'],
          modelRoute: 'ollama:qwen3:4b',
        },
        h,
      })
    ).id as string;
  const ada = await employee('ada', 'Ada');
  const rex = await employee('rex', 'Rex');
  const objective = (
    await call(`/v1/companies/${company}/objectives`, {
      method: 'POST',
      body: { title: 'Grow exports' },
      h,
    })
  ).id as string;
  const pv = (await call(`/v1/projects/${project}`, { h })).version as number;
  await call(`/v1/projects/${project}`, {
    method: 'PATCH',
    body: { objectiveId: objective },
    h: { ...h, 'If-Match': `"${pv}"` },
  });
  const me = (await call('/v1/me')).id as string;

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
    // A ready plan as generation records it; applied below through the API.
    const draft = (
      await su.query<{ id: string }>(
        `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
           objective_description, project_id, project_name, agent_id, agent_version, planner_name,
           planner_instructions, model_routes, limits, status, planning_run_id, dispatch_deadline,
           created_by, updated_by)
         VALUES ($1,$2,$3,1,'Grow exports','',$4,'Commerce',$5,1,'Ada','Plan.',ARRAY['ollama:qwen3:4b'],
           '{"maxTotalTokens":1000,"maxCostMicros":1000,"maxDurationSeconds":60}','generating',
           $6, now() + interval '1 hour', $7, $7) RETURNING id`,
        [tenant, company, objective, project, ada, randomUUID(), me],
      )
    ).rows[0]!.id;
    for (const [i, t] of [
      { key: 'schema', title: 'Design the schema', dependsOn: [] },
      { key: 'api', title: 'Build the API', dependsOn: ['schema'] },
      { key: 'docs', title: 'Write the guide', dependsOn: [] },
    ].entries())
      await su.query(
        `INSERT INTO plan_draft_tasks (tenant_id, company_id, draft_id, key, position, title, depends_on)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [tenant, company, draft, t.key, i, t.title, t.dependsOn],
      );
    await su.query(
      `UPDATE plan_drafts SET status = 'ready', generated_at = now(), updated_at = now() WHERE id = $1`,
      [draft],
    );
    const dv = (await call(`/v1/plan-drafts/${draft}`, { h })).version as number;
    await call(`/v1/plan-drafts/${draft}/apply`, {
      method: 'POST',
      body: {},
      h: { ...h, 'If-Match': `"${dv}"`, 'Idempotency-Key': randomUUID() },
    });
    const tasks = Object.fromEntries(
      (
        (await call(`/v1/plan-drafts/${draft}/launch`, { h })).tasks as {
          key: string;
          taskId: string;
        }[]
      ).map((t) => [t.key, t.taskId]),
    );
    const schema = tasks.schema!;
    const version = async (id: string) =>
      (await call(`/v1/tasks/${id}`, { h })).task.version as number;
    await call(`/v1/tasks/${schema}`, {
      method: 'PATCH',
      body: { repositoryId: repo },
      h: { ...h, 'If-Match': `"${await version(schema)}"` },
    });
    await call(`/v1/tasks/${schema}/transitions`, {
      method: 'POST',
      body: { to: 'ready', reason: 'go' },
      h: { ...h, 'If-Match': `"${await version(schema)}"` },
    });
    const runId = (
      await call(`/v1/tasks/${schema}/runs`, { method: 'POST', body: { agentId: ada }, h })
    ).id as string;
    await call(`/v1/agent-runs/${runId}/cancel`, { method: 'POST', body: {}, h }).catch(() => null);
    await expect
      .poll(async () => (await call(`/v1/agent-runs/${runId}`, { h })).state, { timeout: 90_000 })
      .toMatch(/succeeded|failed|cancelled/);
    // The implementing run's published change, arranged as the worker and GitHub record it.
    await arrangeSucceeded(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      runId,
    );
    // A run cancelled while still queued never moved its task to running; walk the legal path.
    await su.query(`UPDATE tasks SET state = 'running' WHERE id = $1 AND state = 'ready'`, [
      schema,
    ]);
    await su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [schema]);
    await su.query(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,7,'https://github.com/acme/shop/pull/7','work',$6,'main',$7,'open',now())`,
      [tenant, company, repo, schema, runId, sha('1'), sha('0')],
    );
    const review = (
      await call(`/v1/agent-runs/${runId}/reviews`, {
        method: 'POST',
        body: { agentId: rex },
        h: { ...h, 'Idempotency-Key': randomUUID() },
      })
    ).id as string;
    await call(`/v1/agent-runs/${review}/cancel`, { method: 'POST', body: {}, h }).catch(
      () => null,
    );
    await expect
      .poll(async () => (await call(`/v1/agent-runs/${review}`, { h })).state, { timeout: 90_000 })
      .toMatch(/succeeded|failed|cancelled/);
    await arrangeSucceeded(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified' WHERE id = $1`,
      review,
    );
    await su.query(`DELETE FROM run_review_findings WHERE run_id = $1`, [review]);
    await su.query(
      `INSERT INTO run_review_findings (tenant_id, company_id, run_id, ordinal, severity, message)
       VALUES ($1,$2,$3,0,'high','Missing index')`,
      [tenant, company, review],
    );

    await signIn(page);
    await page.setViewportSize({ width: 375, height: 900 });
    const base = `/t/${tenant}/o/${objective}`;
    await page.goto(base);
    await page
      .getByRole('navigation', { name: 'Objective' })
      .getByRole('link', { name: 'Team' })
      .click();
    await expect(page).toHaveURL(new RegExp(`${base}/team`));
    // 375 px: ordered groups, the blocked assignment names its blocker as a link.
    // The board's group (the list pane, "Assignments in this plan", repeats the group names).
    await expect(page.getByText('Waiting on other work').first()).toBeVisible();
    const row = page.locator(`#assignment-${tasks.api}`);
    const blocker = row.getByRole('link', { name: 'Design the schema' });
    await blocker.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`task=${schema}`));
    const detail = page.getByRole('group', { name: 'Assignment: Design the schema' });
    await expect(detail).toContainText('Independent findings received; not an acceptance');
    await expect(detail).toContainText('1 high');
    // A successful evidence read that found none says so.
    await expect(detail).toContainText('None recorded');
    await expect(detail).toContainText('Not accepted');
    await detail.getByRole('link', { name: 'Rex’s review' }).click();
    await expect(page).toHaveURL(new RegExp(`/run/${review}`));
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`task=${schema}`));
    await expect(detail).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375,
    );

    // The head moves: the board says the findings no longer describe the change.
    await su.query(`UPDATE pull_requests SET head_sha = $2 WHERE run_id = $1`, [runId, sha('2')]);
    await page.reload();
    await expect(detail).toContainText('these findings no longer describe the change');

    // Wide: the list pane beside the open assignment.
    await page.setViewportSize({ width: 1440, height: 900 });
    const pane = page.getByRole('navigation', { name: 'Assignments in this plan' });
    await expect(pane.getByRole('link', { name: /Design the schema/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(axe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual(
      [],
    );

    // Stale launch: the Overview's launch sheet is bound to the version it showed.
    const docs = tasks.docs!;
    await page.goto(`${base}?draft=${draft}`);
    await page.getByRole('button', { name: 'Authorize execution' }).click();
    await call(`/v1/tasks/${docs}`, {
      method: 'PATCH',
      body: { title: 'Write the export guide' },
      h: { ...h, 'If-Match': `"${await version(docs)}"` },
    });
    await page.getByRole('button', { name: 'Authorize and start' }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: /changed|version|reload/i }),
    ).toBeVisible();
    await page.goto(`${base}/team?draft=${draft}`);
    await expect(page.locator(`#assignment-${docs}`)).not.toContainText('Underway');
  } finally {
    await su.end();
  }
});
