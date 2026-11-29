import { sql, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { PlanReview, PlanReviewHandoff } from '@aicos/contracts';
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
  const names = await memberNames(
    trx,
    [route.userId, a?.assignee_id, a?.previous_assignee_id, a?.assigned_by].filter(
      (x): x is string => typeof x === 'string',
    ),
  );
  const person = (id: string) => ({ userId: id, displayName: names.get(id) ?? 'A former member' });
  const ready = d.status === 'ready';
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
  };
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
