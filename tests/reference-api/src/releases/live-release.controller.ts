import { Controller, Get, Inject, Param, Req } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { z } from 'zod';
import type { DeploymentLiveRelease } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { liveDeployment } from './promotion.js';

/**
 * What promoting a deployment would replace now (ADR-0084): the live deployment of its
 * application and environment, or null when nothing has gone live there. The approval page
 * compares it with the release an approval was bound to. Runs under tenant RLS: another
 * tenant's deployment is 404.
 */
@Controller('v1/deployments/:deploymentId/live-release')
export class DeploymentLiveReleaseController {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  @Get()
  @RequireAction('catalog.read')
  live(
    @Req() req: AppRequest,
    @Param('deploymentId') raw: string,
  ): Promise<z.infer<typeof DeploymentLiveRelease>> {
    const id = uuidParam('deploymentId', raw);
    const scope = { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
    return withTenantTx(this.db, scope, async (trx) => {
      const d = await trx
        .selectFrom('deployments')
        .select(['id', 'application_id', 'environment'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!d) throw new DomainError('not_found', 'The requested resource was not found.');
      const live = await liveDeployment(trx, d.application_id, d.environment);
      return {
        deploymentId: d.id,
        applicationId: d.application_id,
        environment: d.environment,
        live: live
          ? {
              deploymentId: live.id,
              revision: live.revision,
              finishedAt: live.finished_at ? live.finished_at.toISOString() : null,
            }
          : null,
      };
    });
  }
}
