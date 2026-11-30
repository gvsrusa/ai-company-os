import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  ApprovalItem,
  WorkQueueActor,
  WorkQueueItem,
  WorkQueuePage,
  WorkQueueQuery,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, isRole, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { reviewBasis, unavailableReviewers } from '../common/review-authority.js';
import { OperationsService } from './operations.service.js';
import { DeploymentVerificationService } from '../releases/verification.service.js';
import { plansFailed, plansReady } from './plan-ready.js';
import { blockedTasks, failedTasks, receivesFollowUp } from './stranded-work.js';
import { unknownOutcomes } from './unknown-outcomes.js';
import { expiredAuthorizations } from './expired-authorizations.js';
import { capabilityQuestions, strandedQuestions } from './capability-questions.js';
import { openTrackerConflicts, TRACKER_CONFLICT_TEXT } from './tracker-conflicts.js';
import { openReviewQuestions, reviewFollowUps } from './review-questions.js';
import { undecidedCorrections } from '../knowledge/correction-queue.js';
import {
  failedHandoffs,
  receivesRework,
  reworkRequests,
  reworkReasonText,
} from './rework-requests.js';
import {
  addressedBy,
  stagingInvalidation,
  type StagingInvalidation,
} from '../releases/staging-evidence.js';

type Item = z.infer<typeof WorkQueueItem>;
type Actor = z.infer<typeof WorkQueueActor>;
type Approval = z.infer<typeof ApprovalItem>;
type Query = z.infer<typeof WorkQueueQuery>;
type Kind = NonNullable<Query['kind']>;
const iso = (d: Date) => d.toISOString();

/**
 * ADR-0138: kinds that compete for one slot of the same record, in the order `collect` adds them
 * (the first wins). Reading one kind reads the kinds before it in its slot, so a filtered list and
 * the one-record lookup show the item the unfiltered list shows, never one it replaced. Every
 * other kind has a slot of its own.
 */
const SLOTS: readonly (readonly Kind[])[] = [
  ['task_review', 'failed_run', 'blocked_task', 'failed_handoff', 'rework_requested'],
  ['plan_ready', 'plan_failed'],
];
const slotKinds = (kind: Kind | undefined): ReadonlySet<Kind> | null => {
  if (!kind) return null;
  const slot = SLOTS.find((s) => s.includes(kind));
  return new Set(slot ? slot.slice(0, slot.indexOf(kind) + 1) : [kind]);
};

/** The queue's total order: oldest waiting first, then record id, then kind (ADR-0138). */
interface Position {
  ts: string;
  id: string;
  k: string;
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byQueueOrder = (a: Item, b: Item | Position) =>
  cmp(a.waitingSince, 'ts' in b ? b.ts : b.waitingSince) ||
  cmp(a.record.id, 'ts' in b ? b.id : b.record.id) ||
  cmp(a.kind, 'ts' in b ? b.k : b.kind);
const position = (v: unknown): Position => {
  const p = v as Partial<Position> | null;
  if (
    typeof p !== 'object' ||
    p === null ||
    typeof p.ts !== 'string' ||
    typeof p.id !== 'string' ||
    typeof p.k !== 'string'
  )
    throw new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
  return { ts: p.ts, id: p.id, k: p.k };
};
const you: Actor = { type: 'you' };
const role = (r: 'owner' | 'admin' | 'member'): Actor => ({ type: 'role', role: r });
/** ADR-0130: why a provider question's holder cannot answer it, in the item's words. */
const STRANDED_TEXT = {
  not_a_member: 'is no longer a member',
  suspended: 'is suspended',
  invited: 'has not joined yet',
  role_cannot_answer: 'is in a role that cannot write the catalog',
} as const;

/**
 * One work queue across the tenant's companies (ADR-0051): what the caller can act on now.
 *
 * - Approvals: approval-center items the caller can decide (`canDecide`, the same rule as the
 *   approval center, including gated-action policy and separation of duties).
 * - Task reviews: tasks in review the caller may accept under the one review rule (ADR-0061,
 *   `reviewBasis`): the named reviewer; otherwise any member with `task.review` except the
 *   task's creator, who is offered it only while nobody else could review it (WORK-002). The
 *   approval center's task_review items are replaced by these, so a review appears once.
 * - Failed runs and blocked tasks: the person who started the latest run (or created the task),
 *   or who blocked the task (or created it, when an agent or the system blocked it), decides
 *   whether to retry or unblock it while they are an active member with `task.review`; otherwise
 *   it falls to owners and admins, naming that person and why (ADR-0098, `routedFrom`).
 * - Failed handoffs: a run authorized in advance (ADR-0056/0061) that did not start — the task's
 *   latest run intent failed, nothing has started since it was authorized, no newer intent
 *   replaced it and the task is still open. Its author decides while they hold `run.start`;
 *   once they no longer do (or left), anyone with `run.start` may. Shown once per task.
 * - Verification due (ADR-0072): the live production deployment of an application (its latest
 *   succeeded one, as on the Portfolio) whose remediation link awaits a first post-release check,
 *   or whose deciding check relied on a withdrawn link — the verification service's own status
 *   calculation decides. It goes to the application's on-call person while they are an active
 *   member who may record checks (`signal.write`); otherwise to admins and owners. A deciding
 *   check that failed is an item too (ADR-0076), with the same routing, until a remediation task
 *   or a rollback under way answers it; it links to the deployment's recovery section.
 * - Migrations ready to close (ADR-0086): an open consumer migration whose task was accepted, or
 *   cancelled where removal is possible, on a deprecated version. Accepting the task does not
 *   retire the dependency (ADR-0077); the item names what completion still needs and links to
 *   the migration's completion form. Anyone with `catalog.write` may act; one item per migration.
 * - Reviewer unavailable (ADR-0094): an open task whose named reviewer is no longer an active
 *   member whose role holds `task.review`. Owners and admins, who may reassign it; the reviewer
 *   stays named until they do.
 * - Plans ready (ADR-0095): a generated plan draft not yet applied; to its creator while they
 *   may apply it (`task.write`), otherwise to owners and admins. Dismissed per person and draft
 *   version; applying it closes it for everyone.
 * - Run outcomes unknown (ADR-0104): a live task run whose current outcome check is `unknown`
 *   (ADR-0093). Owners only, who may close it once its cancellation is committed (ADR-0097); one
 *   item per run, linking to the run's outcome. Listing it cancels or closes nothing.
 * - Plans failed (ADR-0103): a plan draft whose generation failed, with its recorded reason;
 *   routed as a ready plan, until it is generated again (or a newer plan for the same objective
 *   and project exists) or the recipient dismisses that draft version.
 *
 * - Provider questions (ADR-0117, ADR-0125): a capability request waiting in
 *   `needs_clarification` for the person who holds its open question (the requester, or the
 *   teammate it was handed to), while they may record the answer (`catalog.write`). Nobody else is
 *   given it; a suspension hands it to nobody until an owner recovers it to an eligible teammate.
 * - Provider questions to recover (ADR-0130): an open question whose holder fails that same check
 *   is an owner's item, naming the holder, why, and whether anyone can receive it now. Owners
 *   recover it; nobody but the new holder may answer it.
 *
 * - Requested rework (ADR-0112): a Ready task sent back from review whose replacement run has not
 *   started (rework-requests.ts). To the reviewed run's initiator, else the task's creator, while
 *   they hold `run.start`; otherwise owners and admins. Identified by the rework transition.
 *
 * - Issue sync conflicts (ADR-0158): an open GitHub Issues sync conflict, which stops its link's
 *   sync, to owners and admins (`tracker.resolve`). One item per stored conflict, linking to its
 *   side-by-side versions on the task; resolving it removes the item.
 *
 * Nothing is stored: every item is read from the authoritative records on each call. `item`
 * answers for one record and kind with the same predicates, narrowed to that record (ADR-0112):
 * the push sender's send-time check.
 */
@Injectable()
export class WorkQueueService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(OperationsService) private readonly ops: OperationsService,
    @Inject(DeploymentVerificationService)
    private readonly verification: DeploymentVerificationService,
  ) {}

  async list(
    scope: TenantScope,
    callerRole: Role,
    cursors: CursorCodec,
    q: Query,
  ): Promise<z.infer<typeof WorkQueuePage>> {
    // ADR-0138: the cursor is bound to the reader and every filter, and carries the full sort key.
    const listScope = `work-queue.v2:${scope.tenantId}:${scope.userId}:${q.company ?? ''}:${q.project ?? ''}:${q.kind ?? ''}`;
    const after = q.cursor ? position(cursors.open(listScope, q.cursor)) : undefined;
    const items = await this.collect(scope, callerRole, slotKinds(q.kind), {
      company: q.company,
      project: q.project,
    });

    // Oldest waiting first; keyset on the total order (waitingSince, record id, kind). Two items
    // may share a record (ADR-0089, ADR-0094, ADR-0117, ADR-0130) and then a timestamp, so the
    // kind breaks the tie. The continuation and the page limit apply after eligibility and
    // de-duplication: a source query cannot drop the item that wins a shared slot.
    const filtered = items.filter((i) => !q.kind || i.kind === q.kind).sort(byQueueOrder);
    const rest = after ? filtered.filter((i) => byQueueOrder(i, after) > 0) : filtered;
    const page = rest.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page,
      nextCursor:
        rest.length > q.limit && last
          ? cursors.seal(listScope, {
              ts: last.waitingSince,
              id: last.record.id,
              k: last.kind,
            } satisfies Position)
          : null,
    };
  }

  /**
   * ADR-0112: the caller's own queue item of `kind` for one record, or null when it is not theirs
   * to act on now. The same predicates and routing as `list` (one code path, `collect`), read for
   * that record only, so its answer never depends on how many other items the caller has.
   * ADR-0138: the kinds that share the record's slot are read too, so an item the list shows
   * another kind for (the same record) is not offered here either.
   */
  async item(
    scope: TenantScope,
    callerRole: Role,
    kind: Kind,
    recordId: string,
  ): Promise<Item | null> {
    const items = await this.collect(scope, callerRole, slotKinds(kind), { rid: recordId });
    return items.find((i) => i.kind === kind && i.record.id === recordId) ?? null;
  }

  /**
   * Every item of the caller (of the `kinds` given, all when null), or only those about record
   * `rid`, in `company` and `project` when given (ADR-0138: those predicates are pushed into the
   * source queries where the source takes them, and every item is checked against them before it
   * takes its slot; one record has one company and project, so they never change which kind wins).
   */
  private async collect(
    scope: TenantScope,
    callerRole: Role,
    kinds: ReadonlySet<Kind> | null,
    f: { rid?: string; company?: string | undefined; project?: string | undefined },
  ): Promise<Item[]> {
    const { rid } = f;
    const want = (k: Kind) => !kinds || kinds.has(k);
    const where = { companyId: f.company, projectId: f.project };
    const wantApprovals = want('approval');
    // ADR-0117: for one record, the approval center reads that record only (the id is a
    // predicate of each source query); the decision logic is the list's own.
    const approvals = wantApprovals
      ? (await this.ops.approvals(scope, callerRole, rid ? { id: rid } : {})).filter(
          (a) => a.canDecide && a.kind !== 'task_review' && (!rid || a.id === rid),
        )
      : [];
    return withTenantTx(this.db, scope, async (trx) => {
      const out = new Map<string, Item>();
      const companies = new Map(
        (
          await trx
            .selectFrom('companies')
            .select(['id', 'name'])
            .$if(!!f.company, (x) => x.where('id', '=', f.company ?? ''))
            .execute()
        ).map((c) => [c.id, c.name]),
      );
      const projects = new Map(
        (
          await trx
            .selectFrom('projects')
            .select(['id', 'name'])
            .$if(!!f.company, (x) => x.where('company_id', '=', f.company ?? ''))
            .$if(!!f.project, (x) => x.where('id', '=', f.project ?? ''))
            .execute()
        ).map((p) => [p.id, p.name]),
      );
      const project = (id: string | null) => {
        const name = id ? projects.get(id) : undefined;
        return id && name !== undefined ? { id, name } : null;
      };
      const add = (
        it: Omit<Item, 'company' | 'project'>,
        companyId: string,
        projectId: string | null,
      ) => {
        const name = companies.get(companyId);
        if (name === undefined) return;
        if (f.project && projectId !== f.project) return;
        // A staging invalidation (ADR-0089) is its own item beside the deployment's check item.
        // So is an unavailable reviewer (ADR-0094) beside the same task's other items.
        const prefix =
          it.kind === 'staging_invalidated'
            ? 'staging:'
            : it.kind === 'reviewer_unavailable'
              ? 'reviewer:'
              : it.kind === 'capability_question'
                ? 'question:'
                : it.kind === 'capability_question_stranded'
                  ? 'stranded-question:'
                  : // ADR-0174: an expired authorization is its own item beside the task's others.
                    it.kind === 'authorization_expired'
                    ? 'authorization:'
                    : '';
        const key = `${prefix}${it.record.type}:${it.record.id}`;
        if (!out.has(key))
          out.set(key, { ...it, company: { id: companyId, name }, project: project(projectId) });
      };

      // ---- approvals the caller can decide
      if (approvals.length) {
        const appIds = [
          ...new Set(approvals.map((a) => a.subject.applicationId).filter((x) => x !== null)),
        ];
        const owning = new Map(
          appIds.length
            ? (
                await trx
                  .selectFrom('applications')
                  .select(['id', 'owning_project_id'])
                  .where('id', 'in', appIds)
                  .execute()
              ).map((a) => [a.id, a.owning_project_id])
            : [],
        );
        const gatedIds = approvals.filter((a) => a.kind === 'gated_action').map((a) => a.id);
        const gated = new Map(
          gatedIds.length
            ? (
                await trx
                  .selectFrom('approval_requests as a')
                  .leftJoin('agent_runs as r', 'r.id', 'a.run_id')
                  .select(['a.id', 'a.approver_role', 'r.project_id'])
                  .where('a.id', 'in', gatedIds)
                  .execute()
              ).map((g) => [g.id, g])
            : [],
        );
        for (const a of approvals) {
          const g = gated.get(a.id);
          const projectId =
            a.kind === 'gated_action'
              ? (g?.project_id ?? null)
              : a.subject.applicationId
                ? (owning.get(a.subject.applicationId) ?? null)
                : null;
          add(approvalItem(a, g?.approver_role), a.companyId, projectId);
        }
      }

      // The live production deployment of each application (its latest succeeded one, as on the
      // Portfolio), read once for the items below that concern it.
      const wantLive =
        can(callerRole, 'signal.write') &&
        (want('verification_due') || want('staging_invalidated'));
      const live = wantLive ? await liveProduction(trx, rid, f.company) : [];

      // ---- production deployments whose post-release check is due (ADR-0072)
      if (want('verification_due') && can(callerRole, 'signal.write')) {
        const due = await this.verification.followUps(trx, live);
        const apps = await responders(
          trx,
          live.filter((d) => due.has(d.id)).map((d) => d.application_id),
        );
        for (const d of live) {
          const f = due.get(d.id);
          const a = apps.get(d.application_id);
          if (!f || !a) continue;
          const onCall = onCallResponder(a);
          if (!routedToCaller(a, onCall, scope.userId, callerRole)) continue;
          const rev = d.revision.slice(0, 12);
          const what =
            f.reason === 'awaiting_first_check'
              ? 'Went live with a linked remediation and no post-release check yet. Record what you observed.'
              : f.reason === 'check_invalidated'
                ? 'The check that decided it relied on a withdrawn link, so its status is unknown. Record a correction.'
                : f.rollbackDeploymentId
                  ? 'Its post-release check failed and a rollback is requested, but nobody has asked for its promotion approval yet.'
                  : 'Its post-release check failed. Link a remediation task or request a rollback to an earlier release.';
          const who = routingNote(a, onCall);
          add(
            {
              kind: 'verification_due',
              approvalKind: null,
              record: { type: 'deployment', id: d.id, title: `${a.name} · ${rev} in production` },
              detail: what + who,
              actor: onCall ? you : role('admin'),
              runId: null,
              waitingSince: iso(f.since),
              link: {
                resource: 'deployment',
                id: d.id,
                tab: null,
                anchor: f.reason === 'check_failed' ? 'recovery' : 'verification',
              },
            },
            d.company_id,
            a.owning_project_id,
          );
        }
      }

      // ---- the live release's staging evidence stopped holding after promotion (ADR-0089)
      if (want('staging_invalidated') && can(callerRole, 'signal.write')) {
        const found: { d: (typeof live)[number]; inv: StagingInvalidation }[] = [];
        for (const d of live) {
          const inv = await stagingInvalidation(trx, d);
          if (inv && !(await addressedBy(trx, d.id, inv.key))) found.push({ d, inv });
        }
        const apps = await responders(
          trx,
          found.map((f) => f.d.application_id),
        );
        const checks = new Map(
          found.length
            ? (
                await trx
                  .selectFrom('deployment_verifications')
                  .select(['id', 'checked', 'observed_at'])
                  .where(
                    'id',
                    'in',
                    found.map((f) => f.inv.boundCheckId),
                  )
                  .execute()
              ).map((c) => [c.id, c])
            : [],
        );
        for (const { d, inv } of found) {
          const a = apps.get(d.application_id);
          if (!a) continue;
          const onCall = onCallResponder(a);
          if (!routedToCaller(a, onCall, scope.userId, callerRole)) continue;
          const c = checks.get(inv.boundCheckId);
          const original = c
            ? `the staging check “${c.checked.length > 80 ? `${c.checked.slice(0, 79)}…` : c.checked}” (observed ${c.observed_at.toISOString().slice(0, 16).replace('T', ' ')} UTC)`
            : 'its staging check';
          add(
            {
              kind: 'staging_invalidated',
              approvalKind: null,
              record: {
                type: 'deployment',
                id: d.id,
                title: `${a.name} · ${d.revision.slice(0, 12)} in production`,
              },
              detail: `Live on ${original}, which no longer holds: ${inv.reason} Review production and record a check that addresses it.${routingNote(a, onCall)}`,
              actor: onCall ? you : role('admin'),
              runId: null,
              waitingSince: iso(inv.since),
              link: { resource: 'deployment', id: d.id, tab: null, anchor: 'verification' },
              evidenceLink: {
                resource: 'deployment',
                id: inv.stagingDeploymentId,
                tab: null,
                anchor: 'verification',
              },
            },
            d.company_id,
            a.owning_project_id,
          );
        }
      }

      // ---- consumer migrations whose task closed but which are still open (ADR-0086)
      if (want('migration_ready') && can(callerRole, 'catalog.write'))
        for (const m of await migrationsReady(trx, rid, where))
          add(
            {
              kind: 'migration_ready',
              approvalKind: null,
              record: { type: 'consumer_migration', id: m.id, title: m.title },
              detail: m.detail,
              actor: role('member'),
              runId: null,
              waitingSince: iso(m.since),
              link: {
                resource: 'interface',
                id: m.interfaceId,
                tab: 'lifecycle',
                anchor: 'migration',
              },
            },
            m.companyId,
            m.projectId,
          );

      // ---- generated plans waiting for a decision (ADR-0095)
      if (want('plan_ready'))
        for (const p of await plansReady(trx, scope.userId, callerRole, { draftId: rid }))
          add(
            {
              kind: 'plan_ready',
              approvalKind: null,
              record: { type: 'plan_draft', id: p.draftId, title: p.title },
              detail: p.detail,
              actor: p.creator ? you : role('admin'),
              runId: null,
              waitingSince: iso(p.since),
              link: {
                resource: 'objective',
                id: p.objectiveId,
                tab: null,
                anchor: 'plan',
                draftId: p.draftId,
              },
              dismissVersion: p.draftVersion,
              dismissRevision: p.assignmentRevision,
            },
            p.companyId,
            p.projectId,
          );

      // ---- plans whose generation failed, to generate again or dismiss (ADR-0103)
      if (want('plan_failed'))
        for (const p of await plansFailed(trx, scope.userId, callerRole, { draftId: rid }))
          add(
            {
              kind: 'plan_failed',
              approvalKind: null,
              record: { type: 'plan_draft', id: p.draftId, title: p.title },
              detail: p.detail,
              actor: p.creator ? you : role('admin'),
              runId: null,
              waitingSince: iso(p.since),
              link: {
                resource: 'objective',
                id: p.objectiveId,
                tab: null,
                anchor: 'plan',
                draftId: p.draftId,
              },
              dismissVersion: p.draftVersion,
            },
            p.companyId,
            p.projectId,
          );

      // ---- live runs whose outcome is unknown: owners decide whether to close them (ADR-0104)
      if (callerRole === 'owner' && want('run_outcome_unknown'))
        for (const r of (await unknownOutcomes(trx)).filter((x) => !rid || x.id === rid)) {
          const why =
            r.workflow_status === 'NOT_FOUND'
              ? 'the execution service has no history of its workflow'
              : 'the execution service could not be reached';
          add(
            {
              kind: 'run_outcome_unknown',
              approvalKind: null,
              record: { type: 'agent_run', id: r.id, title: r.title },
              detail: r.cancel_requested_at
                ? `Whether this run finished is not known: ${why}. Its cancellation is committed, so nothing new can start. Review it and close it, or let the platform keep checking.`
                : `Whether this run finished is not known: ${why}. The task stays running. Cancel the run first; once the cancellation is committed you can close it.`,
              actor: role('owner'),
              runId: r.id,
              waitingSince: iso(r.unknown_since ?? r.last_checked_at ?? r.created_at),
              link: { resource: 'run', id: r.id, tab: null, anchor: 'outcome' },
              outcome: {
                workflowStatus: r.workflow_status,
                unknownSince: r.unknown_since ? iso(r.unknown_since) : null,
                lastCheckedAt: r.last_checked_at ? iso(r.last_checked_at) : null,
                checks: r.checks,
                checkRevision: r.revision,
                fenced: r.cancel_requested_at !== null,
                cancelRequestedAt: r.cancel_requested_at ? iso(r.cancel_requested_at) : null,
              },
            },
            r.company_id,
            r.project_id,
          );
        }

      // ---- provider questions, to the one person who holds them (ADR-0117, ADR-0125): the
      // requester, or the teammate it was handed to. Never routed onward: a stranded holder's
      // question waits for an owner's recovery.
      if (want('capability_question') && can(callerRole, 'catalog.write'))
        for (const c of await capabilityQuestions(trx, scope.userId, rid))
          add(
            {
              kind: 'capability_question',
              approvalKind: null,
              record: { type: 'capability_request', id: c.requestId, title: c.title },
              detail: c.assignment
                ? `${c.providerName} asked a question about a capability requested for ${c.requesterName}. It was handed to you; only you can answer it, and the request waits for your answer.`
                : `${c.providerName} asked a question about the capability you requested for ${c.requesterName}. Only you can answer it; the request waits for your answer.`,
              actor: you,
              runId: null,
              waitingSince: iso(c.assignment?.createdAt ?? c.askedAt),
              link: {
                resource: 'capability_request',
                id: c.requestId,
                tab: null,
                anchor: 'answer',
              },
              question: {
                decisionId: c.decisionId,
                text: c.text,
                askedBy: c.askedBy,
                askedAt: iso(c.askedAt),
                requesterProject: { id: c.requesterProjectId, name: c.requesterName },
                providerProject: { id: c.providerProjectId, name: c.providerName },
                requestedBy: c.requestedBy,
                assignment: c.assignment
                  ? {
                      id: c.assignment.id,
                      kind: c.assignment.kind,
                      assignedBy: c.assignment.assignedBy,
                      from: c.assignment.previousAssigneeId,
                      reason: c.assignment.reason,
                      assignedAt: iso(c.assignment.createdAt),
                    }
                  : null,
              },
            },
            c.companyId,
            c.requesterProjectId,
          );

      // ---- provider questions nobody can answer now, to owners for recovery (ADR-0130): the
      // holder fails the one responsibility check. Recovering grants no authority to answer.
      if (callerRole === 'owner' && want('capability_question_stranded'))
        for (const { q: c, cause, holderName, recipients } of await strandedQuestions(trx, rid)) {
          if (c.assigneeId === scope.userId) continue;
          const who = holderName ?? 'A former member';
          const held = c.assignment ? 'was handed the question' : 'asked for the capability';
          const next =
            recipients === 0
              ? 'Nobody can receive it now: reinstate or invite a teammate who may write the catalog and made no provider decision on this request.'
              : `Recover it to one of ${recipients} eligible ${recipients === 1 ? 'teammate' : 'teammates'}; only they can answer it.`;
          add(
            {
              kind: 'capability_question_stranded',
              approvalKind: null,
              record: { type: 'capability_request', id: c.requestId, title: c.title },
              detail: `${c.providerName} asked a question about a capability requested for ${c.requesterName}. ${who}, who ${held}, ${STRANDED_TEXT[cause.reason]}, so the request waits. ${next}`,
              actor: role('owner'),
              runId: null,
              waitingSince: iso(
                [c.askedAt, c.assignment?.createdAt, cause.since]
                  .filter((d): d is Date => !!d)
                  .reduce((a, b) => (b > a ? b : a)),
              ),
              link: {
                resource: 'capability_request',
                id: c.requestId,
                tab: null,
                anchor: 'question',
              },
              question: {
                decisionId: c.decisionId,
                text: c.text,
                askedBy: c.askedBy,
                askedAt: iso(c.askedAt),
                requesterProject: { id: c.requesterProjectId, name: c.requesterName },
                providerProject: { id: c.providerProjectId, name: c.providerName },
                requestedBy: c.requestedBy,
                assignment: c.assignment
                  ? {
                      id: c.assignment.id,
                      kind: c.assignment.kind,
                      assignedBy: c.assignment.assignedBy,
                      from: c.assignment.previousAssigneeId,
                      reason: c.assignment.reason,
                      assignedAt: iso(c.assignment.createdAt),
                    }
                  : null,
                stranded: {
                  holder: c.assigneeId,
                  reason: cause.reason,
                  suspensionId: cause.suspensionId,
                  since: cause.since ? iso(cause.since) : null,
                  eligibleRecipients: recipients,
                },
              },
            },
            c.companyId,
            c.requesterProjectId,
          );
        }

      // ---- GitHub Issues sync conflicts, to owners and admins who may resolve them (ADR-0158):
      // one item per stored conflict; sync of its link waits until a person keeps one side.
      if (want('tracker_conflict') && can(callerRole, 'tracker.resolve'))
        for (const c of await openTrackerConflicts(trx, rid, where)) {
          add(
            {
              kind: 'tracker_conflict',
              approvalKind: null,
              record: { type: 'tracker_conflict', id: c.id, title: c.title },
              detail: `${TRACKER_CONFLICT_TEXT[c.reason]} Sync with the linked issue is stopped until an owner or admin keeps one version.`,
              actor: role('admin'),
              runId: null,
              waitingSince: iso(c.detected_at),
              link: {
                resource: 'task',
                id: c.task_id,
                tab: 'evidence',
                anchor: 'tracker_conflict',
              },
              tracker: {
                conflictId: c.id,
                conflictVersion: c.version,
                linkId: c.link_id,
                taskId: c.task_id,
                issueNumber: c.issue_number,
                issueUrl: c.issue_url,
                repository: `${c.owner_name}/${c.repo_name}`,
                reason: c.reason,
              },
            },
            c.company_id,
            c.project_id,
          );
        }

      // ---- review questions asked of the caller (ADR-0163): one item per open question while
      // its review lasts; answering conveys no approval authority.
      if (want('review_question') && can(callerRole, 'task.write'))
        for (const q of await openReviewQuestions(trx, scope.userId, rid, where))
          add(
            {
              kind: 'review_question',
              approvalKind: null,
              record: { type: 'review_question', id: q.id, title: q.title },
              detail: `${q.reviewer_name ?? 'The reviewer'} asks your opinion on ${
                q.run_id ? 'a run' : 'evidence'
              } of this task. Your answer is shown beside it; the review decision stays theirs.`,
              actor: you,
              runId: q.run_id,
              waitingSince: iso(q.created_at),
              link: { resource: 'task', id: q.task_id, tab: null, anchor: 'review_question' },
            },
            q.company_id,
            q.project_id,
          );

      // ---- knowledge corrections with accepted work nobody has reviewed (ADR-0181): one item
      // per corrected version the reader can read whole, for roles that may record a decision.
      if (want('knowledge_correction') && can(callerRole, 'task.write'))
        for (const k of await undecidedCorrections(trx, scope.tenantId, {
          ...(rid ? { knowledgeId: rid } : {}),
          ...(f.company ? { companyId: f.company } : {}),
          ...(f.project ? { projectId: f.project } : {}),
        })) {
          const n = k.outstanding;
          const corrected =
            k.kind === 'invalidated'
              ? 'invalidated'
              : k.head_invalidated
                ? 'superseded, and its latest version invalidated'
                : 'superseded';
          add(
            {
              kind: 'knowledge_correction',
              approvalKind: null,
              record: { type: 'knowledge_item', id: k.knowledge_id, title: k.title },
              detail: `${n === 1 ? 'One accepted task' : `${n} accepted tasks`} received this version in ${
                n === 1 ? 'its' : 'their'
              } reviewed run before it was ${corrected}, and nobody has reviewed ${
                n === 1 ? 'it' : 'them'
              } for this correction. Record "no change needed" or create a follow-up task.`,
              actor: role('member'),
              runId: null,
              waitingSince: iso(new Date(k.since)),
              link: {
                resource: 'knowledge',
                id: k.knowledge_id,
                tab: null,
                anchor: 'accepted_work',
                companyId: k.company_id,
                ...(f.project ? { projectId: f.project } : {}),
              },
              knowledgeCorrection: {
                correction: k.kind,
                currentId: k.head_id,
                currentInvalidated: k.head_invalidated,
                correctedAt: iso(new Date(k.corrected_at)),
                outstanding: n,
              },
            },
            k.company_id,
            f.project ?? (k.projects.length === 1 ? (k.projects[0] ?? null) : null),
          );
        }

      if (!can(callerRole, 'task.review')) return [...out.values()];

      // ---- task reviews: whoever the one review rule lets accept them (ADR-0061)
      if (want('task_review')) {
        let reviewQuery = trx
          .selectFrom('tasks as t')
          .select([
            't.id',
            't.company_id',
            't.project_id',
            't.title',
            't.updated_at',
            reviewBasis('t', scope.userId).as('basis'),
          ])
          .where('t.state', '=', 'in_review')
          .where(sql<boolean>`${reviewBasis('t', scope.userId)} IS NOT NULL`);
        if (rid) reviewQuery = reviewQuery.where('t.id', '=', rid);
        if (f.company) reviewQuery = reviewQuery.where('t.company_id', '=', f.company);
        if (f.project) reviewQuery = reviewQuery.where('t.project_id', '=', f.project);
        const reviews = await reviewQuery.execute();
        // ADR-0172: answers ready and stranded questions of the review, on its one row.
        const followUps = await reviewFollowUps(
          trx,
          scope.userId,
          reviews.filter((t) => t.basis === 'named_reviewer').map((t) => t.id),
        );
        for (const t of reviews) {
          const fu = t.basis === 'named_reviewer' ? followUps.get(t.id) : undefined;
          add(
            {
              kind: 'task_review',
              approvalKind: null,
              record: { type: 'task', id: t.id, title: t.title },
              detail:
                t.basis === 'named_reviewer'
                  ? 'Agent work waits for your review; you are the named reviewer.'
                  : t.basis === 'sole_reviewer'
                    ? 'Agent work waits for your review; nobody else here can review it.'
                    : 'Agent work waits for a human review; no reviewer is named.',
              actor: t.basis === 'reviewer' ? role('member') : you,
              runId: null,
              waitingSince: iso(t.updated_at),
              link: { resource: 'task', id: t.id, tab: null, anchor: null },
              ...(fu && (fu.answers.length || fu.needsAnotherTeammate.length)
                ? { reviewQuestions: fu }
                : {}),
            },
            t.company_id,
            t.project_id,
          );
        }
      }

      // ---- failed tasks: the latest run's initiator (or, without a run, the creator) while
      // they may act, otherwise owners and admins (ADR-0098)
      if (want('failed_run')) {
        for (const f of await failedTasks(trx, { taskId: rid, ...where })) {
          if (!receivesFollowUp(f.followUp, scope.userId, callerRole)) continue;
          const stranded = f.followUp.stranded;
          const reason = f.failure_reason?.replace(/\.$/, '');
          const who = f.as === 'run_initiator' ? 'started the run' : 'created the task';
          add(
            {
              kind: 'failed_run',
              approvalKind: null,
              record: { type: 'task', id: f.id, title: f.title },
              detail: stranded
                ? `${reason ? `A run failed: ${reason}.` : 'The task failed.'} The person who ${who} ${f.followUp.strandedText}, so it falls to admins and owners. Retry the task (move it to ready) or cancel it.`
                : f.failure_reason
                  ? `The run you started failed: ${f.failure_reason}. Retry the task or cancel it.`
                  : 'The task failed. Retry it (move it to ready) or cancel it.',
              actor: stranded ? role('admin') : you,
              runId: f.run_id,
              waitingSince: iso(f.ended_at ?? f.updated_at),
              link: { resource: 'task', id: f.id, tab: null, anchor: null },
              ...(stranded
                ? { routedFrom: { userId: f.followUp.responsible, as: f.as, reason: stranded } }
                : {}),
            },
            f.company_id,
            f.project_id,
          );
        }
      }

      // ---- blocked tasks: whoever blocked it (or, when an agent or the system did, its
      // creator) while they may act, otherwise owners and admins (ADR-0098)
      if (want('blocked_task')) {
        for (const b of await blockedTasks(trx, { taskId: rid, ...where })) {
          if (!receivesFollowUp(b.followUp, scope.userId, callerRole)) continue;
          const stranded = b.followUp.stranded;
          const who =
            b.as === 'blocker'
              ? 'The person who blocked it'
              : `It was blocked by ${b.actor_type === 'agent' ? 'an AI employee' : 'the system'}, and the person who created it`;
          add(
            {
              kind: 'blocked_task',
              approvalKind: null,
              record: { type: 'task', id: b.id, title: b.title },
              detail: stranded
                ? `Blocked: ${b.reason}. ${who} ${b.followUp.strandedText}, so it falls to admins and owners. Resolve the blocker and move the task back to ready.`
                : `Blocked: ${b.reason}. Resolve the blocker and move the task back to ready.`,
              actor: stranded ? role('admin') : you,
              runId: null,
              waitingSince: iso(b.created_at),
              link: { resource: 'task', id: b.id, tab: null, anchor: null },
              transitionId: b.transition_id,
              ...(stranded
                ? { routedFrom: { userId: b.followUp.responsible, as: b.as, reason: stranded } }
                : {}),
            },
            b.company_id,
            b.project_id,
          );
        }
      }

      // ---- failed handoffs: the latest run intent of an open task failed and nothing replaced it
      if (want('failed_handoff') && can(callerRole, 'run.start')) {
        const handoffs = await failedHandoffs(trx, rid ? { taskId: rid } : {});
        for (const f of handoffs) {
          const authorMay =
            f.author_state === 'active' && isRole(f.author_role) && can(f.author_role, 'run.start');
          if (authorMay && f.created_by !== scope.userId) continue;
          const reason = (f.failure_reason ?? 'no reason was recorded').replace(/\.$/, '');
          add(
            {
              kind: 'failed_handoff',
              approvalKind: null,
              record: { type: 'task', id: f.id, title: f.title },
              detail: authorMay
                ? `The run you authorized for ${f.agent_name} did not start: ${reason}. Start it now or authorize it again.`
                : `A run authorized for ${f.agent_name} did not start, and the person who authorized it can no longer start runs: ${reason}. Start it now or authorize it again.`,
              actor: authorMay ? you : role('member'),
              runId: null,
              waitingSince: iso(f.failed_at ?? new Date(0)),
              link: { resource: 'task', id: f.id, tab: null, anchor: 'handoff' },
            },
            f.company_id,
            f.project_id,
          );
        }
      }

      // ---- expired authorizations (ADR-0174): an active intent past its expiry, with no bound
      // run, while the work it waits for is still open. Derived here; nothing is recorded. The
      // failed-handoff routing: its author while they hold run.start, otherwise anyone who does.
      if (want('authorization_expired') && can(callerRole, 'run.start')) {
        for (const x of await expiredAuthorizations(trx, {
          ...(rid ? { taskId: rid } : {}),
          ...(f.company ? { companyId: f.company } : {}),
          ...(f.project ? { projectId: f.project } : {}),
        })) {
          const authorMay =
            x.author_state === 'active' && isRole(x.author_role) && can(x.author_role, 'run.start');
          if (authorMay && x.created_by !== scope.userId) continue;
          const others =
            x.open_blockers > 1 ? ` and ${x.open_blockers - 1} other open task(s)` : '';
          add(
            {
              kind: 'authorization_expired',
              approvalKind: null,
              record: { type: 'task', id: x.id, title: x.title },
              detail: authorMay
                ? `The run you authorized for ${x.agent_name} expired while the task still waits for "${x.blocker_title}"${others}, so it will not start when that work is accepted. Review the terms and renew it.`
                : `A run authorized for ${x.agent_name} expired while the task still waits for "${x.blocker_title}"${others}, and the person who authorized it can no longer start runs. Review the terms and renew it.`,
              actor: authorMay ? you : role('member'),
              runId: null,
              waitingSince: iso(x.expires_at),
              link: { resource: 'task', id: x.id, tab: null, anchor: 'handoff' },
              authorization: {
                intentId: x.intent_id,
                agentId: x.agent_id,
                agentName: x.agent_name,
                expiredAt: iso(x.expires_at),
                authorizedBy: x.created_by,
                blocker: { taskId: x.blocker_id, title: x.blocker_title, state: x.blocker_state },
                openBlockers: x.open_blockers,
              },
            },
            x.company_id,
            x.project_id,
          );
        }
      }

      // ---- open tasks whose named reviewer can no longer decide the review (ADR-0094)
      if ((callerRole === 'owner' || callerRole === 'admin') && want('reviewer_unavailable')) {
        for (const r of await unavailableReviewers(trx, { taskId: rid, ...where }))
          add(
            {
              kind: 'reviewer_unavailable',
              approvalKind: null,
              record: { type: 'task', id: r.id, title: r.title },
              detail:
                r.state === 'in_review'
                  ? `Agent work waits for a review nobody can decide: the named reviewer ${r.detail}. Reassign the review.`
                  : `The named reviewer ${r.detail}, so this task's review could not be decided. Reassign the review.`,
              actor: role('admin'),
              runId: null,
              waitingSince: iso(r.updated_at),
              link: { resource: 'task', id: r.id, tab: null, anchor: 'reviewer' },
            },
            r.company_id,
            r.project_id,
          );
      }

      // ---- requested rework whose replacement run has not started (ADR-0112)
      if (want('rework_requested') && can(callerRole, 'run.start'))
        for (const r of await reworkRequests(trx, rid ? { taskId: rid } : {})) {
          if (!receivesRework(r, scope.userId, callerRole)) continue;
          const refused = r.dispatchRefused
            ? `The replacement run did not start: ${r.dispatchRefused.replace(/\.$/, '')}. `
            : '';
          const who = r.stranded
            ? ` The person who ${r.as === 'run_initiator' ? 'started the reviewed run' : 'created the task'} ${r.strandedText}, so it falls to admins and owners.`
            : r.passedOver
              ? ` The person who started the reviewed run ${reworkReasonText(r.passedOver.reason)}, so it falls to you as the task's creator.`
              : r.as === 'task_creator'
                ? ' No reviewed run was named, so it falls to you as the task’s creator.'
                : '';
          add(
            {
              kind: 'rework_requested',
              approvalKind: null,
              record: { type: 'task', id: r.taskId, title: r.title },
              detail: `${refused}A reviewer sent ${r.as === 'run_initiator' && !r.stranded ? 'the run you started' : 'this work'} back for changes. Start the replacement run when you are ready; it is given the note and cited evidence.${who}`,
              actor: r.stranded ? role('admin') : you,
              runId: r.reviewedRunId,
              waitingSince: iso(r.createdAt),
              link: { resource: 'task', id: r.taskId, tab: null, anchor: 'rework' },
              transitionId: r.transitionId,
              rework: {
                reviewerUserId: r.reviewerUserId,
                note: r.note,
                reviewedRunId: r.reviewedRunId,
                agentId: r.agentId,
                evidence: r.evidence.map((e) => ({
                  id: e.id,
                  evidenceType: e.evidenceType,
                  origin: e.origin,
                  observedAt: e.observedAt ? iso(e.observedAt) : null,
                })),
                continueFrom: r.continueFrom,
                dispatchRefused: r.dispatchRefused,
              },
              ...(r.stranded
                ? { routedFrom: { userId: r.responsible, as: r.as, reason: r.stranded } }
                : {}),
            },
            r.companyId,
            r.projectId,
          );
        }
      return [...out.values()];
    });
  }
}

/**
 * Open consumer migrations (ADR-0077) whose migration task was accepted, or cancelled where the
 * consumer may record that it stopped using the interface (no other live pin of it there), on
 * a version that is deprecated and not yet retired. Each says what completing still needs:
 * the replacement pin in the migration's environment (naming a pin that exists only elsewhere)
 * and the consumer evidence from that environment. Completion, removal or an executed retirement
 * exception closes the migration, which drops it from the next read.
 */
/** The live production deployment of each application: its latest succeeded one. */
function liveProduction(trx: Transaction<Schema>, deploymentId?: string, companyId?: string) {
  let q = trx
    .selectFrom('deployments')
    .selectAll()
    .where('environment', '=', 'production')
    .where('status', '=', 'succeeded');
  if (companyId) q = q.where('company_id', '=', companyId);
  // One deployment's application only (ADR-0112): whether that deployment is still its live one.
  if (deploymentId)
    q = q.where(
      'application_id',
      '=',
      trx
        .selectFrom('deployments as x')
        .select('x.application_id')
        .where('x.id', '=', deploymentId),
    );
  return q
    .distinctOn('application_id')
    .orderBy('application_id')
    .orderBy(sql`finished_at DESC NULLS LAST`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
}

/** Applications with their on-call person's membership, for routing live-release items. */
async function responders(trx: Transaction<Schema>, ids: string[]) {
  const appIds = [...new Set(ids)];
  const rows = await trx
    .selectFrom('applications as a')
    .leftJoin('memberships as m', (j) =>
      j.onRef('m.tenant_id', '=', 'a.tenant_id').onRef('m.user_id', '=', 'a.on_call_user_id'),
    )
    .select([
      'a.id',
      'a.name',
      'a.owning_project_id',
      'a.on_call_user_id',
      'm.role as on_call_role',
      'm.state as on_call_state',
    ])
    .where(appIds.length ? sql<boolean>`a.id = ANY(${appIds}::uuid[])` : sql<boolean>`false`)
    .execute();
  return new Map(rows.map((a) => [a.id, a]));
}

/** The on-call person acts while an active member who may record checks (`signal.write`). */
const onCallResponder = (a: {
  on_call_user_id: string | null;
  on_call_state: string | null;
  on_call_role: string | null;
}) =>
  !!a.on_call_user_id &&
  a.on_call_state === 'active' &&
  isRole(a.on_call_role) &&
  can(a.on_call_role, 'signal.write');

/** The on-call person, or otherwise admins and owners (ADR-0072). */
const routedToCaller = (
  a: { on_call_user_id: string | null },
  onCall: boolean,
  userId: string,
  callerRole: Role,
) => (onCall ? a.on_call_user_id === userId : callerRole === 'owner' || callerRole === 'admin');

const routingNote = (a: { on_call_user_id: string | null }, onCall: boolean) =>
  onCall
    ? ' You are on call for this application.'
    : a.on_call_user_id
      ? ' Its on-call person can no longer record checks, so it falls to admins and owners.'
      : ' No on-call person is set for this application, so it falls to admins and owners.';

async function migrationsReady(
  trx: Transaction<Schema>,
  migrationId: string | undefined,
  where: { companyId?: string | undefined; projectId?: string | undefined },
) {
  let openQuery = trx
    .selectFrom('consumer_migrations as m')
    .innerJoin('tasks as t', 't.id', 'm.migration_task_id')
    .innerJoin('interface_versions as v', 'v.id', 'm.interface_version_id')
    .innerJoin('interfaces as i', 'i.id', 'v.interface_id')
    .innerJoin('dependency_edges as e', 'e.id', 'm.edge_id')
    .innerJoin('applications as a', 'a.id', 'm.consumer_application_id')
    .select([
      'm.id',
      'm.company_id',
      'm.edge_id',
      'm.consumer_application_id',
      'a.name as consumer_name',
      'a.owning_project_id',
      'e.environment',
      'v.semantic_version',
      'v.interface_id',
      'i.name as interface_name',
      't.state as task_state',
      't.updated_at as task_closed_at',
    ])
    .where('m.status', 'in', ['pending', 'in_progress'])
    .where('v.lifecycle', '=', 'deprecated')
    .where('t.state', 'in', ['accepted', 'cancelled']);
  if (migrationId) openQuery = openQuery.where('m.id', '=', migrationId);
  if (where.companyId) openQuery = openQuery.where('m.company_id', '=', where.companyId);
  if (where.projectId) openQuery = openQuery.where('a.owning_project_id', '=', where.projectId);
  const open = await openQuery.execute();
  if (!open.length) return [];
  // Live, declared or verified pins of these consumers on these interfaces, in any environment.
  const pins = await trx
    .selectFrom('dependency_edges as d')
    .innerJoin('interface_versions as v', 'v.id', 'd.interface_version_id')
    .select([
      'd.id',
      'd.consumer_application_id',
      'd.environment',
      'v.interface_id',
      'v.semantic_version',
      'v.lifecycle',
    ])
    .where('d.consumer_application_id', 'in', [
      ...new Set(open.map((m) => m.consumer_application_id)),
    ])
    .where('v.interface_id', 'in', [...new Set(open.map((m) => m.interface_id))])
    .where('d.retired_at', 'is', null)
    .where('d.provenance', '<>', 'inferred_candidate')
    .orderBy('v.semantic_version')
    .execute();
  const active = await trx
    .selectFrom('interface_versions')
    .select(['interface_id', 'semantic_version'])
    .where('interface_id', 'in', [...new Set(open.map((m) => m.interface_id))])
    .where('lifecycle', '=', 'active')
    .orderBy('semantic_version')
    .execute();
  const out: {
    id: string;
    companyId: string;
    projectId: string;
    interfaceId: string;
    title: string;
    detail: string;
    since: Date;
  }[] = [];
  for (const m of open) {
    const env = m.environment;
    const mine = pins.filter(
      (p) =>
        p.consumer_application_id === m.consumer_application_id &&
        p.interface_id === m.interface_id,
    );
    // Removal is possible only while no other pin of the interface remains in that environment.
    const others = mine.filter((p) => p.environment === m.environment && p.id !== m.edge_id);
    const replacements = others.filter((p) => p.lifecycle === 'active');
    const iface = m.interface_name;
    const consumer = m.consumer_name;
    let detail: string;
    if (m.task_state === 'cancelled') {
      if (others.length) continue;
      detail = `The migration task was cancelled. If ${consumer} no longer uses ${iface} in ${env}, record it as no longer used, citing evidence from ${env}; this retires the old dependency.`;
    } else if (replacements[0]) {
      detail = `Migration task accepted. ${consumer} depends on ${iface} ${replacements[0].semantic_version} in ${env}. Complete the migration with passing consumer tests from ${env}; this retires the dependency on ${m.semantic_version}.`;
    } else {
      const elsewhere = mine.filter(
        (p) => p.environment !== m.environment && p.lifecycle === 'active',
      );
      const candidates = active
        .filter((v) => v.interface_id === m.interface_id)
        .map((v) => v.semantic_version);
      const pinNeeded = candidates.length
        ? `Record ${consumer}'s dependency on an active version of ${iface} (${candidates.join(', ')}) in ${env}`
        : `${iface} has no active version to migrate onto; publish one and record ${consumer}'s dependency on it in ${env}`;
      const found = elsewhere.length
        ? ` ${consumer} depends on ${[...new Set(elsewhere.map((p) => `${iface} ${p.semantic_version}`))].join(', ')} only in ${[...new Set(elsewhere.map((p) => p.environment))].join(', ')}, not in ${env}.`
        : ` No replacement dependency is recorded for ${consumer} in ${env}.`;
      const orRemove = others.length
        ? ''
        : ` If it no longer uses ${iface}, record it as no longer used instead.`;
      detail = `Migration task accepted.${found} ${pinNeeded}, then complete it with passing consumer tests from ${env}.${orRemove}`;
    }
    out.push({
      id: m.id,
      companyId: m.company_id,
      projectId: m.owning_project_id,
      interfaceId: m.interface_id,
      title: `${consumer} off ${iface} ${m.semantic_version} (${env})`,
      detail,
      since: m.task_closed_at,
    });
  }
  return out;
}

/** The approval center's item as a queue item; who may act follows the record's own rule. */
function approvalItem(
  a: Approval,
  approverRole: 'owner' | 'admin' | 'member' | undefined,
): Omit<Item, 'company' | 'project'> {
  const base = {
    kind: 'approval' as const,
    approvalKind: a.kind,
    detail: a.detail,
    runId: null,
    waitingSince: a.requestedAt,
  };
  switch (a.kind) {
    case 'change_proposal':
      return {
        ...base,
        record: { type: 'change_proposal', id: a.id, title: a.title },
        actor: role('admin'),
        link: {
          resource: 'interface',
          id: a.subject.interfaceId ?? a.id,
          tab: 'proposals',
          anchor: null,
        },
      };
    case 'access_grant':
      return {
        ...base,
        record: { type: 'access_grant', id: a.id, title: a.title },
        actor: role('admin'),
        link: {
          resource: 'application',
          id: a.subject.applicationId ?? a.id,
          tab: 'access',
          anchor: null,
        },
      };
    case 'gated_action':
      return {
        ...base,
        record: { type: 'approval_request', id: a.id, title: a.title },
        actor: role(approverRole ?? 'admin'),
        link: { resource: 'approval_request', id: a.id, tab: null, anchor: null },
      };
    default:
      return {
        ...base,
        record: { type: 'capability_request', id: a.id, title: a.title },
        actor: role(a.kind === 'capability_verification' ? 'member' : 'admin'),
        link: { resource: 'capability_request', id: a.id, tab: null, anchor: null },
      };
  }
}
