import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  ReviewAnswerRead,
  ReviewQuestion,
  ReviewQuestionAnswer,
  ReviewQuestionCreate,
  ReviewQuestionList,
  ReviewQuestionRedirect,
  ReviewQuestionReturn,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, type Role } from '@aicos/domain';
import {
  isCheckViolation,
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type TaskReviewQuestionsTable,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { reviewBasis } from '../common/review-authority.js';
import { REVIEW_TEAMMATE_ROLES, reviewQuestionStranded } from '../operations/review-questions.js';
import type { Ctx } from './work.service.js';

type Trx = Transaction<Schema>;
type Row = Selectable<TaskReviewQuestionsTable>;
type View = z.infer<typeof ReviewQuestion>;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
/** ADR-0178: the teammate returned the question to its reviewer; it is not answered now. */
const returnedError = () =>
  new DomainError(
    'review_question_returned',
    'This question was returned to the reviewer to ask someone else. Nothing was recorded.',
  );
const iso = (d: Date | null) => (d ? d.toISOString() : null);
/** Roles that may be asked (and answer): people who write work, never an auditor. */
const TEAMMATE_ROLES = REVIEW_TEAMMATE_ROLES;

const CLOSED: Record<Exclude<Row['status'], 'open'>, string> = {
  answered: 'This question was already answered.',
  withdrawn: 'The reviewer withdrew this question.',
  ended: 'The review this question was asked in has ended or changed hands.',
};

/**
 * ADR-0163: "Ask about this evidence". The task's named reviewer (still eligible, the task in
 * review) asks one teammate about one cited record of the task; the teammate answers once while
 * that review is open; the reviewer may withdraw it. The database binds each question to the
 * review it was asked in and ends it when that review ends or changes hands (migration 0146), so
 * a later review never revives it. Nothing here decides a review: acceptance and rework keep the
 * existing reviewer rule. Question and answer text stay out of events and audit metadata.
 */
@Injectable()
export class ReviewQuestionsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  /**
   * The task in its current review, and whether `userId` is its named, eligible reviewer. With
   * `lock`, the task row is held for the rest of the transaction (ADR-0168), so a transition or
   * reviewer change waits until a question compared against this review is recorded.
   */
  private async review(trx: Trx, taskId: string, userId: string, lock = false) {
    const base = trx
      .selectFrom('tasks as t')
      .select([
        't.id',
        't.company_id',
        't.state',
        't.reviewer_user_id',
        reviewBasis('t', userId).as('basis'),
        sql<string | null>`task_review_transition(t.tenant_id, t.id)`.as('review_transition_id'),
      ])
      .where('t.id', '=', taskId);
    const t = await (lock ? base.forUpdate() : base).executeTakeFirst();
    if (!t) throw notFound();
    const transition = t.state === 'in_review' ? t.review_transition_id : null;
    return { t, transition, named: t.basis === 'named_reviewer' && transition !== null };
  }

  private async view(trx: Trx, rows: Row[], current: string | null): Promise<View[]> {
    // ADR-0172: who asked each question again of someone else, and whether the teammate of an
    // open question of the current review can still answer it.
    const rowIds = rows.map((r) => r.id);
    const successors = new Map(
      rowIds.length
        ? (
            await trx
              .selectFrom('task_review_questions')
              .select(['id', 'replaces_question_id'])
              .where('replaces_question_id', 'in', rowIds)
              .execute()
          ).flatMap((x) =>
            x.replaces_question_id ? [[x.replaces_question_id, x.id] as const] : [],
          )
        : [],
    );
    const live = rows.filter(
      (r) => r.status === 'open' && current !== null && r.review_transition_id === current,
    );
    const assignees = [...new Set(live.map((r) => r.assignee_user_id))];
    const members = new Map(
      assignees.length
        ? (
            await trx
              .selectFrom('memberships')
              .select(['user_id', 'role', 'state'])
              .where('user_id', 'in', assignees)
              .execute()
          ).map((m) => [m.user_id, m])
        : [],
    );
    const ids = [...new Set(rows.flatMap((r) => (r.evidence_id ? [r.evidence_id] : [])))];
    const types = new Map(
      ids.length
        ? (
            await trx
              .selectFrom('evidence_records')
              .select(['id', 'evidence_type'])
              .where('id', 'in', ids)
              .execute()
          ).map((e) => [e.id, e.evidence_type])
        : [],
    );
    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      reviewTransitionId: r.review_transition_id,
      reviewerUserId: r.reviewer_user_id,
      assigneeUserId: r.assignee_user_id,
      cited: r.run_id
        ? { type: 'run' as const, id: r.run_id }
        : {
            type: 'evidence' as const,
            id: r.evidence_id ?? '',
            evidenceType: types.get(r.evidence_id ?? '') ?? 'evidence',
          },
      question: r.question,
      status: r.status,
      answer: r.answer,
      answeredAt: iso(r.answered_at),
      endReason: r.end_reason,
      endedAt: iso(r.ended_at),
      createdAt: r.created_at.toISOString(),
      current: current !== null && r.review_transition_id === current,
      stranded:
        r.status === 'open' && current !== null && r.review_transition_id === current
          ? reviewQuestionStranded(members.get(r.assignee_user_id))
          : null,
      replacesQuestionId: r.replaces_question_id,
      replacedByQuestionId: successors.get(r.id) ?? null,
      returned:
        r.return_reason !== null && r.returned_at
          ? { reason: r.return_reason, returnedAt: r.returned_at.toISOString() }
          : null,
    }));
  }

  async list(ctx: Ctx, role: Role, taskId: string): Promise<z.infer<typeof ReviewQuestionList>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const { transition, named } = await this.review(trx, taskId, ctx.scope.userId);
      const rows = await trx
        .selectFrom('task_review_questions')
        .selectAll()
        .where('task_id', '=', taskId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      const items = await this.view(trx, rows, transition);
      return {
        reviewTransitionId: transition,
        mayAsk: named && can(role, 'task.review'),
        items,
      };
    });
  }

  async ask(
    ctx: Ctx,
    role: Role,
    taskId: string,
    input: z.infer<typeof ReviewQuestionCreate>,
  ): Promise<View> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const me = ctx.scope.userId;
      if (!can(role, 'task.review'))
        throw new DomainError(
          'forbidden',
          'Only the named reviewer of a task in review asks a teammate about its evidence.',
        );
      // ADR-0168: under the task lock, the form's review must still be the review the task is in:
      // a form opened in an earlier review (even one with the same reviewer) records nothing.
      const { t, transition, named } = await this.review(trx, taskId, me, true);
      if (input.reviewTransitionId !== transition)
        throw new DomainError(
          'review_changed',
          transition === null
            ? 'The review this question was written in has ended. Nothing was sent.'
            : 'The task entered a new review since this form was opened. Reload the task to ask in the current review; nothing was sent.',
        );
      if (!named || !transition)
        throw new DomainError(
          'forbidden',
          'Only the named reviewer of a task in review asks a teammate about its evidence.',
        );
      const ineligible = (detail: string) =>
        new DomainError('review_teammate_ineligible', detail, {
          errors: [{ path: 'assigneeUserId', message: detail }],
        });
      if (input.assigneeUserId === me) throw ineligible('Ask a teammate other than yourself.');
      const m = await trx
        .selectFrom('memberships')
        .select(['role', 'state'])
        .where('user_id', '=', input.assigneeUserId)
        .executeTakeFirst();
      if (m?.state !== 'active' || !TEAMMATE_ROLES.includes(m.role))
        throw ineligible(
          'Only an active owner, admin or member of this organization can be asked about evidence.',
        );
      // The cited record must be the task's own (re-checked by the database on insert).
      if (input.runId) {
        const run = await trx
          .selectFrom('agent_runs')
          .select('id')
          .where('id', '=', input.runId)
          .where('task_id', '=', taskId)
          .executeTakeFirst();
        if (!run)
          throw new DomainError('not_found', 'The cited run is not a run of this task.', {
            errors: [{ path: 'runId', message: 'Not a run of this task.' }],
          });
      }
      if (input.evidenceId) {
        const e = await trx
          .selectFrom('evidence_records as e')
          .select('e.id')
          .where('e.id', '=', input.evidenceId)
          .where((eb) =>
            eb.or([
              eb.and([eb('e.subject_type', '=', 'task'), eb('e.subject_id', '=', taskId)]),
              eb.and([
                eb('e.subject_type', '=', 'run'),
                eb(
                  'e.subject_id',
                  'in',
                  eb.selectFrom('agent_runs').select('id').where('task_id', '=', taskId),
                ),
              ]),
              eb.and([
                eb('e.subject_type', '=', 'pull_request'),
                eb(
                  'e.subject_id',
                  'in',
                  eb.selectFrom('pull_requests').select('id').where('task_id', '=', taskId),
                ),
              ]),
            ]),
          )
          .executeTakeFirst();
        if (!e)
          throw new DomainError(
            'not_found',
            'Cited evidence must be recorded for this task, its runs or its pull requests.',
            {
              errors: [
                {
                  path: 'evidenceId',
                  message: 'Not evidence of this task, its runs or its pull requests.',
                },
              ],
            },
          );
      }
      let row: Row;
      try {
        row = await trx
          .insertInto('task_review_questions')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: t.company_id,
            task_id: taskId,
            review_transition_id: transition,
            reviewer_user_id: me,
            assignee_user_id: input.assigneeUserId,
            run_id: input.runId ?? null,
            evidence_id: input.evidenceId ?? null,
            question: input.question,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      } catch (e) {
        if (isUniqueViolation(e))
          throw new DomainError(
            'conflict',
            'This teammate already has an open question about that record in this review.',
          );
        // The database re-checks the review, the reviewer, the teammate and the citation.
        if (isCheckViolation(e))
          throw new DomainError(
            'precondition_failed',
            'The review or the teammate changed while you asked. Reload the task; nothing was recorded.',
          );
        throw e;
      }
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: me,
        correlationId: ctx.correlationId,
        action: 'task.review_question_asked',
        resourceType: 'task',
        resourceId: taskId,
        // ADR-0163: the question text stays out of audit metadata and events.
        metadata: {
          questionId: row.id,
          reviewTransitionId: transition,
          assigneeUserId: input.assigneeUserId,
          runId: row.run_id,
          evidenceId: row.evidence_id,
        },
        event: {
          type: 'TaskReviewQuestionAsked',
          version: 1,
          payload: { id: row.id, taskId, assigneeUserId: input.assigneeUserId },
        },
      });
      return (await this.view(trx, [row], transition))[0] as View;
    });
  }

  /** The question as the caller may change it now: theirs to answer or withdraw, and open. */
  private async open(trx: Trx, questionId: string): Promise<Row> {
    const q = await trx
      .selectFrom('task_review_questions')
      .selectAll()
      .where('id', '=', questionId)
      .executeTakeFirst();
    if (!q) throw notFound();
    if (q.status !== 'open') throw new DomainError('review_question_closed', CLOSED[q.status]);
    return q;
  }

  async answer(
    ctx: Ctx,
    role: Role,
    questionId: string,
    input: z.infer<typeof ReviewQuestionAnswer>,
  ): Promise<View> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const me = ctx.scope.userId;
      const q = await this.open(trx, questionId);
      if (q.assignee_user_id !== me || !can(role, 'task.write'))
        throw new DomainError(
          'forbidden',
          'Only the teammate who was asked answers this question.',
        );
      if (q.return_reason !== null) throw returnedError();
      const updated = await this.close(trx, q, { status: 'answered', answer: input.answer });
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: me,
        correlationId: ctx.correlationId,
        action: 'task.review_question_answered',
        resourceType: 'task',
        resourceId: q.task_id,
        metadata: { questionId: q.id, reviewTransitionId: q.review_transition_id },
        event: {
          type: 'TaskReviewQuestionAnswered',
          version: 1,
          payload: { id: q.id, taskId: q.task_id, reviewerUserId: q.reviewer_user_id },
        },
      });
      return (await this.view(trx, [updated], q.review_transition_id))[0] as View;
    });
  }

  async withdraw(ctx: Ctx, questionId: string): Promise<View> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const me = ctx.scope.userId;
      const q = await this.open(trx, questionId);
      if (q.reviewer_user_id !== me)
        throw new DomainError('forbidden', 'Only the reviewer who asked withdraws this question.');
      const updated = await this.close(trx, q, { status: 'withdrawn' });
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: me,
        correlationId: ctx.correlationId,
        action: 'task.review_question_withdrawn',
        resourceType: 'task',
        resourceId: q.task_id,
        metadata: { questionId: q.id, reviewTransitionId: q.review_transition_id },
        event: {
          type: 'TaskReviewQuestionWithdrawn',
          version: 1,
          payload: { id: q.id, taskId: q.task_id, assigneeUserId: q.assignee_user_id },
        },
      });
      const { transition } = await this.review(trx, q.task_id, me);
      return (await this.view(trx, [updated], transition))[0] as View;
    });
  }

  /**
   * ADR-0172: "Ask someone else". The question's teammate can no longer answer it; its reviewer
   * withdraws it and asks the same text about the same record of another teammate, in one
   * transaction under the task lock and the question's row lock: the review the form was opened
   * in, the reviewer, the question (still open, still stranded) and the new teammate are all
   * rechecked here and again by the database. A refusal (including a duplicate open question for
   * that teammate and record) rolls back the withdrawal with it, so the original stays open. The
   * successor is a new question (a new id: a fresh notification episode); the original keeps its
   * teammate, text and history.
   */
  async redirect(
    ctx: Ctx,
    role: Role,
    questionId: string,
    input: z.infer<typeof ReviewQuestionRedirect>,
  ): Promise<View> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const me = ctx.scope.userId;
      const forbidden = () =>
        new DomainError('forbidden', 'Only the reviewer who asked asks someone else instead.');
      if (!can(role, 'task.review')) throw forbidden();
      const found = await trx
        .selectFrom('task_review_questions')
        .select(['task_id', 'reviewer_user_id'])
        .where('id', '=', questionId)
        .executeTakeFirst();
      if (!found) throw notFound();
      if (found.reviewer_user_id !== me) throw forbidden();
      // The task first (the order `ask` and task transitions take), then the question itself.
      const { t, transition, named } = await this.review(trx, found.task_id, me, true);
      const q = await trx
        .selectFrom('task_review_questions')
        .selectAll()
        .where('id', '=', questionId)
        .forUpdate()
        .executeTakeFirst();
      if (!q) throw notFound();
      if (input.reviewTransitionId !== transition)
        throw new DomainError(
          'review_changed',
          transition === null
            ? 'The review this question was asked in has ended. Nothing was changed.'
            : 'The task entered a new review since this form was opened. Reload the task; nothing was changed.',
        );
      if (q.status !== 'open') throw new DomainError('review_question_closed', CLOSED[q.status]);
      if (!named || q.review_transition_id !== transition) throw forbidden();
      const member = (userId: string) =>
        trx
          .selectFrom('memberships')
          .select(['role', 'state'])
          .where('user_id', '=', userId)
          .executeTakeFirst();
      // ADR-0178: or its teammate returned it as the wrong person to ask.
      if (q.return_reason === null && !reviewQuestionStranded(await member(q.assignee_user_id)))
        throw new DomainError(
          'review_question_not_stranded',
          'The teammate asked can still answer this question and has not returned it. Withdraw it first if you want someone else; nothing was changed.',
        );
      const ineligible = (detail: string) =>
        new DomainError('review_teammate_ineligible', detail, {
          errors: [{ path: 'assigneeUserId', message: detail }],
        });
      if (input.assigneeUserId === me) throw ineligible('Ask a teammate other than yourself.');
      if (input.assigneeUserId === q.assignee_user_id)
        throw ineligible(
          q.return_reason === null
            ? 'Choose someone other than the teammate who can no longer answer.'
            : 'Choose someone other than the teammate who returned this question.',
        );
      const m = await member(input.assigneeUserId);
      if (m?.state !== 'active' || !TEAMMATE_ROLES.includes(m.role))
        throw ineligible(
          'Only an active owner, admin or member of this organization can be asked about evidence.',
        );
      await this.close(trx, q, { status: 'withdrawn' });
      let row: Row;
      try {
        row = await trx
          .insertInto('task_review_questions')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: t.company_id,
            task_id: q.task_id,
            review_transition_id: q.review_transition_id,
            reviewer_user_id: me,
            assignee_user_id: input.assigneeUserId,
            run_id: q.run_id,
            evidence_id: q.evidence_id,
            question: q.question,
            replaces_question_id: q.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      } catch (e) {
        // Thrown inside the transaction: the withdrawal above rolls back with it.
        if (isUniqueViolation(e))
          throw new DomainError(
            'conflict',
            'This teammate already has an open question about that record in this review. Nothing was changed.',
          );
        if (isCheckViolation(e))
          throw new DomainError(
            'precondition_failed',
            'The review or the teammate changed while you asked. Reload the task; nothing was changed.',
          );
        throw e;
      }
      // ADR-0163: the question text stays out of audit metadata and events.
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: me,
        correlationId: ctx.correlationId,
        action: 'task.review_question_redirected',
        resourceType: 'task',
        resourceId: q.task_id,
        metadata: {
          questionId: q.id,
          successorId: row.id,
          reviewTransitionId: q.review_transition_id,
          fromUserId: q.assignee_user_id,
          toUserId: input.assigneeUserId,
        },
        event: {
          type: 'TaskReviewQuestionWithdrawn',
          version: 1,
          payload: { id: q.id, taskId: q.task_id, assigneeUserId: q.assignee_user_id },
        },
      });
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: me,
        correlationId: ctx.correlationId,
        action: 'task.review_question_asked',
        resourceType: 'task',
        resourceId: q.task_id,
        metadata: {
          questionId: row.id,
          replacesQuestionId: q.id,
          reviewTransitionId: q.review_transition_id,
          assigneeUserId: input.assigneeUserId,
          runId: row.run_id,
          evidenceId: row.evidence_id,
        },
        event: {
          type: 'TaskReviewQuestionAsked',
          version: 1,
          payload: { id: row.id, taskId: q.task_id, assigneeUserId: input.assigneeUserId },
        },
      });
      return (await this.view(trx, [row], transition))[0] as View;
    });
  }

  /**
   * ADR-0178: "Return to reviewer". The teammate asked an open question of the review the task is
   * in now says they are the wrong person to answer it, with a short reason, once. Under the task
   * lock, then the question's (the order `ask`, `redirect` and task transitions take): the review
   * the form was opened in, the assignee, the question (still open, not yet returned) are rechecked
   * here and again by the database. The question stays open, so it still ends with its review,
   * but it is no longer answered and leaves the teammate's My Work; its reviewer sees it on the
   * review's row and may ask the same question of someone else (`redirect`). The reason stays on
   * the question: never in events or audit metadata.
   */
  async returnToReviewer(
    ctx: Ctx,
    role: Role,
    questionId: string,
    input: z.infer<typeof ReviewQuestionReturn>,
  ): Promise<View> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const me = ctx.scope.userId;
      const forbidden = () =>
        new DomainError(
          'forbidden',
          'Only the teammate who was asked returns this question to its reviewer.',
        );
      if (!can(role, 'task.write')) throw forbidden();
      const found = await trx
        .selectFrom('task_review_questions')
        .select(['task_id', 'assignee_user_id'])
        .where('id', '=', questionId)
        .executeTakeFirst();
      if (!found) throw notFound();
      if (found.assignee_user_id !== me) throw forbidden();
      const { transition } = await this.review(trx, found.task_id, me, true);
      const q = await trx
        .selectFrom('task_review_questions')
        .selectAll()
        .where('id', '=', questionId)
        .forUpdate()
        .executeTakeFirst();
      if (!q) throw notFound();
      if (input.reviewTransitionId !== transition)
        throw new DomainError(
          'review_changed',
          transition === null
            ? 'The review this question was asked in has ended. Nothing was changed.'
            : 'The task entered a new review since this form was opened. Reload the task; nothing was changed.',
        );
      if (q.status !== 'open') throw new DomainError('review_question_closed', CLOSED[q.status]);
      if (q.review_transition_id !== transition)
        throw new DomainError('review_question_closed', CLOSED.ended);
      if (q.return_reason !== null)
        throw new DomainError(
          'review_question_returned',
          'You already returned this question to the reviewer.',
        );
      let row: Row | undefined;
      try {
        row = await trx
          .updateTable('task_review_questions')
          .set({ return_reason: input.reason })
          .where('id', '=', q.id)
          .where('status', '=', 'open')
          .where('return_reason', 'is', null)
          .returningAll()
          .executeTakeFirst();
      } catch (e) {
        if (isCheckViolation(e)) throw new DomainError('review_question_closed', CLOSED.ended);
        throw e;
      }
      if (!row) throw new DomainError('review_question_closed', CLOSED.ended);
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: me,
        correlationId: ctx.correlationId,
        action: 'task.review_question_returned',
        resourceType: 'task',
        resourceId: q.task_id,
        // ADR-0178: the reason, like the question text, stays out of audit metadata and events.
        metadata: { questionId: q.id, reviewTransitionId: q.review_transition_id },
        event: {
          type: 'TaskReviewQuestionReturned',
          version: 1,
          payload: { id: q.id, taskId: q.task_id, reviewerUserId: q.reviewer_user_id },
        },
      });
      return (await this.view(trx, [row], transition))[0] as View;
    });
  }

  /**
   * ADR-0172: the reviewer who asked marks the answer seen, for themselves only, while it is
   * still an answer of the review the task is in with them as its named, eligible reviewer. A
   * repeat (another tab) records nothing new and returns the first time.
   */
  async markAnswerSeen(
    ctx: Ctx,
    role: Role,
    questionId: string,
  ): Promise<z.infer<typeof ReviewAnswerRead>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const me = ctx.scope.userId;
      const forbidden = () =>
        new DomainError('forbidden', 'Only the reviewer who asked marks its answer seen.');
      if (!can(role, 'task.review')) throw forbidden();
      const q = await trx
        .selectFrom('task_review_questions')
        .selectAll()
        .where('id', '=', questionId)
        .executeTakeFirst();
      if (!q) throw notFound();
      if (q.reviewer_user_id !== me) throw forbidden();
      if (q.status === 'open')
        throw new DomainError('conflict', 'This question has not been answered yet.');
      if (q.status !== 'answered')
        throw new DomainError('review_question_closed', CLOSED[q.status]);
      const { transition, named } = await this.review(trx, q.task_id, me);
      if (!named || transition !== q.review_transition_id)
        throw new DomainError(
          'review_question_closed',
          'The review this answer belongs to has ended or changed hands. Nothing was marked.',
        );
      try {
        await trx
          .insertInto('task_review_answer_reads')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: q.company_id,
            task_id: q.task_id,
            question_id: q.id,
            user_id: me,
          })
          .onConflict((oc) => oc.columns(['tenant_id', 'question_id', 'user_id']).doNothing())
          .execute();
      } catch (e) {
        if (isCheckViolation(e)) throw new DomainError('review_question_closed', CLOSED.ended);
        throw e;
      }
      const read = await trx
        .selectFrom('task_review_answer_reads')
        .select('seen_at')
        .where('question_id', '=', q.id)
        .where('user_id', '=', me)
        .executeTakeFirstOrThrow();
      return { questionId: q.id, seenAt: read.seen_at.toISOString() };
    });
  }

  /**
   * One final change, only while still open: a concurrent answer, withdrawal or end of the review
   * leaves nothing to update (the database re-checks that the review is still the one asked in).
   */
  private async close(
    trx: Trx,
    q: Row,
    set: { status: 'answered'; answer: string } | { status: 'withdrawn' },
  ): Promise<Row> {
    let row: Row | undefined;
    try {
      row = await trx
        .updateTable('task_review_questions')
        .set(set)
        .where('id', '=', q.id)
        .where('status', '=', 'open')
        // ADR-0178: a question returned meanwhile is not answered (the database re-checks it).
        .$if(set.status === 'answered', (u) => u.where('return_reason', 'is', null))
        .returningAll()
        .executeTakeFirst();
    } catch (e) {
      if (isCheckViolation(e)) throw new DomainError('review_question_closed', CLOSED.ended);
      throw e;
    }
    if (row) return row;
    const now = await trx
      .selectFrom('task_review_questions')
      .select(['status', 'return_reason'])
      .where('id', '=', q.id)
      .executeTakeFirst();
    if (set.status === 'answered' && now?.status === 'open' && now.return_reason !== null)
      throw returnedError();
    throw new DomainError(
      'review_question_closed',
      now && now.status !== 'open' ? CLOSED[now.status] : CLOSED.ended,
    );
  }
}
