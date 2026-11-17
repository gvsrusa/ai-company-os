import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DesignImplReview,
  DesignImplReviewCreate,
  DesignImplReviewDecision,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  withTenantTx,
  type DB as Schema,
  type DesignImplRendersTable,
  type DesignImplReviewsTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { priorIdempotent, runIdempotent } from '../common/idempotency.js';
import { renderPrototype, RENDERER_ID, type RenderResult } from './renderer.js';
import { diffPngs } from './png-diff.js';
import { cssTokens } from './tokens.js';
import { assertDesignApprover } from './roles.js';
import type { Ctx } from './design.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type View = In<typeof DesignImplReview>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const sha = (b: Uint8Array) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const BLOCKING = new Set(['critical', 'serious']);

export function toImplReview(
  r: Selectable<DesignImplReviewsTable>,
  renders: Selectable<DesignImplRendersTable>[],
): View {
  return {
    id: r.id,
    briefId: r.brief_id,
    conceptId: r.concept_id,
    pullRequestId: r.pull_request_id,
    headSha: r.head_sha,
    htmlArtifactId: r.html_artifact_id,
    status: r.status,
    deviationScore: r.deviation_score,
    threshold: r.threshold,
    newBlockingA11y: r.new_blocking_a11y,
    failureReason: r.failure_reason,
    designSystemVersionId: r.design_system_version_id,
    requestedBy: r.requested_by,
    decidedBy: r.decided_by,
    decisionNotes: r.decision_notes,
    decidedAt: r.decided_at?.toISOString() ?? null,
    renders: renders
      .filter((x) => x.review_id === r.id)
      .sort((a, b) => a.viewport.localeCompare(b.viewport))
      .map((x) => ({
        viewport: x.viewport,
        width: x.width,
        height: x.height,
        screenshotArtifactId: x.screenshot_artifact_id,
        conceptScreenshotArtifactId: x.concept_screenshot_artifact_id,
        deviation: x.deviation,
        differingPixels: x.differing_pixels,
        totalPixels: x.total_pixels,
        a11yCritical: x.a11y_critical,
        a11ySerious: x.a11y_serious,
        newBlocking: x.new_blocking,
      })),
    version: r.version,
    createdAt: r.created_at.toISOString(),
  };
}

/** Implementation reviews of one brief, newest first (DES-006/008). */
export async function loadImplReviews(trx: Trx, briefId: string): Promise<View[]> {
  const rows = await trx
    .selectFrom('design_impl_reviews')
    .selectAll()
    .where('brief_id', '=', briefId)
    .orderBy('created_at', 'desc')
    .limit(100)
    .execute();
  const renders = rows.length
    ? await trx
        .selectFrom('design_impl_renders')
        .selectAll()
        .where(
          'review_id',
          'in',
          rows.map((r) => r.id),
        )
        .execute()
    : [];
  return rows.map((r) => toImplReview(r, renders));
}

/**
 * DES-004/006 acceptance gate, shared with the database trigger on tasks (migration 0023): a
 * task is not accepted while an implementation review of one of its pull requests awaits design
 * re-review, or while a rejected deviation has not been superseded by a later rendered review of
 * a different head of the same pull request. Returns the reason, or null.
 */
export async function designAcceptanceBlock(trx: Trx, taskId: string): Promise<string | null> {
  const r = await sql<{
    reason: string | null;
  }>`SELECT design_acceptance_block(${taskId}::uuid) AS reason`.execute(trx);
  return r.rows[0]?.reason ?? null;
}

export async function assertDesignAcceptance(trx: Trx, taskId: string): Promise<void> {
  const reason = await designAcceptanceBlock(trx, taskId);
  if (reason)
    throw new DomainError(
      'conflict',
      `This task cannot be accepted yet: ${reason} (DES-006). A creative director or an owner/admin decides re-reviews; a rejected deviation needs a passing review of a newer pull request head.`,
    );
}

/**
 * A rejected deviation is cleared only by a review of a newer head of the pull request: the same
 * head cannot be resubmitted with different HTML (ADR-0040, attestation limit).
 */
async function assertHeadNotRejected(trx: Trx, pullRequestId: string, headSha: string) {
  const rejected = await trx
    .selectFrom('design_impl_reviews')
    .select('id')
    .where('pull_request_id', '=', pullRequestId)
    .where('head_sha', '=', headSha)
    .where('status', '=', 'deviation_rejected')
    .executeTakeFirst();
  if (rejected)
    throw new DomainError(
      'conflict',
      `The design deviation at this pull request head (${headSha.slice(0, 7)}) was rejected. Push a changed implementation and review the new head.`,
      { implReviewId: rejected.id },
    );
}

/**
 * Implemented-UI review (DES-006, DES-008): the page a pull request implements is rendered by the
 * same contained renderer as concepts (CSP header, offline, bounded evaluation, ADR-0024/T26)
 * with the brief's design tokens, and compared with the approved concept's renders at the same
 * viewports.
 */
@Injectable()
export class ImplReviewService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async create(
    ctx: Ctx,
    briefId: string,
    input: In<typeof DesignImplReviewCreate>,
    idempotencyKey: string | undefined,
    path: string,
  ) {
    const idem = {
      userId: ctx.scope.userId,
      key: idempotencyKey,
      method: 'POST',
      path,
      tenantId: ctx.scope.tenantId,
      body: input,
    };
    // A replay answers from the record without rendering again.
    const prior = await priorIdempotent(this.db, idem);
    if (prior) return prior;
    const plan = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const b = await trx
        .selectFrom('design_briefs')
        .selectAll()
        .where('id', '=', briefId)
        .executeTakeFirst();
      if (!b) throw notFound();
      const pr = await trx
        .selectFrom('pull_requests as p')
        .innerJoin('tasks as t', 't.id', 'p.task_id')
        .select(['p.id', 'p.company_id', 'p.number', 'p.head_sha', 't.design_brief_id'])
        .where('p.id', '=', input.pullRequestId)
        .executeTakeFirst();
      if (!pr || pr.company_id !== b.company_id)
        throw new DomainError('not_found', 'That pull request was not found.');
      if (pr.design_brief_id !== briefId)
        throw new DomainError(
          'conflict',
          'That pull request belongs to a task that does not implement this design brief.',
        );
      if (b.status !== 'approved' || !b.approved_concept_id)
        throw new DomainError(
          'conflict',
          'This brief has no approved design yet; there is nothing to compare with.',
        );
      await assertHeadNotRejected(trx, pr.id, pr.head_sha);
      const conceptRenders = await trx
        .selectFrom('design_renders as r')
        .innerJoin('artifacts as a', 'a.id', 'r.screenshot_artifact_id')
        .select(['r.viewport', 'r.screenshot_artifact_id', 'r.a11y_violations', 'a.bytes'])
        .where('r.concept_id', '=', b.approved_concept_id)
        .execute();
      const dsv = b.design_system_version_id
        ? await trx
            .selectFrom('design_system_versions')
            .select('tokens')
            .where('id', '=', b.design_system_version_id)
            .executeTakeFirstOrThrow()
        : undefined;
      return {
        b,
        conceptId: b.approved_concept_id,
        headSha: pr.head_sha,
        conceptRenders,
        tokens: dsv ? cssTokens(dsv.tokens) : [],
      };
    });

    let results: RenderResult[] | undefined;
    let failure: string | undefined;
    let compared:
      | {
          r: RenderResult;
          concept: (typeof plan.conceptRenders)[number];
          diff: ReturnType<typeof diffPngs>;
          newBlocking: string[];
        }[]
      | undefined;
    try {
      results = await renderPrototype(input.html, { tokens: plan.tokens });
      compared = results.map((r) => {
        const concept = plan.conceptRenders.find((c) => c.viewport === r.viewport);
        if (!concept)
          throw new Error(`the approved concept has no ${r.viewport} render to compare with`);
        const before = new Set(
          concept.a11y_violations.filter((v) => BLOCKING.has(v.impact ?? '')).map((v) => v.id),
        );
        return {
          r,
          concept,
          diff: diffPngs(r.png, concept.bytes),
          newBlocking: r.violations
            .filter((v) => BLOCKING.has(v.impact ?? '') && !before.has(v.id))
            .map((v) => v.id),
        };
      });
    } catch (e) {
      failure = `The implemented page could not be rendered and compared: ${(e as Error).message}`
        .replace(/\s+/g, ' ')
        .slice(0, 500);
      compared = undefined;
    }

    const stored = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      idem,
      async (trx) => {
        // Rendering ran outside the transaction: the brief and the pull request head must still
        // be what was compared.
        const now = await trx
          .selectFrom('design_briefs')
          .select(['status', 'approved_concept_id'])
          .where('id', '=', briefId)
          .executeTakeFirst();
        if (now?.status !== 'approved' || now.approved_concept_id !== plan.conceptId)
          throw new DomainError(
            'conflict',
            'The approved design changed while the page was rendered. Submit the review again.',
          );
        const head = await trx
          .selectFrom('pull_requests')
          .select('head_sha')
          .where('id', '=', input.pullRequestId)
          .executeTakeFirst();
        if (head?.head_sha !== plan.headSha)
          throw new DomainError(
            'conflict',
            'The pull request moved to a new head while the page was rendered. Submit the review again.',
          );
        await assertHeadNotRejected(trx, input.pullRequestId, plan.headSha);
        const art = async (
          kind: 'prototype' | 'screenshot',
          type: 'image/png' | 'text/html; charset=utf-8',
          bytes: Buffer,
        ) =>
          (
            await trx
              .insertInto('artifacts')
              .values({
                tenant_id: ctx.scope.tenantId,
                company_id: plan.b.company_id,
                kind,
                content_type: type,
                sha256: sha(bytes),
                size_bytes: bytes.byteLength,
                bytes,
                run_id: null,
              })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id;
        const htmlId = await art('prototype', 'text/html; charset=utf-8', Buffer.from(input.html));
        const deviation = compared ? Math.max(...compared.map((c) => c.diff.deviation)) : null;
        const newBlocking = compared
          ? compared.reduce((n, c) => n + c.newBlocking.length, 0)
          : null;
        const status =
          deviation === null || newBlocking === null
            ? 'render_failed'
            : deviation > plan.b.deviation_threshold || newBlocking > 0
              ? 're_review_required'
              : 'passed';
        const review = await trx
          .insertInto('design_impl_reviews')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: plan.b.company_id,
            brief_id: briefId,
            concept_id: plan.conceptId,
            pull_request_id: input.pullRequestId,
            html_artifact_id: htmlId,
            design_system_version_id: plan.b.design_system_version_id,
            head_sha: plan.headSha,
            status,
            deviation_score: deviation,
            threshold: plan.b.deviation_threshold,
            new_blocking_a11y: newBlocking,
            failure_reason: failure ?? null,
            renderer: RENDERER_ID,
            requested_by: ctx.scope.userId,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        const renders: Selectable<DesignImplRendersTable>[] = [];
        for (const c of compared ?? []) {
          const shot = await art('screenshot', 'image/png', c.r.png);
          renders.push(
            await trx
              .insertInto('design_impl_renders')
              .values({
                tenant_id: ctx.scope.tenantId,
                company_id: plan.b.company_id,
                review_id: review.id,
                viewport: c.r.viewport,
                width: c.r.width,
                height: c.r.height,
                screenshot_artifact_id: shot,
                concept_screenshot_artifact_id: c.concept.screenshot_artifact_id,
                deviation: c.diff.deviation,
                differing_pixels: c.diff.differingPixels,
                total_pixels: c.diff.totalPixels,
                a11y_critical: c.r.critical,
                a11y_serious: c.r.serious,
                a11y_violations: JSON.stringify(c.r.violations),
                new_blocking: JSON.stringify(c.newBlocking),
              })
              .returningAll()
              .executeTakeFirstOrThrow(),
          );
        }
        await recordChange(trx, {
          tenantId: ctx.scope.tenantId,
          actorId: ctx.scope.userId,
          correlationId: ctx.correlationId,
          action: `design_impl_review.${status}`,
          resourceType: 'design_impl_review',
          resourceId: review.id,
          metadata: {
            briefId,
            conceptId: review.concept_id,
            pullRequestId: input.pullRequestId,
            deviationScore: deviation,
            threshold: review.threshold,
            newBlockingA11y: newBlocking,
          },
          event: {
            type: 'DesignImplReviewed',
            version: 1,
            payload: { id: review.id, briefId, pullRequestId: input.pullRequestId, status },
          },
        });
        return { status: 201, body: toImplReview(review, renders) };
      },
    );
    return stored;
  }

  /** A human design re-review approves or rejects a material deviation (DES-006). */
  async decide(
    ctx: Ctx,
    id: string,
    expectedVersion: number,
    input: In<typeof DesignImplReviewDecision>,
  ): Promise<View> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('design_impl_reviews')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.version !== expectedVersion)
        throw new DomainError(
          'precondition_failed',
          'The review changed since you loaded it. Reload and retry.',
          { etag: `"${r.version}"` },
        );
      if (r.status !== 're_review_required')
        throw new DomainError('conflict', 'This implementation review is not awaiting re-review.');
      if (r.requested_by === ctx.scope.userId)
        throw new DomainError(
          'forbidden',
          'You requested this implementation review; another person must decide it.',
        );
      await assertDesignApprover(trx, ctx.scope.userId, 'Deciding a design re-review');
      const status = input.decision === 'approved' ? 'deviation_approved' : 'deviation_rejected';
      const row = await trx
        .updateTable('design_impl_reviews')
        .set({
          status,
          decided_by: ctx.scope.userId,
          decision_notes: input.notes,
          decided_at: new Date(),
        })
        .where('id', '=', id)
        .where('version', '=', expectedVersion)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new DomainError('precondition_failed', 'The review changed. Reload.');
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: `design_impl_review.${status}`,
        resourceType: 'design_impl_review',
        resourceId: id,
        metadata: { briefId: r.brief_id, pullRequestId: r.pull_request_id, notes: input.notes },
        event: {
          type: 'DesignImplReReviewed',
          version: 1,
          payload: { id, briefId: r.brief_id, status },
        },
      });
      const renders = await trx
        .selectFrom('design_impl_renders')
        .selectAll()
        .where('review_id', '=', id)
        .execute();
      return toImplReview(row, renders);
    });
  }

  async get(scope: TenantScope, id: string): Promise<View> {
    return withTenantTx(this.db, scope, async (trx) => {
      const r = await trx
        .selectFrom('design_impl_reviews')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      const renders = await trx
        .selectFrom('design_impl_renders')
        .selectAll()
        .where('review_id', '=', id)
        .execute();
      return toImplReview(r, renders);
    });
  }
}
