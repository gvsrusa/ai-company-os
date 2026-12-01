import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DesignSystem,
  DesignSystemCreate,
  DesignSystemDetail,
  DesignSystemVersion,
  DesignSystemVersionCreate,
  ProjectDesignSystem,
  ProjectDesignSystemUpdate,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type DesignSystemsTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { designSystemDigest } from './tokens.js';
import type { Ctx } from './design.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

/** Semantic versions compare numerically, part by part. */
const semverKey = (v: string) =>
  v
    .split('.')
    .map((n) => n.padStart(6, '0'))
    .join('.');

/**
 * Design systems (DES-005): company-scoped, versioned token sets and components. Versions are
 * immutable and content-addressed; a project adopts one version, and new briefs record it so
 * their concepts and implementation reviews render with the same tokens.
 */
@Injectable()
export class DesignSystemService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private toSystem(s: Selectable<DesignSystemsTable>, versions: string[]): In<typeof DesignSystem> {
    const latest = [...versions].sort((a, b) => semverKey(b).localeCompare(semverKey(a)))[0];
    return {
      id: s.id,
      companyId: s.company_id,
      name: s.name,
      latestVersion: latest ?? null,
      createdAt: s.created_at.toISOString(),
    };
  }

  async create(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof DesignSystemCreate>) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
    const s = await trx
      .insertInto('design_systems')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        name: input.name,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirst()
      .catch((e: unknown) => {
        if (isUniqueViolation(e))
          throw new DomainError(
            'conflict',
            'This company already has a design system with that name.',
          );
        throw e;
      });
    if (!s) throw notFound();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'design_system.created',
      resourceType: 'design_system',
      resourceId: s.id,
      metadata: { companyId, name: s.name },
      event: { type: 'DesignSystemCreated', version: 1, payload: { id: s.id, companyId } },
    });
    return this.toSystem(s, []);
  }

  async list(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      const systems = await trx
        .selectFrom('design_systems')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('name')
        .limit(200)
        .execute();
      const versions = systems.length
        ? await trx
            .selectFrom('design_system_versions')
            .select(['design_system_id', 'semver'])
            .where(
              'design_system_id',
              'in',
              systems.map((s) => s.id),
            )
            .execute()
        : [];
      return {
        items: systems.map((s) =>
          this.toSystem(
            s,
            versions.filter((v) => v.design_system_id === s.id).map((v) => v.semver),
          ),
        ),
      };
    });
  }

  async detail(scope: TenantScope, id: string): Promise<In<typeof DesignSystemDetail>> {
    return withTenantTx(this.db, scope, (trx) => this.load(trx, id));
  }

  private async load(trx: Trx, id: string): Promise<In<typeof DesignSystemDetail>> {
    const s = await trx
      .selectFrom('design_systems')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!s) throw notFound();
    const versions = await trx
      .selectFrom('design_system_versions')
      .selectAll()
      .where('design_system_id', '=', id)
      .execute();
    const adoptions = versions.length
      ? await trx
          .selectFrom('project_design_systems as a')
          .innerJoin('projects as p', 'p.id', 'a.project_id')
          .select(['a.design_system_version_id', 'p.id', 'p.name'])
          .where(
            'a.design_system_version_id',
            'in',
            versions.map((v) => v.id),
          )
          .orderBy('p.name')
          .execute()
      : [];
    const sorted = versions.sort((a, b) => semverKey(b.semver).localeCompare(semverKey(a.semver)));
    return {
      designSystem: this.toSystem(
        s,
        versions.map((v) => v.semver),
      ),
      versions: sorted.map((v): In<typeof DesignSystemVersion> => ({
        id: v.id,
        designSystemId: v.design_system_id,
        version: v.semver,
        tokens: v.tokens,
        components: v.components,
        digest: v.digest,
        publishedBy: v.published_by,
        createdAt: v.created_at.toISOString(),
        adoptedBy: adoptions
          .filter((a) => a.design_system_version_id === v.id)
          .map((a) => ({ projectId: a.id, projectName: a.name })),
      })),
    };
  }

  /** Publishes an immutable version. Tokens were validated by the contract's strict grammar. */
  async publish(
    trx: Trx,
    ctx: Ctx,
    designSystemId: string,
    input: In<typeof DesignSystemVersionCreate>,
  ) {
    const s = await trx
      .selectFrom('design_systems')
      .selectAll()
      .where('id', '=', designSystemId)
      .executeTakeFirst();
    if (!s) throw notFound();
    const digest = designSystemDigest(input.tokens, input.components);
    const v = await trx
      .insertInto('design_system_versions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: s.company_id,
        design_system_id: s.id,
        semver: input.version,
        tokens: JSON.stringify(input.tokens),
        components: JSON.stringify(input.components),
        digest,
        published_by: ctx.scope.userId,
      })
      .returning('id')
      .executeTakeFirst()
      .catch((e: unknown) => {
        if (isUniqueViolation(e))
          throw new DomainError(
            'conflict',
            `Version ${input.version} of this design system is already published. Versions are immutable; publish a new one.`,
          );
        throw e;
      });
    if (!v) throw notFound();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'design_system_version.published',
      resourceType: 'design_system',
      resourceId: s.id,
      metadata: { versionId: v.id, version: input.version, digest },
      event: {
        type: 'DesignSystemVersionPublished',
        version: 1,
        payload: { id: v.id, designSystemId: s.id, version: input.version, digest },
      },
    });
    const d = await this.load(trx, s.id);
    const published = d.versions.find((x) => x.id === v.id);
    if (!published) throw notFound();
    return published;
  }

  async projectDesignSystem(
    scope: TenantScope,
    projectId: string,
  ): Promise<In<typeof ProjectDesignSystem>> {
    return withTenantTx(this.db, scope, (trx) => this.loadAdoption(trx, projectId));
  }

  private async loadAdoption(trx: Trx, projectId: string): Promise<In<typeof ProjectDesignSystem>> {
    if (
      !(await trx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .executeTakeFirst())
    )
      throw notFound();
    const a = await trx
      .selectFrom('project_design_systems as a')
      .innerJoin('design_system_versions as v', 'v.id', 'a.design_system_version_id')
      .innerJoin('design_systems as s', 's.id', 'v.design_system_id')
      .select([
        'a.design_system_version_id',
        'a.adopted_by',
        'a.adopted_at',
        'a.version',
        'v.semver',
        's.id as system_id',
        's.name',
      ])
      .where('a.project_id', '=', projectId)
      .executeTakeFirst();
    return {
      projectId,
      configured: !!a,
      designSystemId: a?.system_id ?? null,
      designSystemName: a?.name ?? null,
      designSystemVersionId: a?.design_system_version_id ?? null,
      semver: a?.semver ?? null,
      adoptedBy: a?.adopted_by ?? null,
      adoptedAt: a?.adopted_at.toISOString() ?? null,
      version: a?.version ?? 0,
    };
  }

  /** Adopts (version "0") or changes the project's design system version (If-Match). */
  async adopt(
    ctx: Ctx,
    projectId: string,
    expected: number,
    input: In<typeof ProjectDesignSystemUpdate>,
  ): Promise<In<typeof ProjectDesignSystem>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const p = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!p) throw notFound();
      const v = await trx
        .selectFrom('design_system_versions')
        .select(['id', 'company_id', 'semver', 'design_system_id'])
        .where('id', '=', input.designSystemVersionId)
        .executeTakeFirst();
      // Another company's version is as invisible as another tenant's.
      if (!v || v.company_id !== p.company_id)
        throw new DomainError('not_found', 'That design system version was not found.');
      const current = await trx
        .selectFrom('project_design_systems')
        .select(['version', 'design_system_version_id'])
        .where('project_id', '=', projectId)
        .executeTakeFirst();
      if ((current?.version ?? 0) !== expected)
        throw new DomainError(
          'precondition_failed',
          'The project’s design system changed since you loaded it. Reload and retry.',
          { etag: `"${current?.version ?? 0}"` },
        );
      if (current) {
        const row = await trx
          .updateTable('project_design_systems')
          .set({
            design_system_version_id: v.id,
            adopted_by: ctx.scope.userId,
            adopted_at: new Date(),
          })
          .where('project_id', '=', projectId)
          .where('version', '=', expected)
          .returning('id')
          .executeTakeFirst();
        if (!row) throw new DomainError('precondition_failed', 'The adoption changed. Reload.');
      } else {
        await trx
          .insertInto('project_design_systems')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: p.company_id,
            project_id: projectId,
            design_system_version_id: v.id,
            adopted_by: ctx.scope.userId,
          })
          .execute()
          .catch((e: unknown) => {
            if (isUniqueViolation(e))
              throw new DomainError(
                'precondition_failed',
                'The project’s design system changed since you loaded it. Reload and retry.',
              );
            throw e;
          });
      }
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'project.design_system_adopted',
        resourceType: 'project',
        resourceId: projectId,
        metadata: {
          designSystemId: v.design_system_id,
          designSystemVersionId: v.id,
          version: v.semver,
          previousVersionId: current?.design_system_version_id ?? null,
        },
        event: {
          type: 'ProjectDesignSystemAdopted',
          version: 1,
          payload: { id: projectId, designSystemVersionId: v.id },
        },
      });
      return this.loadAdoption(trx, projectId);
    });
  }
}
