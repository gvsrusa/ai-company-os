import { randomUUID } from 'node:crypto';
import { PlanDraft, PlanDraftLaunchView } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { TestDatabase } from './db.js';

/**
 * Cowork 16 test support: a plan draft arranged as generation records it (a ready draft with its
 * proposed tasks; the planning model's run is covered by plan-outcomes-launch.api.test.ts), then
 * applied through the public API, which creates the tasks and their dependencies the real way.
 */
export interface PlannedTask {
  key: string;
  title: string;
  dependsOn?: string[];
}

export async function appliedPlan(
  db: TestDatabase,
  who: ApiClient,
  h: Record<string, string>,
  s: {
    tenant: string;
    company: string;
    objective: string;
    project: string;
    planner: string;
    by: string;
    tasks: PlannedTask[];
  },
): Promise<{ draftId: string; tasks: Record<string, string> }> {
  const o = await db.su.query<{ version: number; title: string }>(
    `SELECT version, title FROM objectives WHERE id = $1`,
    [s.objective],
  );
  const draftId = (
    await db.su.query<{ id: string }>(
      `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, status, planning_run_id, dispatch_deadline,
         created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,'',$6,'Snapshot name',$7,1,'Pia Planner','Plan.',ARRAY['test:scripted'],
         '{"maxTotalTokens":1000,"maxCostMicros":1000,"maxDurationSeconds":60}','generating',
         $8, now() + interval '1 hour', $9, $9)
       RETURNING id`,
      [
        s.tenant,
        s.company,
        s.objective,
        o.rows[0]!.version,
        o.rows[0]!.title,
        s.project,
        s.planner,
        randomUUID(),
        s.by,
      ],
    )
  ).rows[0]!.id;
  for (const [i, t] of s.tasks.entries())
    await db.su.query(
      `INSERT INTO plan_draft_tasks (tenant_id, company_id, draft_id, key, position, title, depends_on)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [s.tenant, s.company, draftId, t.key, i, t.title, t.dependsOn ?? []],
    );
  await db.su.query(
    `UPDATE plan_drafts SET status = 'ready', generated_at = now(), updated_at = now() WHERE id = $1`,
    [draftId],
  );
  const ready = PlanDraft.parse((await who.get(`/v1/plan-drafts/${draftId}`, h).expect(200)).body);
  await who
    .post(
      `/v1/plan-drafts/${draftId}/apply`,
      {},
      { ...h, 'If-Match': `"${ready.version}"`, 'Idempotency-Key': randomUUID() },
    )
    .expect(200);
  const view = PlanDraftLaunchView.parse(
    (await who.get(`/v1/plan-drafts/${draftId}/launch`, h).expect(200)).body,
  );
  return { draftId, tasks: Object.fromEntries(view.tasks.map((t) => [t.key, t.taskId])) };
}
