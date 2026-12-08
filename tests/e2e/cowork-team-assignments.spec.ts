import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 17b browser journey (BATCH5 §17b, ADR-0230 addendum): from the objective's Team board,
 * open Delegation, propose bounded work from the leader to another assignment inside the leader's
 * mandate, approve it, admit it as a separate decision, and see the remaining parent bound drop by
 * the reserved cap. Records are created through the real API with a real Keycloak token; only the
 * ready plan draft and the child's employee are arranged with the superuser on the dev database,
 * as in cowork-team-mail.spec.ts.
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

test('Team delegation: propose, approve and admit bounded child work under the mandate', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Delegate ${run}`, slug: `delegate-${run}` },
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
  const rex = (
    await call(`/v1/companies/${company}/agents`, {
      method: 'POST',
      body: {
        slug: 'rex',
        name: 'Rex',
        roleTitle: 'Reviewer',
        instructions: 'Review the task.',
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
  // Alice reviews the leader; Ada holds the child; Alice sponsors the leader's mandate.
  const v = (await call(`/v1/tasks/${tasks.schema}`, { h })).task.version as number;
  await call(`/v1/tasks/${tasks.schema}`, {
    method: 'PATCH',
    body: { reviewerUserId: me },
    h: { ...h, 'If-Match': `"${v}"` },
  });
  const su2 = new pg.Client({ connectionString: pgUrl('postgres', dbName) });
  await su2.connect();
  try {
    await su2.query(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [tasks.api, ada]);
  } finally {
    await su2.end();
  }
  await call(`/v1/tasks/${tasks.schema}/mandates`, {
    method: 'POST',
    body: {
      agentId: ada,
      reviewerAgentId: rex,
      permittedOperations: ['implement'],
      budgetMicros: 1_000_000,
      reviewShareMicros: 100_000,
      // Long enough that a whole-hour child fits inside it (a child may not outlive it).
      expiresAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    },
    h: { ...h, 'Idempotency-Key': randomUUID() },
  });

  await signIn(page);
  await page.goto(`/t/${tenant}/o/${objective}/team?draft=${draft}`);
  await page.getByRole('link', { name: 'Delegation', exact: true }).click();
  const leader = page.getByRole('region', { name: 'Design the schema' });
  // The Remaining figure; the envelope and the cap help also mention $0.90.
  await expect(leader.getByText('$0.90', { exact: true })).toBeVisible();

  // Keyboard: open the proposal form and reach its first field without a pointer.
  await leader.getByText('Delegate bounded work').focus();
  await page.keyboard.press('Enter');
  // ActionForm's id prefixes its field ids; the form sits in the leader's disclosure.
  const propose = leader.getByRole('group').filter({ hasText: 'Delegate bounded work' });
  await expect(propose.getByLabel('To assignment')).toBeVisible();
  await propose.getByLabel('To assignment').selectOption('api');
  await propose.getByLabel('Scope').fill('Build the orders API on the schema.');
  await propose.getByLabel('Permitted paths (optional)').fill('src/api');
  await propose.getByLabel('Cap (USD)').fill('0.30');
  await propose.getByRole('button', { name: 'Propose' }).click();
  await expect(page.getByText('It waits for review.')).toBeVisible();

  const delegation = leader.locator('li.inbox-row').first();
  await expect(delegation.getByText('Awaiting review')).toBeVisible();
  await delegation.getByLabel('Decision').selectOption('approve');
  await delegation.getByRole('button', { name: 'Record decision' }).click();
  await expect(delegation.getByText('Approved · awaiting admission')).toBeVisible();
  await delegation.getByRole('button', { name: 'Admit and reserve $0.30' }).click();
  await expect(delegation.getByText('Admitted · awaiting its run')).toBeVisible();
  // The remaining parent bound is the envelope less the reserved cap.
  await expect(leader.getByText('$0.60', { exact: true })).toBeVisible();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(leader).toBeVisible();
  }
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(axe.violations).toEqual([]);
});
