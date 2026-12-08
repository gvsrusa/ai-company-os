import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 17a browser journey (BATCH4 §17a, ADR-0230): from the objective's Team board, open Mail,
 * write from one assignment to another, read the message in the recipient mailbox with its
 * sender, addressed assignment and times, and acknowledge it. Records are created through the
 * real API with a real Keycloak token; only the ready plan draft is arranged with the superuser
 * on the dev database (it is then applied through the API), as in cowork-team-board.spec.ts.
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

test('Team mail: write from one assignment, read and acknowledge in the recipient mailbox', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Mail ${run}`, slug: `mail-${run}` },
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
  // Alice reviews both assignments, so she writes for the schema and reads the API's mail.
  for (const key of ['schema', 'api']) {
    const v = (await call(`/v1/tasks/${tasks[key]}`, { h })).task.version as number;
    await call(`/v1/tasks/${tasks[key]}`, {
      method: 'PATCH',
      body: { reviewerUserId: me },
      h: { ...h, 'If-Match': `"${v}"` },
    });
  }
  // Mail is delivered only to an assignment an employee holds (an unheld one records the
  // message as undelivered), so Ada holds both, as tests/support/team-mail.ts arranges.
  const holder = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await holder.connect();
  try {
    await holder.query(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = ANY($1::uuid[])`, [
      [tasks.schema, tasks.api],
      ada,
    ]);
  } finally {
    await holder.end();
  }

  await signIn(page);
  await page.goto(`/t/${tenant}/o/${objective}/team?draft=${draft}`);
  await page.getByRole('link', { name: 'Mail', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your mailboxes' })).toBeVisible();

  const compose = page.getByRole('region', { name: 'Write to an assignment' });
  await compose.getByLabel('From').selectOption('schema');
  await compose.getByLabel('To').selectOption('api');
  await compose.getByLabel('Message').fill('The orders schema is ready; build on it.');
  await compose.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('Delivered to Build the API.')).toBeVisible();

  await page.getByRole('link', { name: 'Build the API' }).first().click();
  await expect(page.getByRole('heading', { name: 'Mail to Build the API' })).toBeVisible();
  const message = page.locator('li.inbox-row').first();
  await expect(message.getByText('The orders schema is ready; build on it.')).toBeVisible();
  await expect(message.getByText('From Design the schema')).toBeVisible();
  await expect(message.getByText('Delivered', { exact: true })).toBeVisible();

  await message.getByRole('button', { name: 'Acknowledge receipt' }).click();
  await expect(
    page.locator('li.inbox-row').first().getByText('Acknowledged', { exact: true }),
  ).toBeVisible();

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(axe.violations).toEqual([]);
});
