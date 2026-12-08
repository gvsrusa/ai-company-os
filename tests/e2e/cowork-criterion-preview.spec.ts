import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import pg from 'pg';
import { tokenFor, type TestUser } from '../support/api.js';
import { OIDC, pgUrl } from '../support/env.js';
import { apiOrigin, atApp, serverEnv } from './origins.js';

/**
 * Cowork 22a browser journey (BATCH3 §22a, reuses ADR-0214): a reviewer opens a criterion's
 * evidence reader beside Accept work / Request rework, inspects a pinned diff and a PNG, goes Back
 * to the criterion with focus restored, accepts, and reopens the recorded evidence from the
 * receipt after a newer write of the same path. Records are created through the real API with
 * real Keycloak tokens; what only a worker records (a run's file writes, their artifacts and the
 * evidence naming them) is arranged with the superuser on the dev database.
 */
const run = Date.now().toString(36);
const digest = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function chunk(kind: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(kind, 'ascii'), data]);
  let c = 0xffffffff;
  for (const x of body) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
  return out;
}
function png(w: number, h: number) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x80);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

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

test('Criterion evidence: inspect diff and PNG beside review, Back, accept, reopen receipt', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', { method: 'POST', body: { name: `Pin ${run}`, slug: `pin-${run}` } })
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
  const criteria = ['Lists order count and total', 'Chart renders'];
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
    const writeAt = async (seq: number, text: string) => {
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
            path: 'summary.md',
            sha256: digest(bytes),
            bytes: bytes.length,
            artifactId: id,
          }),
        ],
      );
      return { id, sha: digest(bytes) };
    };
    await writeAt(seq0, 'Orders: 10\nTotal: 100\n');
    const pinned = await writeAt(seq0 + 1, 'Orders: 12\nTotal: 120\n');
    const chart = png(40, 20);
    const chartId = await store(chart, 'image/png', 'screenshot');
    const ev = async (id: string, sha: string) =>
      (
        await su.query<{ id: string }>(
          `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
           VALUES ($1,$2,'run',$3,'run_artifact','sandbox:report',$4,$5,'{}',$6) RETURNING id`,
          [tenant, company, runId, `artifact:${id}`, sha, me],
        )
      ).rows[0]!.id;
    const diffEv = await ev(pinned.id, pinned.sha);
    const pngEv = await ev(chartId, digest(chart));
    await arrangeSucceeded(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      runId,
    );
    // A run cancelled while still queued never moved its task to running; walk the legal path.
    await su.query(`UPDATE tasks SET state = 'running' WHERE id = $1 AND state = 'ready'`, [task]);
    await su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [task]);

    await signIn(page, 'dave@alpha.test');
    const here = `/t/${tenant}/task/${task}`;
    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(here);
      await page.getByRole('link', { name: 'Inspect evidence for criterion 1' }).click();
      const reader = page.getByRole('region', { name: 'Proposed citation for criterion 1' });
      await expect(reader).toBeVisible();
      await expect(reader).toBeFocused();
      await expect(reader).toContainText('Not saved');
      await reader
        .getByRole('link', { name: /Run artifact from sandbox:report/ })
        .first()
        .click();
      await expect(page).toHaveURL(new RegExp(`ev=`));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
    // Diff: the pinned write against the previous one, as text.
    await page.goto(`${here}?crit=0&ev=${diffEv}#criterion-reader`);
    const reader = page.getByRole('region', { name: 'Proposed citation for criterion 1' });
    await expect(reader).toContainText('summary.md');
    await expect(reader).toContainText('Orders: 12');
    // PNG: the decoded, criterion-bound image loads.
    await page.goto(`${here}?crit=1&ev=${pngEv}#criterion-reader`);
    const img = page.getByRole('img', { name: /PNG evidence for criterion 2, 40 by 20 pixels/ });
    await expect(img).toBeVisible();
    expect(await img.evaluate((e) => (e as HTMLImageElement).naturalWidth)).toBe(40);
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(axe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual(
      [],
    );
    // Back restores the criterion and focus; nothing was accepted by looking.
    await page.getByRole('link', { name: 'Back to criterion 2' }).click();
    await expect(page.locator('#criterion-1')).toBeFocused();
    expect((await call(`/v1/tasks/${task}`, { h })).task.state).toBe('in_review');

    // Accept with the pinned diff supporting criterion 1, then write the same path again.
    await call(`/v1/tasks/${task}/transitions`, {
      method: 'POST',
      as: 'dave@alpha.test',
      body: {
        to: 'accepted',
        reason: 'Totals checked',
        reviewedRunId: runId,
        evidenceIds: [diffEv, pngEv],
        criterionAssessments: [
          { position: 0, criterion: criteria[0], assessment: 'supported', evidenceIds: [diffEv] },
          { position: 1, criterion: criteria[1], assessment: 'supported', evidenceIds: [pngEv] },
        ],
      },
      h: { ...h, 'If-Match': `"${await version()}"` },
    });
    await writeAt(seq0 + 2, 'Orders: 99\n');
    await page.goto(here);
    await page.getByRole('link', { name: 'Inspect recorded evidence for criterion 1' }).click();
    const recorded = page.getByRole('region', { name: 'Recorded evidence for criterion 1' });
    await recorded.getByRole('link', { name: /Run artifact/ }).click();
    await expect(recorded).toContainText('Orders: 12');
    await expect(recorded).toContainText('A newer write of this path was recorded');
    await expect(recorded).not.toContainText('Orders: 99');
  } finally {
    await su.end();
  }
});
