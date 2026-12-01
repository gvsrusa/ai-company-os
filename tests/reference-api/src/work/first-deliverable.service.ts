import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { FirstDeliverableResume } from '@aicos/contracts';
import { DomainError, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { CodingSetupService } from './coding-setup.service.js';

type Resume = z.infer<typeof FirstDeliverableResume>;
const BOUND = 25;

/**
 * ADR-0138: "Continue first deliverable" on organization Home. Candidate projects and their
 * activation evidence are read in one small query (no human acceptance of any of the project's
 * tasks, the checklist's own activation rule, receipts or not); only the one selected project's
 * checklist is then read, through the project checklist itself, so Home and the Tasks tab never
 * disagree. Nothing is stored or started: each call recomputes from the records.
 */
@Injectable()
export class FirstDeliverableService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CodingSetupService) private readonly setup: CodingSetupService,
  ) {}

  async resume(
    scope: TenantScope,
    role: Role,
    requested?: string,
    company?: string,
  ): Promise<Resume> {
    const firstProject = await this.firstProject(scope, company);
    const { candidates, more, asked } = await withTenantTx(this.db, scope, async (trx) => {
      const rows = await trx
        .selectFrom('projects as p')
        .innerJoin('companies as c', 'c.id', 'p.company_id')
        .select([
          'p.id',
          'p.name',
          'p.company_id',
          'c.name as company_name',
          sql<Date>`GREATEST(p.updated_at, COALESCE((SELECT max(t.updated_at) FROM tasks t
            WHERE t.project_id = p.id), p.updated_at))`.as('last_activity'),
        ])
        .where('p.status', '<>', 'archived')
        .where(
          sql<boolean>`NOT EXISTS (SELECT 1 FROM task_transitions x JOIN tasks t ON t.id = x.task_id
            WHERE t.project_id = p.id AND x.to_state = 'accepted' AND x.actor_type = 'human')`,
        )
        .orderBy('last_activity', 'desc')
        .orderBy('p.id')
        .limit(BOUND + 1)
        .execute();
      const candidates = rows.slice(0, BOUND);
      if (!requested || candidates.some((r) => r.id === requested))
        return { candidates, more: rows.length > BOUND, asked: undefined };
      // A project asked for that is not among the candidates: accepted (perhaps by a teammate
      // since the founder chose it), archived, beyond the bound, or not found, which is all
      // another tenant's project ever is (RLS).
      const project = await trx
        .selectFrom('projects as p')
        .innerJoin('companies as c', 'c.id', 'p.company_id')
        .select(['p.id', 'p.name', 'p.company_id', 'c.name as company_name', 'p.status'])
        .where('p.id', '=', requested)
        .executeTakeFirst();
      if (!project) throw new DomainError('not_found', 'The requested resource was not found.');
      // The checklist's activation: the first human acceptance of one of the project's tasks.
      const first = await trx
        .selectFrom('task_transitions as x')
        .innerJoin('tasks as t', 't.id', 'x.task_id')
        .select(['x.task_id', 't.title', 'x.actor_id', 'x.created_at'])
        .where('t.project_id', '=', requested)
        .where('x.to_state', '=', 'accepted')
        .where('x.actor_type', '=', 'human')
        .orderBy('x.created_at')
        .orderBy('x.id')
        .limit(1)
        .executeTakeFirst();
      return {
        candidates,
        more: rows.length > BOUND,
        asked: {
          project,
          activation: first
            ? {
                taskId: first.task_id,
                taskTitle: first.title,
                acceptedBy: first.actor_id,
                acceptedAt: first.created_at.toISOString(),
              }
            : null,
        },
      };
    });
    const named = (r: { id: string; name: string; company_id: string; company_name: string }) => ({
      project: { id: r.id, name: r.name },
      company: { id: r.company_id, name: r.company_name },
    });
    let accepted: Resume['accepted'] = asked?.activation
      ? { ...named(asked.project), ...asked.activation }
      : null;
    const pick =
      candidates.find((r) => r.id === requested) ??
      (asked && !asked.activation && asked.project.status !== 'archived'
        ? asked.project
        : candidates[0]);
    let selected: Resume['selected'] = null;
    if (pick) {
      const s = await this.setup.project(scope, role, pick.id);
      if (s.activation) {
        // Accepted between the two reads (a teammate in another tab): say so, show nothing stale.
        accepted = { ...named(pick), ...activationOf(s.activation) };
      } else {
        const done = s.steps.filter((x) => x.state === 'done' || x.state === 'not_applicable');
        selected = {
          ...named(pick),
          done: done.length,
          total: s.steps.length,
          // As the Tasks tab titles it: delivery once a coding run is followed, unless every
          // attempt was cancelled and the checklist looks for the next task (ADR-0108).
          delivering:
            !s.rescanning &&
            (s.firstSuccessfulRun !== null ||
              s.steps.some((x) => x.key === 'run_preview' && x.subject?.type === 'run')),
          next:
            s.steps.find((x) => x.state === 'todo') ??
            s.steps.find((x) => x.state === 'waiting') ??
            null,
          // ADR-0144: the checklist offers a done step's action too (Start beside a clean preview).
          actionStep:
            s.steps.find((x) => x.state === 'todo' && x.nextAction) ??
            (s.steps.some((x) => x.state === 'todo')
              ? null
              : (s.steps.find((x) => x.state === 'done' && x.nextAction) ?? null)),
          // ADR-0187: the checklist read above follows the project's Next task before a delivery
          // attempt, so Home names the task it recommends from.
          nextTask: s.nextTask ?? null,
        };
      }
    }
    return {
      candidates: candidates.map((r) => ({
        ...named(r),
        lastActivityAt: new Date(r.last_activity).toISOString(),
      })),
      more,
      selected,
      accepted,
      firstProject,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * ADR-0171: companies that have never had a project (any status counts, archived or accepted
   * included), derived from the projects themselves under tenant scope. A company asked for that
   * is not found here (another tenant's, under RLS) is not found; one that has a project now
   * names its newest project, so Home offers it instead of creating a second one.
   */
  private firstProject(scope: TenantScope, asked?: string): Promise<Resume['firstProject']> {
    return withTenantTx(this.db, scope, async (trx) => {
      const rows = await trx
        .selectFrom('companies as c')
        .select(['c.id', 'c.name'])
        .where('c.status', '<>', 'archived')
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('projects as p').select('p.id').whereRef('p.company_id', '=', 'c.id'),
            ),
          ),
        )
        .orderBy('c.name')
        .orderBy('c.id')
        .limit(BOUND + 1)
        .execute();
      const companies = rows.slice(0, BOUND).map((r) => ({ id: r.id, name: r.name }));
      let chosen = companies.find((c) => c.id === asked) ?? null;
      let created: Resume['firstProject']['created'] = null;
      if (asked && !chosen) {
        const c = await trx
          .selectFrom('companies')
          .select(['id', 'name', 'status'])
          .where('id', '=', asked)
          .executeTakeFirst();
        if (!c) throw new DomainError('not_found', 'The requested resource was not found.');
        const p = await trx
          .selectFrom('projects')
          .select(['id', 'name', 'status'])
          .where('company_id', '=', asked)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (p)
          created = {
            company: { id: c.id, name: c.name },
            project: { id: p.id, name: p.name },
            status: p.status,
          };
        // Without a project and beyond the bound, it is still the one asked for.
        else if (c.status !== 'archived') chosen = { id: c.id, name: c.name };
      }
      chosen ??= created ? null : (companies[0] ?? null);
      return { companies, more: rows.length > BOUND, chosen, created };
    });
  }
}

const activationOf = (a: {
  taskId: string;
  taskTitle: string;
  acceptedBy: string;
  acceptedAt: string;
}) => ({
  taskId: a.taskId,
  taskTitle: a.taskTitle,
  acceptedBy: a.acceptedBy,
  acceptedAt: a.acceptedAt,
});
