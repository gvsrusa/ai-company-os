import { atApp, apiOrigin as API } from './origins.js';
import { expect, test, type Page, type Route } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { OIDC, pgUrl } from '../support/env.js';

/**
 * ADR-0113: each review decision form shows "Brief used by this run" for the run selected in it,
 * looked up by that run's id. Real stack: Keycloak, the API, the worker with a real local model
 * (Ollama, qwen3:4b), the web BFF. Run L is made legacy (its brief removed, as for runs queued
 * before ADR-0107), run A is queued, a criterion changes, run B is queued; a run X of another
 * task stands in for a forged selection.
 */
const run = Date.now().toString(36);
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const shots = 'test-results/screens/run-brief-selection';

/** The local API restarts while its sources change (watch mode); a refused connection waits. */
async function reach(url: string, init: RequestInit) {
  for (let i = 0; ; i++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      if (i >= 60) throw e;
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
}

async function token() {
  const res = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username: 'alice@alpha.test',
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

test('the decision forms follow the selected run’s brief', async ({ page }) => {
  test.setTimeout(600_000);
  const ollamaUp = await fetch(`${OLLAMA}/api/version`).then(
    (r) => r.ok,
    () => false,
  );
  test.skip(!ollamaUp, `needs a local Ollama at ${OLLAMA} with qwen3:4b (not reachable here)`);
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string; version: number }>(
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> => {
    const res = await reach(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json().catch(() => null)) as T;
    expect(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`).toBe(true);
    return json;
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `brief-${run}`, name: `Brief ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'web', name: 'Web' })
  ).id;
  const agent = (
    await call('POST', `/v1/companies/${company}/agents`, {
      slug: 'rae',
      name: 'Rae',
      roleTitle: 'Analyst',
      instructions: 'Answer in one short sentence. Do not use tools.',
      allowedTools: [],
      modelRoutes: ['ollama:qwen3:4b'],
    })
  ).id;
  const task = async (title: string, criteria: string[]) => {
    const t = await call('POST', `/v1/projects/${project}/tasks`, {
      title,
      description: 'Answer briefly.',
      acceptanceCriteria: criteria,
    });
    await call(
      'POST',
      `/v1/tasks/${t.id}/transitions`,
      { to: 'ready', reason: 'Scope agreed' },
      { 'If-Match': `"${t.version}"` },
    );
    return t.id;
  };
  const current = (id: string) =>
    call<{ task: { state: string; version: number } }>('GET', `/v1/tasks/${id}`);
  const runOn = async (taskId: string) => {
    const r = await call('POST', `/v1/tasks/${taskId}/runs`, { agentId: agent });
    const until = Date.now() + 240_000;
    for (;;) {
      const s = await call<{ state: string; failureReason: string | null }>(
        'GET',
        `/v1/agent-runs/${r.id}`,
      );
      if (s.state === 'succeeded') return r.id;
      expect(['queued', 'running'], `run ${r.id}: ${s.failureReason}`).toContain(s.state);
      expect(Date.now()).toBeLessThan(until);
      await new Promise((res) => setTimeout(res, 1000));
    }
  };
  const rework = async (taskId: string, runId: string) => {
    const t = await current(taskId);
    await call(
      'POST',
      `/v1/tasks/${taskId}/transitions`,
      { to: 'ready', reason: 'Try again', reviewedRunId: runId, evidenceIds: [] },
      { 'If-Match': `"${t.task.version}"` },
    );
  };

  const taskId = await task(`Name a colour ${run}`, ['Names one colour']);
  const otherTask = await task(`Name a fruit ${run}`, ['Names one fruit']);
  const [runL, runX] = await Promise.all([runOn(taskId), runOn(otherTask)]);
  await rework(taskId, runL);
  const runA = await runOn(taskId);
  await rework(taskId, runA);
  // A criterion changes between A and B.
  const before = await current(taskId);
  await call(
    'PATCH',
    `/v1/tasks/${taskId}`,
    { acceptanceCriteria: ['Names one colour', 'Says why in one clause'] },
    { 'If-Match': `"${before.task.version}"` },
  );
  const runB = await runOn(taskId);
  expect((await current(taskId)).task.state).toBe('in_review');

  // L becomes a legacy run: queued before briefs were pinned (restored below).
  const su = new pg.Client({ connectionString: pgUrl('postgres', 'aicos') });
  await su.connect();
  const saved = (
    await su.query<{ brief_snapshot: unknown }>(
      'SELECT brief_snapshot FROM agent_runs WHERE id = $1',
      [runL],
    )
  ).rows[0]!.brief_snapshot;
  await su.query('UPDATE agent_runs SET brief_snapshot = NULL WHERE id = $1', [runL]);
  try {
    await page.goto('/');
    await page.fill('#username', 'alice@alpha.test');
    await page.fill('#password', 'dev-only-Password1!');
    await page.click('#kc-login');
    await expect(page).toHaveURL(atApp);
    await page.goto(`/t/${tenant}/task/${taskId}`);

    // Server-action calls asking for one run's brief can be held back or failed by run id.
    const held = new Map<string, Route[]>();
    const hold = new Set<string>();
    const fail = new Set<string>();
    await page.route(`**/t/${tenant}/task/${taskId}`, async (route) => {
      const req = route.request();
      const body = req.method() === 'POST' ? (req.postData() ?? '') : '';
      const id = [...hold, ...fail].find((x) => body.includes(x));
      if (!id || !req.headers()['next-action']) return route.fallback();
      if (fail.has(id)) return route.abort('failed');
      held.set(id, [...(held.get(id) ?? []), route]);
    });

    for (const form of ['Accept work', 'Request rework'] as const) {
      await page.getByRole('button', { name: form }).first().click();
      const dialog = page.getByRole('region', { name: form });
      const select = dialog.getByLabel(
        form === 'Accept work' ? 'Run you reviewed' : 'Run being sent back',
      );
      const brief = dialog.locator('[data-run-brief-for]');
      await expect(brief.getByRole('heading', { name: 'Brief used by this run' })).toBeVisible();
      // Default: B, queued after the change.
      await expect(brief).toHaveAttribute('data-run-brief-for', runB);
      await expect(brief.locator('[data-brief-changed="no"]')).toBeVisible();
      await expect(brief.locator('[data-current-criteria]')).toContainText(
        'Says why in one clause',
      );

      // B → A: the warning for A, with A's pinned criteria; the current ones stay in view.
      await select.selectOption(runA);
      await expect(brief).toHaveAttribute('data-run-brief-for', runA);
      await expect(brief.locator('[data-brief-changed="yes"]')).toContainText(
        'the acceptance criteria were edited',
      );
      await expect(
        brief.getByRole('link', { name: 'See the full brief in the run' }),
      ).toHaveAttribute('href', `/t/${tenant}/run/${runA}#brief-h`);
      await expect(brief.locator('[data-current-criteria]')).toContainText(
        'Says why in one clause',
      );
      if (form === 'Accept work') {
        await a11yScan(page, 'accept dialog, run A');
        await page.screenshot({ path: `${shots}/accept-run-a.png`, fullPage: true });
      }

      // Legacy L, then back to B while L's answer is held: L's late answer never replaces B's.
      hold.add(runL);
      await select.selectOption(runL);
      await expect(brief.locator('[data-brief-state="loading"]')).toBeVisible();
      await select.selectOption(runB);
      await expect(brief).toHaveAttribute('data-run-brief-for', runB);
      await expect(brief.locator('[data-brief-changed="no"]')).toBeVisible();
      await expect.poll(() => held.get(runL)?.length ?? 0).toBeGreaterThan(0);
      hold.delete(runL);
      for (const r of held.get(runL) ?? []) await r.fallback();
      held.delete(runL);
      await page.waitForTimeout(1500);
      await expect(brief).toHaveAttribute('data-run-brief-for', runB);
      await expect(brief.locator('[data-brief-changed="no"]')).toBeVisible();
      await expect(brief.locator('[data-brief-state="not-captured"]')).toHaveCount(0);
      // L itself, now answered: never captured, distinct from unavailable.
      await select.selectOption(runL);
      await expect(brief.locator('[data-brief-state="not-captured"]')).toBeVisible();

      // A forged option: a run of another task is never shown as this task's brief.
      await select.evaluate((el, id) => {
        const s = el as HTMLSelectElement;
        const o = document.createElement('option');
        o.value = id;
        o.textContent = 'Forged';
        s.append(o);
        s.value = id;
        s.dispatchEvent(new Event('change', { bubbles: true }));
      }, runX);
      await expect(brief).toHaveAttribute('data-run-brief-for', runX);
      await expect(brief.locator('[data-brief-state="unavailable"]')).toBeVisible();
      if (form === 'Accept work') {
        // Submitting it is refused on its field: by the API's same-task check, or first by the
        // form's ADR-0186 knowledge check, which cannot resolve a run of another task.
        await dialog.getByLabel('Why it meets the criteria').fill('Forged run');
        await dialog.getByLabel('No evidence informed this decision').check();
        await dialog.getByRole('button', { name: 'Accept work' }).click();
        await expect(
          dialog
            .getByText(
              /Not a run of this task|not a run of this task|knowledge check for this run has not finished/,
            )
            .first(),
        ).toBeVisible();
        expect((await current(taskId)).task.state).toBe('in_review');
      }

      // A failed read says so and can be retried.
      // ADR-0214: the form opens in place; Cancel folds it.
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
      fail.add(runA);
      await page.getByRole('button', { name: form }).first().click();
      const again = page.getByRole('region', { name: form });
      const brief2 = again.locator('[data-run-brief-for]');
      await again
        .getByLabel(form === 'Accept work' ? 'Run you reviewed' : 'Run being sent back')
        .selectOption(runA);
      await expect(brief2.locator('[data-brief-state="unavailable"]')).toBeVisible();
      fail.delete(runA);
      await brief2.getByRole('button', { name: 'Try again' }).click();
      await expect(brief2.locator('[data-brief-changed="yes"]')).toBeVisible();
      if (form === 'Accept work') {
        // No specific run: nothing is compared, and the current criteria are still shown.
        await again.getByLabel('Run you reviewed').selectOption('');
        await expect(brief2.locator('[data-brief-state="none"]')).toBeVisible();
        await expect(brief2.locator('[data-current-criteria]')).toContainText('Names one colour');
      }
      await again.getByRole('button', { name: 'Cancel' }).click();
      await expect(again).toHaveCount(0);
    }
  } finally {
    await su.query('UPDATE agent_runs SET brief_snapshot = $2 WHERE id = $1', [runL, saved]);
    await su.end();
  }
});

async function a11yScan(page: Page, where: string) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(r.violations.map((v) => `${where}: ${v.id} ${v.help}`)).toEqual([]);
}
