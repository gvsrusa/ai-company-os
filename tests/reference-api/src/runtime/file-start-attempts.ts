import { Controller, Get, Inject, Injectable, Param, Query, Req } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import { FileStartAttemptsQuery, type FileStartAttempts } from '@aicos/contracts';
import { DomainError, type RunState } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { resolveSource } from './file-start.js';

type In<T extends z.ZodType> = z.infer<T>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

/** Continuation: the last row's creation time (microseconds since the epoch) and run id. */
function cursorOf(c: string | undefined): { us: string; runId: string } | null {
  if (c === undefined) return null;
  const m = /^(\d{1,20})\.([0-9a-f-]{36})$/.exec(c);
  if (!m?.[1] || !m[2] || !UUID.test(m[2]))
    throw new DomainError(
      'invalid_cursor',
      'The cursor is not valid for this list; start from page one.',
    );
  return { us: m[1], runId: m[2] };
}

/**
 * ADR-0166: the task's runs, newest first, each resolved as a "Start from these files" source
 * (ADR-0161) by the same resolver the start uses, under the reader's tenant (RLS). A page is
 * small because each row verifies its stored artifacts; nothing here writes.
 */
@Injectable()
export class FileStartAttemptsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async list(
    scope: TenantScope,
    taskId: string,
    q: In<typeof FileStartAttemptsQuery>,
  ): Promise<In<typeof FileStartAttempts>> {
    const after = cursorOf(q.cursor);
    return withTenantTx(this.db, scope, async (trx) => {
      const task = await trx
        .selectFrom('tasks')
        .select(['id', 'repository_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!task) throw notFound();
      const { rows } = await sql<{
        id: string;
        agent_id: string;
        agent_name: string;
        state: RunState;
        created_at: Date;
        ended_at: Date | null;
        us: string;
        latest: boolean;
      }>`
        SELECT r.id, r.agent_id, a.name AS agent_name, r.state, r.created_at, r.ended_at,
               (extract(epoch FROM r.created_at) * 1000000)::bigint::text AS us,
               NOT EXISTS (
                 SELECT 1 FROM agent_runs n
                  WHERE n.tenant_id = r.tenant_id AND n.task_id = r.task_id
                    AND (n.created_at, n.id) > (r.created_at, r.id)
               ) AS latest
          FROM agent_runs r
          JOIN agents a ON a.tenant_id = r.tenant_id AND a.id = r.agent_id
         WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.task_id = ${taskId}::uuid
           AND ${
             after
               ? sql`((extract(epoch FROM r.created_at) * 1000000)::bigint < ${after.us}::numeric
                      OR ((extract(epoch FROM r.created_at) * 1000000)::bigint = ${after.us}::numeric
                          AND r.id < ${after.runId}::uuid))`
               : sql`true`
           }
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ${q.limit + 1}`.execute(trx);
      const page = rows.slice(0, q.limit);
      const items: In<typeof FileStartAttempts>['items'] = [];
      for (const r of page) {
        const src = await resolveSource(trx, scope.tenantId, r.id, task.repository_id);
        if (!src) continue;
        const s = src.source;
        items.push({
          runId: r.id,
          agentId: r.agent_id,
          agentName: r.agent_name,
          state: r.state,
          createdAt: new Date(r.created_at).toISOString(),
          endedAt: r.ended_at ? new Date(r.ended_at).toISOString() : null,
          latest: r.latest,
          eligible: s.eligible,
          refusal: s.refusal,
          terminalType: s.terminal?.type ?? null,
          baseSha: s.baseSha,
          fileCount: s.files.length,
          totalBytes: s.totalBytes,
          lastTest: s.lastTest,
        });
      }
      const last = page.at(-1);
      return {
        taskId,
        items,
        next: rows.length > q.limit && last ? `${last.us}.${last.id}` : null,
      };
    });
  }
}

/** ADR-0166: "Choose an earlier attempt" in the start dialog. */
@Controller('v1')
export class FileStartAttemptsController {
  constructor(
    @Inject(FileStartAttemptsService) private readonly attempts: FileStartAttemptsService,
  ) {}

  @Get('tasks/:taskId/file-start-attempts')
  @RequireAction('run.read')
  list(@Req() req: AppRequest, @Param('taskId') id: string, @Query() raw: unknown) {
    return this.attempts.list(
      { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      uuidParam('taskId', id),
      parse(FileStartAttemptsQuery, raw ?? {}),
    );
  }
}
