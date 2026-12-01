import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { z } from 'zod';
import type { BlockerImpact, BlockerImpactItem } from '@aicos/contracts';
import { DomainError, TERMINAL_TASK_STATES, type TaskState } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { NON_BLOCKING_STATES } from '../runtime/runtime.service.js';
import { CLOSED_REQUEST_STATES, dependencyNext, requestNext } from './insights.service.js';

type Item = z.infer<typeof BlockerImpactItem>;

/** Dependency hops followed from a blocker (its direct dependents are hop 1). */
export const MAX_DEPTH = 10;
/** Distinct downstream tasks counted per blocker before the count is reported as partial. */
export const MAX_DOWNSTREAM = 1000;
/** Open dependency edges read per company; beyond this the whole answer is partial. */
const MAX_EDGES = 20_000;
/** Tasks listed per item (counts are never capped by this). */
const LISTED = 50;

/**
 * What holds work up across a company (WORK-001): every open task other open tasks depend on and
 * every open capability request tasks wait for, ranked by the distinct work it holds up through
 * task dependencies. Same blocker rules as the project dashboard: a dependency edge an open
 * capability request owns is that request's, and the same owners act next. Read from the
 * records each time; bounded in depth and size, and labelled partial when a bound is hit.
 */
@Injectable()
export class BlockerImpactService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async company(scope: TenantScope, companyId: string): Promise<z.infer<typeof BlockerImpact>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const company = await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst();
      if (!company) throw new DomainError('not_found', 'The requested resource was not found.');

      // Every edge where an open task waits on a task that is not accepted or cancelled.
      const edges = await trx
        .selectFrom('task_dependencies as d')
        .innerJoin('tasks as w', 'w.id', 'd.task_id')
        .innerJoin('tasks as u', 'u.id', 'd.depends_on_task_id')
        .select(['d.task_id as waiting', 'd.depends_on_task_id as on'])
        .where('d.company_id', '=', companyId)
        .where('w.state', 'not in', TERMINAL_TASK_STATES)
        .where('u.state', 'not in', NON_BLOCKING_STATES)
        .orderBy('d.created_at')
        .limit(MAX_EDGES + 1)
        .execute();
      const edgesCapped = edges.length > MAX_EDGES;
      if (edgesCapped) edges.length = MAX_EDGES;
      const links = await trx
        .selectFrom('capability_request_links as l')
        .innerJoin('capability_requests as r', 'r.id', 'l.request_id')
        .innerJoin('tasks as w', 'w.id', 'l.blocked_task_id')
        .innerJoin('projects as pp', 'pp.id', 'r.provider_project_id')
        .innerJoin('projects as rp', 'rp.id', 'r.requester_project_id')
        .select([
          'l.blocked_task_id as waiting',
          'r.id',
          'r.title',
          'r.state',
          'r.provider_task_id',
          'r.provider_project_id',
          'r.requester_project_id',
          'r.requested_by',
          'pp.name as provider_name',
          'rp.name as requester_name',
        ])
        .where('r.company_id', '=', companyId)
        .where('w.state', 'not in', TERMINAL_TASK_STATES)
        .where('r.state', 'not in', CLOSED_REQUEST_STATES)
        .orderBy('l.created_at')
        .execute();

      const ids = new Set<string>();
      for (const e of edges) ids.add(e.waiting).add(e.on);
      for (const l of links) ids.add(l.waiting);
      const tasks = new Map(
        (ids.size
          ? await trx
              .selectFrom('tasks as t')
              .innerJoin('projects as p', 'p.id', 't.project_id')
              .select([
                't.id',
                't.title',
                't.state',
                't.project_id',
                't.reviewer_user_id',
                't.created_at',
                'p.name as project_name',
              ])
              .where('t.id', 'in', [...ids])
              .execute()
          : []
        ).map((t) => [t.id, t]),
      );

      // An edge an open request owns is explained by that request (as on the dashboard).
      const managed = new Set(links.map((l) => `${l.waiting}>${l.provider_task_id}`));
      /** waiting task → the open blockers it has left (task:<id> / req:<id>). */
      const open = new Map<string, Set<string>>();
      const hold = (task: string, key: string) =>
        open.set(task, (open.get(task) ?? new Set()).add(key));
      /** blocker key → its direct dependents, in edge order. */
      const direct = new Map<string, string[]>();
      const push = (key: string, task: string) => {
        const l = direct.get(key) ?? [];
        if (!l.includes(task)) l.push(task);
        direct.set(key, l);
      };
      /** task → open tasks that depend on it (every edge, for the transitive walk). */
      const dependents = new Map<string, string[]>();
      for (const e of edges) {
        dependents.set(e.on, [...(dependents.get(e.on) ?? []), e.waiting]);
        if (managed.has(`${e.waiting}>${e.on}`)) continue;
        hold(e.waiting, `task:${e.on}`);
        push(`task:${e.on}`, e.waiting);
      }
      const requests = new Map<string, (typeof links)[number]>();
      for (const l of links) {
        requests.set(l.id, l);
        hold(l.waiting, `req:${l.id}`);
        push(`req:${l.id}`, l.waiting);
      }

      /** Every id in an edge or link was read above (same transaction, same visibility). */
      const row = (id: string) => {
        const t = tasks.get(id);
        if (!t) throw new Error(`task ${id} of a dependency edge was not read`);
        return t;
      };
      const ref = (id: string) => {
        const t = row(id);
        return { id, title: t.title, state: t.state as TaskState, projectId: t.project_id };
      };
      const items: Item[] = [];
      for (const [key, first] of direct) {
        const self = key.startsWith('task:') ? key.slice(5) : null;
        // Breadth first: each task once however many paths reach it, nearest first.
        const seen = new Set<string>(first.filter((t) => t !== self));
        const order = [...seen];
        let frontier = order;
        let partial = false;
        for (let depth = 1; frontier.length > 0; depth++) {
          const nextFrontier: string[] = [];
          for (const t of frontier)
            for (const w of dependents.get(t) ?? []) {
              if (w === self || seen.has(w)) continue;
              if (depth >= MAX_DEPTH || seen.size >= MAX_DOWNSTREAM) {
                partial = true;
                continue;
              }
              seen.add(w);
              order.push(w);
              nextFrontier.push(w);
            }
          frontier = nextFrontier;
        }
        const projects = new Map<string, string>();
        for (const t of order) {
          const r = row(t);
          projects.set(r.project_id, r.project_name);
        }
        const sole = first.filter((t) => open.get(t)?.size === 1);
        const counts = {
          directTasks: first.filter((t) => t !== self).length,
          downstreamTasks: order.length,
          downstream: order.slice(0, LISTED).map(ref),
          projects: [...projects].map(([id, name]) => ({ id, name })),
          soleBlockerTasks: sole.length,
          soleBlocker: sole.slice(0, LISTED).map(ref),
          partial: partial || edgesCapped,
        };
        if (self) {
          const u = row(self);
          items.push({
            blocker: {
              kind: 'task',
              task: { ...ref(self), projectName: u.project_name },
            },
            ...dependencyNext(u),
            ...counts,
          });
        } else {
          const r = requests.get(key.slice(4));
          if (!r) throw new Error(`capability request ${key} was not read`);
          items.push({
            blocker: {
              kind: 'capability_request',
              request: {
                id: r.id,
                title: r.title,
                state: r.state,
                providerProjectId: r.provider_project_id,
                providerProjectName: r.provider_name,
              },
            },
            ...requestNext(r),
            ...counts,
          });
        }
      }
      const title = (i: Item) =>
        i.blocker.kind === 'task' ? i.blocker.task.title : i.blocker.request.title;
      items.sort(
        (a, b) =>
          b.downstreamTasks - a.downstreamTasks ||
          b.soleBlockerTasks - a.soleBlockerTasks ||
          b.directTasks - a.directTasks ||
          title(a).localeCompare(title(b)),
      );
      return {
        companyId,
        items,
        partial: edgesCapped || items.some((i) => i.partial),
        generatedAt: new Date().toISOString(),
      };
    });
  }
}
