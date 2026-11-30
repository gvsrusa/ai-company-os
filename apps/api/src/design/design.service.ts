import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DesignBrief,
  DesignBriefCreate,
  DesignBriefDetail,
  DesignConcept,
  DesignConceptSubmit,
  DesignReviewCreate,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  withTenantTx,
  type DB as Schema,
  type DesignBriefsTable,
  type DesignConceptsTable,
  type DesignRendersTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { renderPrototype, RENDERER_ID } from './renderer.js';
import { cssTokens } from './tokens.js';
import { assertDesignApprover, assertDesignAuthor } from './roles.js';
import { loadImplReviews } from './impl-review.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const sha = (b: Uint8Array) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const iso = (d: Date) => d.toISOString();

export const toBrief = (b: Selectable<DesignBriefsTable>): In<typeof DesignBrief> => ({
  id: b.id,
  projectId: b.project_id,
  title: b.title,
  problem: b.problem,
  audience: b.audience,
  journeys: b.journeys,
  acceptanceCriteria: b.acceptance_criteria,
  status: b.status,
  approvedConceptId: b.approved_concept_id,
  designSystemVersionId: b.design_system_version_id,
  deviationThreshold: b.deviation_threshold,
  createdBy: b.created_by,
  version: b.version,
  createdAt: iso(b.created_at),
});

export const toConcept = (
  c: Selectable<DesignConceptsTable>,
  renders: Selectable<DesignRendersTable>[],
): In<typeof DesignConcept> => ({
  id: c.id,
  briefId: c.brief_id,
  title: c.title,
  rationale: c.rationale,
  prototypeArtifactId: c.prototype_artifact_id,
  authorType: c.author_type,
  authorId: c.author_id,
  runId: c.run_id,
  renderStatus: c.render_status,
  renders: renders
    .filter((r) => r.concept_id === c.id)
    .sort((a, b) => a.viewport.localeCompare(b.viewport))
    .map((r) => ({
      viewport: r.viewport,
      width: r.width,
      height: r.height,
      screenshotArtifactId: r.screenshot_artifact_id,
      a11yCritical: r.a11y_critical,
      a11ySerious: r.a11y_serious,
      a11yViolations: r.a11y_violations,
      renderer: r.renderer,
      designSystemVersionId: r.design_system_version_id,
      createdAt: iso(r.created_at),
    })),
  createdAt: iso(c.created_at),
});

/** Design workflow (DES-001..004, DES-007/008): brief → ≥2 rendered concepts → human review. */
@Injectable()
export class DesignService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload: { id, ...metadata } },
    });
  }

  async createBrief(trx: Trx, ctx: Ctx, projectId: string, input: In<typeof DesignBriefCreate>) {
    const project = await trx
      .selectFrom('projects')
      .select(['id', 'company_id'])
      .where('id', '=', projectId)
      .executeTakeFirst();
    if (!project) throw notFound();
    // The brief records the project's adopted design system version (DES-005).
    const adopted = await trx
      .selectFrom('project_design_systems')
      .select('design_system_version_id')
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    const b = await trx
      .insertInto('design_briefs')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: project.company_id,
        project_id: projectId,
        title: input.title,
        problem: input.problem,
        audience: input.audience,
        journeys: JSON.stringify(input.journeys),
        acceptance_criteria: JSON.stringify(input.acceptanceCriteria),
        approved_concept_id: null,
        design_system_version_id: adopted?.design_system_version_id ?? null,
        deviation_threshold: input.deviationThreshold,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'design_brief.created',
      'design_brief',
      b.id,
      {
        projectId,
        title: b.title,
        designSystemVersionId: b.design_system_version_id,
        deviationThreshold: b.deviation_threshold,
      },
      'DesignBriefCreated',
    );
    return toBrief(b);
  }

  async listBriefs(scope: TenantScope, projectId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('projects')
          .select('id')
          .where('id', '=', projectId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('design_briefs')
        .selectAll()
        .where('project_id', '=', projectId)
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute();
      return { items: rows.map(toBrief) };
    });
  }

  async loadConcepts(trx: Trx, briefId: string) {
    const concepts = await trx
      .selectFrom('design_concepts')
      .selectAll()
      .where('brief_id', '=', briefId)
      .orderBy('created_at')
      .execute();
    const renders = concepts.length
      ? await trx
          .selectFrom('design_renders')
          .selectAll()
          .where(
            'concept_id',
            'in',
            concepts.map((c) => c.id),
          )
          .execute()
      : [];
    return concepts.map((c) => toConcept(c, renders));
  }

  async getBrief(scope: TenantScope, id: string): Promise<In<typeof DesignBriefDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const b = await trx
        .selectFrom('design_briefs')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!b) throw notFound();
      const reviews = await trx
        .selectFrom('design_reviews')
        .selectAll()
        .where('brief_id', '=', id)
        .orderBy('created_at')
        .execute();
      return {
        brief: toBrief(b),
        concepts: await this.loadConcepts(trx, id),
        reviews: reviews.map((r) => ({
          id: r.id,
          conceptId: r.concept_id,
          reviewerId: r.reviewer_id,
          decision: r.decision,
          notes: r.notes,
          createdAt: iso(r.created_at),
        })),
        implReviews: await loadImplReviews(trx, id),
        pullRequests: (
          await trx
            .selectFrom('pull_requests as p')
            .innerJoin('tasks as t', 't.id', 'p.task_id')
            .select(['p.id', 'p.number', 'p.url', 'p.state', 't.id as task_id', 't.title'])
            .where('t.design_brief_id', '=', id)
            .orderBy('p.created_at', 'desc')
            .limit(100)
            .execute()
        ).map((p) => ({
          id: p.id,
          number: p.number,
          url: p.url,
          state: p.state,
          taskId: p.task_id,
          taskTitle: p.title,
        })),
      };
    });
  }

  /** A person submits a concept; it is stored as an immutable artifact and rendered immediately. */
  async submitConcept(ctx: Ctx, briefId: string, input: In<typeof DesignConceptSubmit>) {
    const conceptId = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const b = await trx
        .selectFrom('design_briefs')
        .selectAll()
        .where('id', '=', briefId)
        .forUpdate()
        .executeTakeFirst();
      if (!b) throw notFound();
      if (b.status === 'approved')
        throw new DomainError('conflict', 'This brief already has an approved design.');
      await assertDesignAuthor(trx, ctx.scope.userId);
      const bytes = Buffer.from(input.html, 'utf8');
      const art = await trx
        .insertInto('artifacts')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: b.company_id,
          kind: 'prototype',
          content_type: 'text/html; charset=utf-8',
          sha256: sha(bytes),
          size_bytes: bytes.byteLength,
          bytes,
          run_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const c = await trx
        .insertInto('design_concepts')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: b.company_id,
          brief_id: briefId,
          title: input.title,
          rationale: input.rationale,
          prototype_artifact_id: art.id,
          author_type: 'human',
          author_id: ctx.scope.userId,
          run_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'design_concept.submitted',
        'design_concept',
        c.id,
        { briefId, title: input.title },
        'DesignConceptSubmitted',
      );
      return c.id;
    });
    return this.renderConcept(ctx, conceptId);
  }

  /** Renders a pending concept at both viewports and records screenshots + accessibility results. */
  async renderConcept(ctx: Ctx, conceptId: string) {
    const concept = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const c = await trx
        .selectFrom('design_concepts as c')
        .innerJoin('artifacts as a', 'a.id', 'c.prototype_artifact_id')
        .innerJoin('design_briefs as b', 'b.id', 'c.brief_id')
        .leftJoin('design_system_versions as v', 'v.id', 'b.design_system_version_id')
        .select([
          'c.id',
          'c.company_id',
          'c.render_status',
          'c.brief_id',
          'a.bytes',
          'b.design_system_version_id',
          'v.tokens',
        ])
        .where('c.id', '=', conceptId)
        .executeTakeFirst();
      if (!c) throw notFound();
      return c;
    });
    if (concept.render_status !== 'pending') return this.conceptDetail(ctx.scope, conceptId);
    let results;
    try {
      results = await renderPrototype(concept.bytes.toString('utf8'), {
        tokens: concept.tokens ? cssTokens(concept.tokens) : [],
      });
    } catch {
      await withTenantTx(this.db, ctx.scope, (trx) =>
        trx
          .updateTable('design_concepts')
          .set({ render_status: 'failed' })
          .where('id', '=', conceptId)
          .where('render_status', '=', 'pending')
          .execute(),
      );
      throw new DomainError(
        'validation_failed',
        'The prototype could not be rendered. Check that it is a complete HTML document.',
        { errors: [{ path: 'html', message: 'render failed' }] },
      );
    }
    await withTenantTx(this.db, ctx.scope, async (trx) => {
      // A second renderer may have finished while this process was taking screenshots.
      const pending = await trx
        .selectFrom('design_concepts')
        .select('render_status')
        .where('id', '=', conceptId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (pending.render_status !== 'pending') return;
      for (const r of results) {
        const art = await trx
          .insertInto('artifacts')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: concept.company_id,
            kind: 'screenshot',
            content_type: 'image/png',
            sha256: sha(r.png),
            size_bytes: r.png.byteLength,
            bytes: r.png,
            run_id: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('design_renders')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: concept.company_id,
            concept_id: conceptId,
            viewport: r.viewport,
            width: r.width,
            height: r.height,
            screenshot_artifact_id: art.id,
            a11y_critical: r.critical,
            a11y_serious: r.serious,
            a11y_violations: JSON.stringify(r.violations),
            renderer: RENDERER_ID,
            design_system_version_id: concept.design_system_version_id,
          })
          .execute();
      }
      await trx
        .updateTable('design_concepts')
        .set({ render_status: 'rendered' })
        .where('id', '=', conceptId)
        .execute();
      await this.audit(
        trx,
        ctx,
        'design_concept.rendered',
        'design_concept',
        conceptId,
        {
          viewports: results.map((r) => r.viewport),
          critical: results.reduce((n, r) => n + r.critical, 0),
          serious: results.reduce((n, r) => n + r.serious, 0),
        },
        'DesignConceptRendered',
      );
    });
    return this.conceptDetail(ctx.scope, conceptId);
  }

  private async conceptDetail(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const c = await trx
        .selectFrom('design_concepts')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const renders = await trx
        .selectFrom('design_renders')
        .selectAll()
        .where('concept_id', '=', id)
        .execute();
      return toConcept(c, renders);
    });
  }

  /**
   * Records a human review. Approval requires (DES-007) at least two rendered concepts for the
   * brief, (DES-004) no critical or serious accessibility findings on the approved concept at any
   * viewport, and separation of duties: nobody approves a concept they authored or a brief they
   * wrote. (DES-002) The approver is an owner, an admin or a creative director.
   */
  async review(
    ctx: Ctx,
    briefId: string,
    expectedVersion: number,
    input: In<typeof DesignReviewCreate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const b = await trx
        .selectFrom('design_briefs')
        .selectAll()
        .where('id', '=', briefId)
        .forUpdate()
        .executeTakeFirst();
      if (!b) throw notFound();
      if (b.version !== expectedVersion)
        throw new DomainError(
          'precondition_failed',
          'The brief changed since you loaded it. Reload and retry.',
          { etag: `"${b.version}"` },
        );
      if (b.status === 'approved')
        throw new DomainError('conflict', 'This brief already has an approved design.');
      const concepts = await this.loadConcepts(trx, briefId);
      const concept = concepts.find((c) => c.id === input.conceptId);
      if (!concept)
        throw new DomainError('not_found', 'That concept does not belong to this brief.');
      if (input.decision === 'approved') {
        const rendered = concepts.filter((c) => c.renderStatus === 'rendered');
        if (rendered.length < 2)
          throw new DomainError(
            'conflict',
            'Approval needs at least two rendered concepts to compare (DES-007).',
          );
        if (concept.renderStatus !== 'rendered')
          throw new DomainError('conflict', 'This concept has not been rendered yet.');
        const blocking = concept.renders.reduce((n, r) => n + r.a11yCritical + r.a11ySerious, 0);
        if (blocking > 0)
          throw new DomainError(
            'conflict',
            `This concept has ${blocking} critical or serious accessibility findings. Fix them before approval (DES-004).`,
          );
        if (concept.authorType === 'human' && concept.authorId === ctx.scope.userId)
          throw new DomainError(
            'forbidden',
            'You cannot approve a concept you authored. Ask another reviewer.',
          );
        if (b.created_by === ctx.scope.userId)
          throw new DomainError(
            'forbidden',
            'You cannot approve a design for a brief you wrote. Ask another reviewer.',
          );
        await assertDesignApprover(trx, ctx.scope.userId, 'Approving a design');
      }
      const r = await trx
        .insertInto('design_reviews')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: b.company_id,
          brief_id: briefId,
          concept_id: input.conceptId,
          reviewer_id: ctx.scope.userId,
          decision: input.decision,
          notes: input.notes,
        })
        .returning(['id', 'created_at'])
        .executeTakeFirstOrThrow();
      if (input.decision === 'approved') {
        await trx
          .updateTable('design_briefs')
          .set({ status: 'approved', approved_concept_id: input.conceptId })
          .where('id', '=', briefId)
          .execute();
      }
      await this.audit(
        trx,
        ctx,
        `design_review.${input.decision}`,
        'design_brief',
        briefId,
        { conceptId: input.conceptId, reviewId: r.id },
        'DesignReviewed',
      );
      return {
        id: r.id,
        conceptId: input.conceptId,
        reviewerId: ctx.scope.userId,
        decision: input.decision,
        notes: input.notes,
        createdAt: iso(r.created_at),
      };
    });
  }
}
