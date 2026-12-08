import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 17c browser journey (BATCH6 §17c, ADR-0230 addendum): from the objective's Team board,
 * open Seats, set up a team with Ada in both the leader and a member seat, pause and resume one
 * seat without touching its sibling, and read the retained history named before a reset.
 * Records are created through the real API with a real Keycloak token; only the ready plan draft
 * and the assignments' employee are arranged with the superuser on the dev database, as in
 * cowork-team-assignments.spec.ts.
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

test('Team seats: set up one employee in two seats, pause and resume one, name what a reset keeps', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Seats ${run}`, slug: `seats-${run}` },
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
  const ada = (
    await call(`/v1/companies/${company}/agents`, {
      method: 'POST',
      body: {
        slug: 'ada',
        name: 'Ada',
        roleTitle: 'Engineer',
        instructions: 'Do the task.',
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    })
  ).id as string;
  const objective = (
    await call(`/v1/companies/${company}/objectives`, {
      method: 'POST',
      body: { title: 'Ship the API' },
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
  let draft: string;
  try {
    draft = (
      await su.query<{ id: string }>(
        `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
           objective_description, project_id, project_name, agent_id, agent_version, planner_name,
           planner_instructions, model_routes, limits, status, planning_run_id, dispatch_deadline,
           created_by, updated_by)
         VALUES ($1,$2,$3,1,'Ship the API','',$4,'Commerce',$5,1,'Ada','Plan.',ARRAY['ollama:qwen3:4b'],
           '{"maxTotalTokens":1000,"maxCostMicros":1000,"maxDurationSeconds":60}','generating',
           $6, now() + interval '1 hour', $7, $7) RETURNING id`,
        [tenant, company, objective, project, ada, randomUUID(), me],
      )
    ).rows[0]!.id;
    for (const [i, t] of [
      { key: 'schema', title: 'Design the schema' },
      { key: 'api', title: 'Build the API' },
    ].entries())
      await su.query(
        `INSERT INTO plan_draft_tasks (tenant_id, company_id, draft_id, key, position, title)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [tenant, company, draft, t.key, i, t.title],
      );
    await su.query(
      `UPDATE plan_drafts SET status = 'ready', generated_at = now(), updated_at = now() WHERE id = $1`,
      [draft],
    );
  } finally {
    await su.end();
  }
  const dv = (await call(`/v1/plan-drafts/${draft}`, { h })).version as number;
  await call(`/v1/plan-drafts/${draft}/apply`, {
    method: 'POST',
    body: {},
    h: { ...h, 'If-Match': `"${dv}"`, 'Idempotency-Key': randomUUID() },
  });
  const tasks: Record<string, string> = Object.fromEntries(
    (
      (await call(`/v1/plan-drafts/${draft}/launch`, { h })).tasks as {
        key: string;
        taskId: string;
      }[]
    ).map((t) => [t.key, t.taskId]),
  );
  // Alice reviews the leader; Ada holds both assignments.
  const v = (await call(`/v1/tasks/${tasks.schema}`, { h })).task.version as number;
  await call(`/v1/tasks/${tasks.schema}`, {
    method: 'PATCH',
    body: { reviewerUserId: me },
    h: { ...h, 'If-Match': `"${v}"` },
  });
  const su2 = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await su2.connect();
  try {
    await su2.query(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = ANY($1)`, [
      [tasks.api, tasks.schema],
      ada,
    ]);
  } finally {
    await su2.end();
  }

  await signIn(page);
  await page.goto(`/t/${tenant}/o/${objective}/team?draft=${draft}`);
  await page.getByRole('link', { name: 'Seats', exact: true }).click();
  const setup = page.getByRole('region', { name: 'Set up the team' });
  await setup.getByLabel('Team name').fill('API team');
  await setup.getByLabel('Leader seat').selectOption('schema');
  await setup.getByRole('button', { name: 'Set up team' }).click();
  await expect(page.getByRole('heading', { name: 'API team' })).toBeVisible();

  // One employee, two seats: each seat is its own row and selection.
  const seats = page.getByRole('list', { name: 'Seats' });
  await expect(seats.getByRole('link', { name: /Ada/ })).toHaveCount(2);
  await seats.getByRole('link', { name: /Build the API/ }).click();
  const seat = page.getByRole('article', { name: /Build the API · Ada/ });
  await expect(seat.getByText('Idle · no run yet')).toBeVisible();

  // Keyboard: pause the seat without a pointer; the leader seat is untouched.
  await seat.getByRole('button', { name: 'Pause' }).focus();
  await page.keyboard.press('Enter');
  // The state badge and the "Paused" fact (who and when) both say so.
  await expect(seat.locator('[data-slot="badge"]', { hasText: /^Paused$/ })).toBeVisible();
  await expect(seat.getByRole('term').filter({ hasText: /^Paused$/ })).toBeVisible();
  await expect(seats.getByRole('link', { name: /Design the schema/ })).not.toContainText('paused');
  await seat.getByRole('button', { name: 'Resume' }).click();
  await expect(seat.getByRole('button', { name: 'Pause' })).toBeVisible();

  // Reset names what it keeps before anything changes; cancel leaves generation 1.
  await seat.getByRole('button', { name: 'Reset' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm.getByText(/^Keeps 0 runs/)).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(seat.getByText(/Generation 1 since/)).toBeVisible();

  // Filters keep the seat as the selection key.
  await page.getByRole('link', { name: 'Board', exact: true }).click();
  await expect(page).toHaveURL(/view=board/);
  await expect(page.getByRole('article', { name: /Build the API · Ada/ })).toBeVisible();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('heading', { name: 'API team' })).toBeVisible();
  }
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(axe.violations).toEqual([]);
});
