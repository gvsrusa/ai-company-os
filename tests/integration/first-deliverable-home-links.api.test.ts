import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  FirstDeliverableResume,
  InvitationCreated,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { setupLink } from '../../apps/web/src/components/setup-actions.js';

/**
 * ADR-0144: Home's "Continue first deliverable" link leads straight to the next setup action's
 * page (the repository to verify, the task to start with the employee and repository the
 * checklist judged, the task to review), from the checklist's own resolver and permission result.
 * Someone who may not act is told who may and given the evidence. Reading Home and opening the
 * destination's reads start, check, authorize or accept nothing; a stale destination's submit is
 * refused. Real PostgreSQL and Keycloak tokens; what only a run produces is arranged.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner, sets up the work
let carol: ApiClient; // auditor
let dave: ApiClient; // member, the teammate who reviews
let tenant: string;
let h: Record<string, string>;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const base = () => `/t/${tenant}`;

const resume = async (who: ApiClient, project?: string) =>
  FirstDeliverableResume.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/first-deliverable${project ? `?project=${project}` : ''}`)
        .expect(200)
    ).body,
  );
const linkFor = async (who: ApiClient, project: string) => {
  const r = await resume(who, project);
  const s = r.selected!;
  return { link: setupLink(base(), s.company.id, s.project.id, s.actionStep), next: s.actionStep };
};
const version = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body).task.version;
async function moveTo(taskId: string, ...states: string[]) {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
/** What starting or deciding anything would leave behind. */
const sideEffects = async () =>
  (
    await db.su.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM agent_runs) AS runs,
              (SELECT count(*) FROM task_run_intents) AS intents,
              (SELECT count(*) FROM repository_baseline_checks) AS checks,
              (SELECT count(*) FROM task_transitions WHERE to_state = 'accepted') AS acceptances,
              (SELECT count(*) FROM audit_events) AS audits`,
    )
  ).rows[0];

let acme: string;
let shop: string;
let app: string;
let repo: string;
let connection: string;
let coder: string;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'home-setup-links');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  h = { 'X-Tenant-Id': tenant };
  await me(dave);
  acme = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }).expect(201)
  ).body.id as string;
  shop = (
    await alice
      .post(`/v1/companies/${acme}/projects`, { slug: 'shop', name: 'Shop' }, h)
      .expect(201)
  ).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${acme}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${acme}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write', 'workspace_list'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 8,
        maxToolCalls: 8,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}LINKS_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  connection = (
    await alice
      .post(`/v1/companies/${acme}/connections`, { displayName: 'GitHub', credentialRef: ref }, h)
      .expect(201)
  ).body.id as string;
  await db.su.query(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [connection],
  );
  coder = (
    await alice
      .post(
        `/v1/companies/${acme}/agents`,
        {
          slug: 'cody',
          name: 'Cody',
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  const product = (
    await alice
      .post(`/v1/companies/${acme}/products`, { slug: 'shop', name: 'Shop' }, h)
      .expect(201)
  ).body.id as string;
  app = (
    await alice
      .post(
        `/v1/companies/${acme}/applications`,
        { slug: 'shop-web', name: 'Shop web', productId: product, owningProjectId: shop },
        h,
      )
      .expect(201)
  ).body.id as string;
  repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: 'https://github.com/acme/shop' }, h)
      .expect(201)
  ).body.id as string;
  await db.su.query(`UPDATE repositories SET connection_id = $2 WHERE id = $1`, [repo, connection]);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('Home links to the next setup action (ADR-0144)', () => {
  let work: { id: string; version: number };

  it('opens the repository that needs verification; the auditor is told who may', async () => {
    const before = await sideEffects();
    const { link, next } = await linkFor(alice, shop);
    expect(next).toMatchObject({
      key: 'repository_verified',
      state: 'todo',
      nextAction: { kind: 'verify_repository', permitted: true },
    });
    expect(link).toMatchObject({
      kind: 'act',
      // ADR-0163: the exact repository row.
      href: `${base()}/a/${app}?tab=repositories&repo=${repo}#repo-${repo}`,
      label: 'Verify the repository',
    });
    // Following it reads the application page's records only.
    await alice.get(`/v1/applications/${app}`, h).expect(200);
    const forCarol = await linkFor(carol, shop);
    expect(forCarol.link).toMatchObject({
      kind: 'other',
      href: `${base()}/p/${shop}?tab=tasks#setup-h`,
      evidence: `${base()}/a/${app}?tab=repositories`,
    });
    if (forCarol.link.kind === 'other') expect(forCarol.link.who).toMatch(/ can: /);
    expect(await sideEffects()).toEqual(before);
  });

  it('opens a ready task with the selected employee and repository', async () => {
    await db.su.query(
      `UPDATE repositories SET verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
      [repo],
    );
    const t = Task.parse(
      (
        await alice
          .post(
            `/v1/projects/${shop}/tasks`,
            {
              title: 'Add a checkout note',
              description: 'Write NOTE.md.',
              acceptanceCriteria: ['NOTE.md says hello'],
              repositoryId: repo,
            },
            h,
          )
          .expect(201)
      ).body,
    );
    await alice
      .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
      .expect(200);
    work = { id: t.id, version: await version(t.id) };
    const before = await sideEffects();
    const { link, next } = await linkFor(alice, shop);
    expect(next?.nextAction).toMatchObject({
      kind: 'start_run',
      permitted: true,
      target: { id: t.id, agentId: coder, repositoryId: repo },
    });
    expect(link).toMatchObject({
      kind: 'act',
      href: `${base()}/task/${t.id}?agent=${coder}&repo=${repo}`,
    });
    // The task page's reads, the run preview included, start and authorize nothing.
    await alice.get(`/v1/tasks/${t.id}`, h).expect(200);
    await alice.get(`/v1/tasks/${t.id}/run-preview?agentId=${coder}`, h).expect(200);
    const forCarol = await linkFor(carol, shop);
    expect(forCarol.link.kind).toBe('other');
    expect(await sideEffects()).toEqual(before);
  });

  it('opens the review for the reviewer; others get who and the evidence', async () => {
    await moveTo(work.id, 'running');
    const run = (
      await db.su.query<{ id: string }>(
        `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome)
         VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{"maxSteps":8,"maxToolCalls":8,"maxCostMicros":1000000,"maxTotalTokens":60000,"maxDurationSeconds":600}',ARRAY['workspace_write'],$8,'{"steps":1,"toolCalls":0,"costMicros":0,"promptTokens":10,"completionTokens":10}','succeeded',now(),'completed_unverified') RETURNING id`,
        [
          tenant,
          acme,
          shop,
          work.id,
          coder,
          `sha256:${'a'.repeat(64)}`,
          `wf-${randomUUID()}`,
          await me(alice),
        ],
      )
    ).rows[0]!.id;
    await moveTo(work.id, 'in_review');
    const before = await sideEffects();
    // Dave may review Alice's work: straight to the decision.
    const forDave = await linkFor(dave, shop);
    expect(forDave.next).toMatchObject({
      key: 'review_decision',
      nextAction: { kind: 'review_task', permitted: true, target: { id: work.id } },
    });
    expect(forDave.link).toEqual({
      kind: 'act',
      href: `${base()}/task/${work.id}#decide-h`,
      label: 'Review the work',
    });
    // Alice created it and the auditor reviews nothing: both are told who may, with evidence.
    for (const who of [alice, carol]) {
      const { link } = await linkFor(who, shop);
      expect(link).toMatchObject({
        kind: 'other',
        href: `${base()}/p/${shop}?tab=tasks#setup-h`,
        evidence: `${base()}/task/${work.id}`,
      });
      if (link.kind === 'other') expect(link.who).toMatch(/can: review the work/);
    }
    await dave.get(`/v1/tasks/${work.id}`, h).expect(200);
    await dave.get(`/v1/agent-runs/${run}`, h).expect(200);
    expect(await sideEffects()).toEqual(before);
  });

  it('a task accepted in another tab: Home moves on; the stale page’s submit is refused', async () => {
    const stale = await version(work.id);
    const { link } = await linkFor(dave, shop);
    expect(link.kind).toBe('act');
    // Dave accepts in another tab.
    await dave
      .post(
        `/v1/tasks/${work.id}/transitions`,
        { to: 'accepted', reason: 'Meets the criteria' },
        ifm(stale),
      )
      .expect(200);
    // Home now reports the acceptance and offers no step for the project.
    for (const who of [dave, alice]) {
      const r = await resume(who, shop);
      expect(r.selected).toBeNull();
      expect(r.accepted).toMatchObject({ project: { id: shop }, taskId: work.id });
    }
    // The page opened from the earlier link rechecks the version when submitted.
    const again = await dave.post(
      `/v1/tasks/${work.id}/transitions`,
      { to: 'accepted', reason: 'again' },
      ifm(stale),
    );
    expect([409, 412]).toContain(again.status);
    expect(
      (
        await db.su.query<{ n: string }>(
          `SELECT count(*) AS n FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
          [work.id],
        )
      ).rows[0]!.n,
    ).toBe('1');
  });
});
