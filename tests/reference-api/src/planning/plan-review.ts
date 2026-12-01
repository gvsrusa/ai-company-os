import { sql, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { PlanReview, PlanReviewAnswer, PlanReviewHandoff } from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, type Role } from '@aicos/domain';
import {
  isCheckViolation,
  isUniqueViolation,
  type DB as Schema,
  type PlanDraftsTable,
} from '@aicos/database';
import { recordChange } from '../audit/record.js';
import { creatorMayApply, currentReviewRoute, memberNames } from '../operations/plan-ready.js';
import type { Ctx } from './planning.service.js';

type Trx = Transaction<Schema>;
type Draft = Selectable<PlanDraftsTable>;
type View = z.infer<typeof PlanReview>;

/** The event a handoff announces; the worker plans the recipient's push from it (ADR-0139). */
export const PLAN_REVIEW_HANDED_OFF = 'PlanReviewHandedOff';

const isManager = (role: Role) => role === 'owner' || role === 'admin';

/**
 * ADR-0139: who a ready plan's queue item waits for now, how it got there, whether the caller may
 * hand it off, and to whom. Read under the caller's RLS; changes nothing.
 */
export async function reviewView(trx: Trx, userId: string, role: Role, d: Draft): Promise<View> {
  const route = await currentReviewRoute(trx, d);
  const a = route.assignment;
  const eligible = await sql<{ user_id: string; display_name: string }>`
    SELECT user_id, display_name FROM auth.tenant_members()
     WHERE state = 'active' AND role IN ('owner','admin','member')
     ORDER BY display_name, user_id`.execute(trx);
  const asked = await questions(trx, d.id);
  const answered = a ? asked.find((q) => q.revision === a.revision)?.answer_id != null : false;
  // ADR-0153: "Answer and return" for the teammate holding a question that is not answered yet.
  const ready = d.status === 'ready';
  const mayAnswer =
    ready &&
    can(role, 'task.write') &&
    route.routing === 'assignee' &&
    route.userId === userId &&
    a !== null &&
    a.note !== null &&
    !answered;
  const returnTo = mayAnswer && a ? returnTarget(a, userId) : null;
  const names = await memberNames(
    trx,
    [
      route.userId,
      a?.assignee_id,
      a?.previous_assignee_id,
      a?.assigned_by,
      ...asked.flatMap((q) => [q.assigned_by, q.assignee_id, q.answered_by, q.returned_to]),
    ].filter((x): x is string => typeof x === 'string'),
  );
  const person = (id: string) => ({ userId: id, displayName: names.get(id) ?? 'A former member' });
  return {
    draftId: d.id,
    draftVersion: d.version,
    status: d.status,
    revision: a?.revision ?? 0,
    recipient: route.userId ? person(route.userId) : null,
    routing: route.routing,
    fallback: route.fallback,
    assignment: a
      ? {
          id: a.id,
          revision: a.revision,
          draftVersion: a.draft_version,
          assignee: person(a.assignee_id),
          previous: a.previous_assignee_id ? person(a.previous_assignee_id) : null,
          assignedBy: person(a.assigned_by),
          createdAt: a.created_at.toISOString(),
          note: a.note,
        }
      : null,
    mayHandOff: ready && can(role, 'task.write') && (route.userId === userId || isManager(role)),
    candidates: ready
      ? eligible.rows
          .filter((r) => r.user_id !== route.userId)
          .map((r) => ({ userId: r.user_id, displayName: r.display_name }))
      : [],
    answerReturn: mayAnswer
      ? {
          returnTo: returnTo ? person(returnTo) : null,
          returnToEligible: returnTo !== null && (await mayReceive(trx, returnTo)),
        }
      : null,
    exchanges: asked.map((q) => ({
      assignmentId: q.id,
      revision: q.revision,
      question: q.note,
      askedBy: person(q.assigned_by),
      askedOf: person(q.assignee_id),
      askedAt: q.created_at.toISOString(),
      askedAtVersion: q.draft_version,
      answer:
        q.answer_id !== null &&
        q.answer !== null &&
        q.answered_by !== null &&
        q.answered_at !== null &&
        q.reviewed_version !== null &&
        q.returned_to !== null
          ? {
              text: q.answer,
              answeredBy: person(q.answered_by),
              answeredAt: q.answered_at.toISOString(),
              reviewedVersion: q.reviewed_version,
              returnedTo: person(q.returned_to),
            }
          : null,
    })),
  };
}

/** ADR-0153: the most questions (and answers) a review view lists; newest first. */
const MAX_EXCHANGES = 50;

/**
 * ADR-0153: every handoff of this draft that carried a question, newest first, with its answer
 * and the teammate the answer returned the plan to. Immutable rows, read under the caller's RLS.
 */
async function questions(trx: Trx, draftId: string) {
  return trx
    .selectFrom('plan_review_assignments as q')
    .leftJoin('plan_review_answers as x', (j) =>
      j
        .onRef('x.tenant_id', '=', 'q.tenant_id')
        .onRef('x.draft_id', '=', 'q.draft_id')
        .onRef('x.question_revision', '=', 'q.revision'),
    )
    .leftJoin('plan_review_assignments as r', (j) =>
      j
        .onRef('r.tenant_id', '=', 'x.tenant_id')
        .onRef('r.draft_id', '=', 'x.draft_id')
        .onRef('r.revision', '=', 'x.return_revision'),
    )
    .select([
      'q.id',
      'q.revision',
      'q.draft_version',
      'q.assigned_by',
      'q.assignee_id',
      'q.created_at',
      'x.id as answer_id',
      'x.answer',
      'x.answered_by',
      'x.created_at as answered_at',
      'x.draft_version as reviewed_version',
      'r.assignee_id as returned_to',
    ])
    .select(sql<string>`q.note`.as('note'))
    .where('q.draft_id', '=', draftId)
    .where('q.note', 'is not', null)
    .orderBy('q.revision', 'desc')
    .limit(MAX_EXCHANGES)
    .execute();
}

/**
 * ADR-0153: who an answer returns the plan to: the reviewer it was handed from, or (when it was
 * with owners and admins) the person who asked. Null when that is the answering teammate.
 */
function returnTarget(
  a: { previous_assignee_id: string | null; assigned_by: string },
  me: string,
): string | null {
  const to = a.previous_assignee_id ?? a.assigned_by;
  return to === me ? null : to;
}

/** Whether a member may receive a plan review now: active, with a role that may apply plans. */
async function mayReceive(trx: Trx, userId: string): Promise<boolean> {
  const m = await trx
    .selectFrom('memberships')
    .select(['role', 'state'])
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return creatorMayApply({ role: m?.role ?? null, state: m?.state ?? null });
}

/**
 * ADR-0139: hand a ready plan's review to a teammate, bound to the draft version (If-Match) and
 * the assignment revision the caller saw. The draft row is locked, so a handoff serializes with
 * an apply, an edit and another handoff of the same draft. Its current recipient may hand it
 * on, and an owner or admin always may (that is how a plan with an ineligible recipient is
 * recovered). The recipient must be an active member here whose role may apply plans, other than
 * the person it waits for now. One immutable row records actor, recipient, previous recipient,
 * draft version and revision; authorship and apply permission do not change, and nothing starts.
 */
export async function handOffReview(
  trx: Trx,
  ctx: Ctx,
  role: Role,
  draftId: string,
  expected: number,
  input: z.infer<typeof PlanReviewHandoff>,
): Promise<View> {
  const d = await trx
    .selectFrom('plan_drafts')
    .selectAll()
    .where('id', '=', draftId)
    .forUpdate()
    .executeTakeFirst();
  if (!d) throw new DomainError('not_found', 'The requested resource was not found.');
  if (d.status !== 'ready')
    throw new DomainError(
      'conflict',
      `Only a ready plan can be handed off for review; this one is ${d.status}.`,
    );
  if (d.version !== expected)
    throw new DomainError(
      'precondition_failed',
      `This plan changed since you opened it (version ${expected}, now ${d.version}). Review it again before handing it off.`,
      { etag: `"${d.version}"` },
    );
  const route = await currentReviewRoute(trx, d);
  const revision = route.assignment?.revision ?? 0;
  if (revision !== input.expectedRevision)
    throw new DomainError(
      'precondition_failed',
      'This plan was handed off since you opened it. Reload to see who it waits for now.',
      { revision },
    );
  const me = ctx.scope.userId;
  if (!(route.userId === me || isManager(role)))
    throw new DomainError(
      'forbidden',
      'Only the person this plan waits for hands it off; owners and admins may hand off any ready plan.',
    );
  const ineligible = (detail: string) =>
    new DomainError('plan_reviewer_ineligible', detail, {
      errors: [{ path: 'assigneeId', message: detail }],
    });
  if (input.assigneeId === route.userId)
    throw ineligible('This plan already waits for that teammate.');
  const m = await trx
    .selectFrom('memberships')
    .select(['role', 'state'])
    .where('user_id', '=', input.assigneeId)
    .executeTakeFirst();
  if (!creatorMayApply({ role: m?.role ?? null, state: m?.state ?? null }))
    throw ineligible(
      'A plan can only be handed to an active member of this organization who may apply plans.',
    );
  let id: string;
  try {
    const row = await trx
      .insertInto('plan_review_assignments')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: d.company_id,
        draft_id: d.id,
        draft_version: d.version,
        revision: revision + 1,
        assignee_id: input.assigneeId,
        previous_assignee_id: route.userId,
        assigned_by: me,
        // ADR-0148: the reviewer's question, plain text, on this handoff's own row.
        note: input.note ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    id = row.id;
  } catch (e) {
    if (isUniqueViolation(e))
      throw new DomainError(
        'precondition_failed',
        'This plan was handed off at the same time. Reload to see who it waits for now.',
      );
    // The database re-checks the draft and the recipient's membership on insert.
    if (isCheckViolation(e))
      throw ineligible(
        'A plan can only be handed to an active member of this organization who may apply plans.',
      );
    throw e;
  }
  await recordChange(trx, {
    tenantId: ctx.scope.tenantId,
    actorId: me,
    correlationId: ctx.correlationId,
    action: 'plan_draft.review_handed_off',
    resourceType: 'plan_draft',
    resourceId: d.id,
    metadata: {
      assignmentId: id,
      revision: revision + 1,
      draftVersion: d.version,
      from: route.userId,
      fromRouting: route.routing,
      to: input.assigneeId,
      // ADR-0148: whether a note came with it; its text stays out of events and notifications.
      hasNote: input.note !== undefined,
    },
    event: {
      type: PLAN_REVIEW_HANDED_OFF,
      version: 1,
      payload: { id, draftId: d.id, revision: revision + 1, objectiveId: d.objective_id },
    },
  });
  return reviewView(trx, me, role, d);
}

/**
 * ADR-0153 "Answer and return": the teammate a plan was handed to with a question answers it and
 * returns the plan, in one transaction under the draft row lock (so it serializes with an apply,
 * an edit and another handoff). Rechecked there: the draft is ready at the version reviewed
 * (If-Match), the current assignment is still the one answered at the revision seen, the caller
 * holds it, it carries a question and that question has no answer. The plan returns to the
 * reviewer it came from; when they can no longer apply plans, to an eligible teammate the caller
 * chose. One immutable answer row, bound to that assignment and draft version, is inserted with
 * the return assignment; if either insert fails nothing stands. The answer text stays out of the
 * event, the audit metadata, notifications and planner input.
 */
export async function answerReview(
  trx: Trx,
  ctx: Ctx,
  role: Role,
  draftId: string,
  expected: number,
  input: z.infer<typeof PlanReviewAnswer>,
): Promise<View> {
  const d = await trx
    .selectFrom('plan_drafts')
    .selectAll()
    .where('id', '=', draftId)
    .forUpdate()
    .executeTakeFirst();
  if (!d) throw new DomainError('not_found', 'The requested resource was not found.');
  const already = await trx
    .selectFrom('plan_review_answers as x')
    .innerJoin('plan_review_assignments as q', (j) =>
      j
        .onRef('q.tenant_id', '=', 'x.tenant_id')
        .onRef('q.draft_id', '=', 'x.draft_id')
        .onRef('q.revision', '=', 'x.question_revision'),
    )
    .select('x.id')
    .where('x.draft_id', '=', d.id)
    .where('q.id', '=', input.assignmentId)
    .executeTakeFirst();
  if (already)
    throw new DomainError(
      'conflict',
      'This question was already answered. Reload to see the answer and who has the plan now.',
    );
  if (d.status !== 'ready')
    throw new DomainError(
      'conflict',
      `Only a ready plan's question can be answered; this one is ${d.status}. Nothing was recorded.`,
    );
  if (d.version !== expected)
    throw new DomainError(
      'precondition_failed',
      `This plan changed since you reviewed it (version ${expected}, now ${d.version}). Review it again before answering; nothing was recorded.`,
      { etag: `"${d.version}"` },
    );
  const route = await currentReviewRoute(trx, d);
  const a = route.assignment;
  const revision = a?.revision ?? 0;
  if (!a || a.id !== input.assignmentId || revision !== input.expectedRevision)
    throw new DomainError(
      'precondition_failed',
      'This plan was handed off since you opened it. Reload to see who it waits for now; nothing was recorded.',
      { revision },
    );
  const me = ctx.scope.userId;
  if (!can(role, 'task.write') || route.routing !== 'assignee' || route.userId !== me)
    throw new DomainError(
      'forbidden',
      'Only the teammate this plan was handed to answers its question.',
    );
  if (a.note === null)
    throw new DomainError('conflict', 'This handoff carries no question to answer.');
  const ineligible = (detail: string) =>
    new DomainError('plan_reviewer_ineligible', detail, {
      errors: [{ path: 'assigneeId', message: detail }],
    });
  const back = returnTarget(a, me);
  let to: string;
  if (back !== null && (await mayReceive(trx, back))) {
    if (input.assigneeId !== undefined && input.assigneeId !== back)
      throw ineligible('An answer returns the plan to the reviewer who handed it to you.');
    to = back;
  } else {
    if (input.assigneeId === undefined)
      throw ineligible(
        'The reviewer who handed you this plan can no longer apply plans here. Choose a teammate to return it to.',
      );
    if (input.assigneeId === me) throw ineligible('Choose a teammate other than yourself.');
    if (!(await mayReceive(trx, input.assigneeId)))
      throw ineligible(
        'A plan can only be handed to an active member of this organization who may apply plans.',
      );
    to = input.assigneeId;
  }
  let returnId: string;
  let answerId: string;
  try {
    const r = await trx
      .insertInto('plan_review_assignments')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: d.company_id,
        draft_id: d.id,
        draft_version: d.version,
        revision: revision + 1,
        assignee_id: to,
        previous_assignee_id: me,
        assigned_by: me,
        note: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    returnId = r.id;
    const x = await trx
      .insertInto('plan_review_answers')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: d.company_id,
        draft_id: d.id,
        question_revision: a.revision,
        return_revision: revision + 1,
        draft_version: d.version,
        answer: input.answer,
        answered_by: me,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    answerId = x.id;
  } catch (e) {
    if (isUniqueViolation(e))
      throw new DomainError(
        'precondition_failed',
        'This plan was handed off or answered at the same time. Reload to see who it waits for now; nothing was recorded.',
      );
    // The database re-checks the draft, the recipient and the question on insert.
    if (isCheckViolation(e))
      throw ineligible(
        'A plan can only be handed to an active member of this organization who may apply plans.',
      );
    throw e;
  }
  await recordChange(trx, {
    tenantId: ctx.scope.tenantId,
    actorId: me,
    correlationId: ctx.correlationId,
    action: 'plan_draft.review_answered',
    resourceType: 'plan_draft',
    resourceId: d.id,
    metadata: {
      answerId,
      questionAssignmentId: a.id,
      questionRevision: a.revision,
      assignmentId: returnId,
      revision: revision + 1,
      draftVersion: d.version,
      from: me,
      to,
      // ADR-0153: like a handoff note, the answer text stays out of events and notifications.
      returnedToAsker: to === back,
    },
    event: {
      type: PLAN_REVIEW_HANDED_OFF,
      version: 1,
      payload: { id: returnId, draftId: d.id, revision: revision + 1, objectiveId: d.objective_id },
    },
  });
  return reviewView(trx, me, role, d);
}
