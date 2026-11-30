import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { z } from 'zod';
import {
  PushPayload,
  queueLinkPath,
  type WorkQueueItem,
  type WorkQueueKind,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import { isRole, type Role } from '@aicos/domain';
import {
  guardedRequest,
  NetworkRefused,
  OutboundError,
  subscriptionNetPolicy,
} from '@aicos/integrations';
import {
  currentReviewHandoff,
  membershipRole,
  migrationReadiness,
  isStrandedEpisode,
  persistentUnknownOutcome,
  questionEpisodeOf,
  strandedEpisode,
  reviewHandoffOf,
  reworkTransitionOf,
  stagingInvalidationEpisode,
  withServiceTx,
  withTenantTx,
  withUserTx,
  type DB as Schema,
  type PushKind,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, LOGGER } from '../tokens.js';
import type { Env } from '../config/env.js';
import { WorkQueueService } from '../operations/work-queue.service.js';
import { taskStateEpisode } from '../operations/stranded-work.js';
import {
  planReadyEpisodeCurrent,
  planTakeoverHold,
  planTakeoverOf,
} from '../operations/plan-ready.js';
import { DeploymentVerificationService } from '../releases/verification.service.js';
import { pushRequest } from './web-push.js';
import {
  reviewAnswerAlert,
  reviewAnswerSeen,
  reviewQuestionEpisode,
  reviewReturnAlert,
} from './review-question-push.js';
import { knowledgeReopenedAlert, knowledgeReopenedTag } from './knowledge-reopened-push.js';

type Item = z.infer<typeof WorkQueueItem>;
type QueueKind = z.infer<typeof WorkQueueKind>;

export interface PushPass {
  claimed: number;
  sent: number;
  skipped: number;
  failed: number;
  gone: number;
  /** Explicit transient rejections (429, 503) rescheduled on the same row (ADR-0109). */
  retried: number;
}

const BATCH = 50;
const LEASE_SECONDS = 60;
/** An item that waited this long for a sender is no longer news; it stays in the queue. */
const MAX_AGE_MS = 60 * 60 * 1000;
/** How long the push service may hold the message for an offline browser. */
const TTL_SECONDS = 4 * 3600;
/** ADR-0109: HTTP attempts per delivery, across explicit transient rejections. */
export const PUSH_MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;
const RETRY_MIN_MS = 1_000;
/** The push service's explicit "try again later" answers; nothing else is retried. */
const RETRYABLE = new Set([429, 503]);

/**
 * A `Retry-After` value (RFC 9110 §10.2.3: delay-seconds or an HTTP-date) as a delay from
 * `now`, or null when absent or not one of those forms.
 */
export function retryAfterMs(header: string | undefined, now: number): number | null {
  const v = header?.trim();
  if (!v) return null;
  if (/^\d{1,9}$/.test(v)) return Number(v) * 1000;
  if (!/[a-z]/i.test(v)) return null;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * When to try a delivery again after an explicit transient rejection (ADR-0109), or null when it
 * must stop: `attempts` HTTP attempts were made (this one included) and the cap is reached, or
 * the next attempt would fall outside the freshness window that began when the delivery was
 * planned (`createdAt`, kept across retries). The push service's `Retry-After` wins over the
 * exponential backoff (30 s, 1, 2, 4 min …, at most 15 min); at least one second apart.
 */
export function pushRetryAt(opts: {
  attempts: number;
  createdAt: Date;
  now: number;
  retryAfter?: string | undefined;
}): Date | null {
  if (opts.attempts >= PUSH_MAX_ATTEMPTS) return null;
  const backoff = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, opts.attempts - 1), RETRY_MAX_MS);
  const delay = Math.max(retryAfterMs(opts.retryAfter, opts.now) ?? backoff, RETRY_MIN_MS);
  const at = opts.now + delay;
  return at > opts.createdAt.getTime() + MAX_AGE_MS ? null : new Date(at);
}

/** Generic lock-screen text: the kind and the company, never a title or other content. */
const TEXT: Record<QueueKind, string> = {
  approval: 'A decision is waiting for you in',
  task_review: 'A task needs your review in',
  failed_run: 'A run you started failed in',
  blocked_task: 'A blocked task is waiting for you in',
  failed_handoff: 'An authorized run did not start in',
  // ADR-0174: not pushed (derived on read, nothing records it); listed so the table is complete.
  authorization_expired: 'An authorization to start a run expired in',
  verification_due: 'A production release needs a post-release check in',
  migration_ready: 'A consumer migration is ready to complete in',
  staging_invalidated: 'A live release’s staging evidence no longer holds in',
  // Not pushed either (ADR-0094); listed so the text table stays complete.
  reviewer_unavailable: 'A review needs a new reviewer in',
  // ADR-0101: its own opt-in; the click opens the exact draft (`?draft=<id>#plan-h`).
  plan_ready: 'A task plan is ready for your decision in',
  // ADR-0103: its own opt-in; the reason stays on the authenticated page.
  plan_failed: 'A task plan could not be generated in',
  // ADR-0134: owners' own opt-in, once per persistent unknown period; opens the outcome panel.
  run_outcome_unknown: 'A run’s outcome is still unknown in',
  // ADR-0117: its own opt-in; the reviewer's note and evidence stay on the authenticated page.
  rework_requested: 'Requested rework is waiting for you to start in',
  // ADR-0125: its own opt-in; the question text stays on the authenticated page.
  capability_question: 'A provider question is waiting for your answer in',
  // ADR-0130: delivered under the `capability_question` opt-in; nothing about the question.
  capability_question_stranded: 'A provider question needs an owner to reassign it in',
  // ADR-0163: owners' and admins' own opt-in, once per stored conflict; the issue text and both
  // snapshots stay on the authenticated page, which opens that conflict's side-by-side form.
  tracker_conflict: 'A GitHub issue sync conflict waits for a decision in',
  // ADR-0168: "Question for you", its own opt-in, once per question; the question text stays on
  // the authenticated page, which opens that exact question.
  review_question: 'A reviewer has a question for you about review evidence in',
  // ADR-0181: not pushed (derived on read); listed so the text table stays complete.
  knowledge_correction: 'Accepted work waits for a review of a knowledge correction in',
};
/** ADR-0168: "Answer ready" for the reviewer who asked; the answer stays on the task page. */
const ANSWER_TEXT = 'A teammate answered your review question in';
/** ADR-0183: "Question returned" for the reviewer who asked; the reason stays on the task page. */
const RETURNED_TEXT = 'A teammate returned your review question to you in';
/**
 * ADR-0186: "Accepted work reopened" for a reviewer named on an affected acceptance; the version,
 * its correction and the task titles stay on the authenticated page.
 */
const REOPENED_TEXT = 'Accepted work you reviewed needs a look after a knowledge correction in';
/** ADR-0178: the recorded skip reason once the reviewer marked that answer seen. */
export const ALREADY_SEEN = 'already seen';
/** ADR-0193: the recorded skip reason while the subscriber paused this browser. */
export const DEVICE_PAUSED = 'device paused';
/** A `verification_due` item whose deciding check failed (ADR-0076, link anchor `recovery`). */
const FAILED_CHECK_TEXT = 'A production release failed its post-release check in';
/** ADR-0098: a failed run that fell to owners and admins; the reader did not start it. */
const STRANDED_FAILED_TEXT = 'A failed run needs someone to act in';
/** ADR-0117: requested rework that fell to owners and admins; the reader was not asked. */
const STRANDED_REWORK_TEXT = 'Requested rework needs someone to start it in';
/** ADR-0104: open work a suspension just handed to the reader (an owner or admin). */
const TAKEOVER_TEXT = 'Open work from a suspended teammate is now yours in';

/** A takeover alert whose suspension was ended (reinstated) or replaced by a later one. */
const TAKEOVER_ENDED = 'the suspension it hands over no longer applies';

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TAKEOVER = new RegExp(`^takeover:(${UUID_RE}):(task:${UUID_RE}:.+)$`);
/**
 * A takeover delivery's suspension and the task episode it hands over (ADR-0104; planned by
 * apps/worker push-plan `takeoverEpisode`), or null for any other episode.
 */
export function takeoverOf(episode: string): { suspensionId: string; taskEpisode: string } | null {
  const [, suspensionId, taskEpisode] = TAKEOVER.exec(episode) ?? [];
  return suspensionId && taskEpisode ? { suspensionId, taskEpisode } : null;
}

/**
 * The work-queue kind a delivery stands for. A failed handoff (ADR-0056) is delivered under the
 * `failed_run` opt-in; its episode names the intent (`run_intent:<id>`, apps/worker push-plan).
 */
export function queueKindOf(kind: PushKind, episode: string): QueueKind | null {
  // ADR-0168: an answer for its reviewer is no work-queue item (`reviewAnswerAlert`); nor is a
  // returned question (ADR-0183, `reviewReturnAlert`): it is on the reviewer's review row.
  // ADR-0186: nor is "Accepted work reopened" (`knowledgeReopenedAlert`): the shared
  // `knowledge_correction` item stays for teammates; this alert is the reviewer's own.
  if (kind === 'review_answer' || kind === 'review_returned' || kind === 'knowledge_reopened')
    return null;
  if (kind === 'failed_run' && episode.startsWith('run_intent:')) return 'failed_handoff';
  // ADR-0130: a stranded question is an owner's recovery item, under the question opt-in.
  if (kind === 'capability_question' && isStrandedEpisode(episode))
    return 'capability_question_stranded';
  return kind;
}
const company = (name: string) => (name.length > 60 ? `${name.slice(0, 59)}…` : name);

/**
 * The same app path the web queue links to (queueLinkPath, shared with apps/web queueHref):
 * page, tab and the action's anchor (ADR-0096).
 */
export function itemPath(tenantId: string, item: Pick<Item, 'link' | 'record'>): string {
  return queueLinkPath(tenantId, item.link, item.record.id);
}

/** The encrypted payload for one queue item; validated, so its URL is always an app path. */
export function payloadFor(
  tenantId: string,
  item: Item,
  takeover = false,
): z.infer<typeof PushPayload> {
  return PushPayload.parse({
    title: 'AI Company OS',
    body: `${
      takeover
        ? TAKEOVER_TEXT
        : item.link.anchor === 'recovery'
          ? FAILED_CHECK_TEXT
          : item.kind === 'failed_run' && item.routedFrom
            ? STRANDED_FAILED_TEXT
            : item.kind === 'rework_requested' && item.routedFrom
              ? STRANDED_REWORK_TEXT
              : TEXT[item.kind]
    } ${company(item.company.name)}.`,
    url: itemPath(tenantId, item),
    tag: `${item.kind}:${item.record.id}`,
  });
}

interface Claimed {
  id: string;
  subscription_id: string;
  kind: PushKind;
  episode: string;
  record_id: string;
  created_at: Date;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  kinds: PushKind[];
  attempts: number;
}

type Outcome =
  | { status: 'sent'; code: number }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string; code: number | null }
  | { status: 'gone'; code: number }
  | { status: 'retried'; reason: string; code: number; notBefore: Date };

/**
 * Push sender (ADR-0058). The outbox relay plans pending deliveries; this loop sends them, in the
 * same leased-claim pattern as the reconciliation scheduler (ADR-0037), so every API process may
 * run it. For each delivery, at send time:
 *
 * 1. The subscriber must still be an active member — the same check TenantGuard makes for a
 *    request (membershipRole under their own identity).
 * 2. The item must be in the subscriber's own work queue now: WorkQueueService.item, the queue's
 *    own predicates and routing read for this one record and kind (ADR-0112: never a walk through
 *    pages of the queue, so a large backlog cannot hide it), evaluated exactly as their
 *    GET /work-queue would be (their role, RLS as them), so whoever the queue
 *    would not show the item to is never notified (approval separation of duties, the task
 *    creator never reviewing their own work, the failed run's starter, the blocker, a failed
 *    handoff's author while they may still start runs). A `failed_run` delivery whose episode
 *    names a run intent is looked up as a `failed_handoff` item (`queueKindOf`). A
 *    `verification_due` delivery is sent only while its episode is still the deployment's
 *    current one (ADR-0072); a `staging_invalidated` one only while its invalidation is still
 *    the deployment's current unaddressed one, and a `migration_ready` one only while the
 *    migration is still in that readiness episode (ADR-0096). A `plan_ready` one is sent while its
 *    draft is still ready from that generation and in the subscriber's queue: the creator's
 *    (owners' and admins' once the creator can no longer apply plans), not dismissed by them at
 *    the draft's current version (ADR-0095, ADR-0101). A `rework_requested` one only while the
 *    subscriber's item is still the rework its episode names (`rework:<transition>`, ADR-0117). A
 *    `capability_question` one only while the subscriber still holds that question in that
 *    assignment (`question:<decision>:<assignment|requester>`, ADR-0125). A `run_outcome_unknown` one only
 *    while the run is still in the unknown period its episode names (`outcome_unknown:<period>`),
 *    to an owner whose queue still shows it (ADR-0134). A `tracker_conflict` one only while the
 *    stored conflict its episode names is open and the subscriber may resolve it (ADR-0163). A
 *    `review_question` one only while that question is still open, asked of the subscriber, in
 *    the review the task is in now with the reviewer who asked (the queue's own item); a
 *    `review_answer` one, which is no queue item, only while the subscriber asked it, it is
 *    answered and the task is still in that review with them as its named reviewer
 *    (`reviewAnswerAlert`, ADR-0168); a `review_returned` one, no queue item either, only while
 *    the subscriber asked it, it is still open and returned, and the task is still in that review
 *    with them as its named reviewer (`reviewReturnAlert`, ADR-0183).
 * 3. The message is generic text plus the queue link's same-origin app path (page, tab and
 *    anchor, so the click lands on the action), encrypted to the browser; the
 *    request goes through the guarded HTTP client (public addresses only). A 404/410 from the
 *    push service removes the subscription. An explicit transient rejection (429, 503) keeps the
 *    same row pending for a bounded retry (`pushRetryAt`, honoring `Retry-After` inside the
 *    freshness window, ADR-0109), re-checked in full on every attempt; any other failure, and a
 *    timeout or network error (it may have been delivered), is recorded and not retried: the
 *    item stays in the queue, which is the source of truth. A review handoff delivery
 *    (ADR-0109) is sent only while the subscriber is still the reviewer named at that
 *    assignment, in the same review entry, and was not already alerted for that entry.
 */
@Injectable()
export class PushSender {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
    @Inject(WorkQueueService) private readonly queue: WorkQueueService,
    @Inject(DeploymentVerificationService)
    private readonly verification: DeploymentVerificationService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  /**
   * Whether a verification follow-up's episode is still the deployment's current one (ADR-0072):
   * a delivery planned for a check that has since been corrected is not sent, even when the
   * correction is itself due again (that is its own episode, with its own delivery).
   */
  private async currentEpisode(scope: TenantScope, deploymentId: string, episode: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const d = await trx
        .selectFrom('deployments')
        .selectAll()
        .where('id', '=', deploymentId)
        .executeTakeFirst();
      if (!d) return false;
      return (await this.verification.followUps(trx, [d])).get(d.id)?.episode === episode;
    });
  }

  /**
   * Whether a delivery's episode is still current (ADR-0072, ADR-0096): the queue may show the
   * same record for a later episode (a newer invalidation, a correction due again), which has
   * its own delivery; this one is then not sent.
   */
  private async episodeCurrent(
    scope: TenantScope,
    d: Pick<Claimed, 'kind' | 'episode' | 'record_id' | 'user_id'>,
    item: Item,
  ): Promise<boolean> {
    // ADR-0117: a rework delivery is current while the subscriber's item is still that rework
    // (the same transition); a newer rework is its own episode, with its own delivery.
    if (d.kind === 'rework_requested') return item.transitionId === reworkTransitionOf(d.episode);
    // ADR-0125: a question delivery is current while the subscriber's item is still that question
    // in that assignment; a handoff is a new episode for the new holder, with its own delivery.
    // ADR-0130: a stranded question's delivery is current while the owner's recovery item still
    // names that question, assignment and loss of eligibility (a later suspension is its own).
    if (d.kind === 'capability_question' && isStrandedEpisode(d.episode)) {
      const s = item.question?.stranded;
      return (
        !!s &&
        !!item.question &&
        strandedEpisode(
          { decisionId: item.question.decisionId, assignment: item.question.assignment ?? null },
          s,
        ) === d.episode
      );
    }
    if (d.kind === 'capability_question') {
      const ep = questionEpisodeOf(d.episode);
      return (
        !!ep &&
        item.question?.decisionId === ep.decisionId &&
        (item.question.assignment?.id ?? null) === ep.assignmentId
      );
    }
    // ADR-0134: current while the run is still in that very unknown period, seen at least twice
    // in a row; a healthy observation, recovery or closure ends it (a later period is its own).
    if (d.kind === 'run_outcome_unknown')
      return withTenantTx(
        this.db,
        scope,
        async (trx) => (await persistentUnknownOutcome(trx, d.record_id))?.episode === d.episode,
      );
    // ADR-0163: one stored conflict is the episode. The one-record queue lookup already found it
    // open and resolvable by the subscriber; a later conflict on the same link is its own record.
    if (d.kind === 'tracker_conflict')
      return (
        item.tracker?.conflictId === d.record_id && d.episode === `tracker_conflict:${d.record_id}`
      );
    // ADR-0168: one question is the episode. The one-record queue lookup already found it open,
    // asked of the subscriber, in the review the task is in now with the reviewer who asked.
    if (d.kind === 'review_question')
      return (
        item.record.id === d.record_id &&
        d.episode === reviewQuestionEpisode('review_question', d.record_id)
      );
    if (d.kind === 'verification_due') return this.currentEpisode(scope, d.record_id, d.episode);
    if (d.kind === 'staging_invalidated')
      return withTenantTx(this.db, scope, async (trx) => {
        const dep = await trx
          .selectFrom('deployments')
          .selectAll()
          .where('id', '=', d.record_id)
          .executeTakeFirst();
        return !!dep && (await stagingInvalidationEpisode(trx, dep)) === d.episode;
      });
    if (d.kind === 'migration_ready')
      return withTenantTx(
        this.db,
        scope,
        async (trx) => (await migrationReadiness(trx, d.record_id))?.episode === d.episode,
      );
    // ADR-0101: one generation per draft (`plan:<draft>:<planning run>`, apps/worker push-plan);
    // ADR-0139: until it is handed off, then only the latest handoff (`…:review:<assignment>`).
    if (d.kind === 'plan_ready')
      return withTenantTx(this.db, scope, (trx) =>
        planReadyEpisodeCurrent(trx, d.record_id, d.episode),
      );
    // ADR-0103: one failed generation per draft (`plan_failed:<draft>:<planning run>`).
    if (d.kind === 'plan_failed')
      return withTenantTx(this.db, scope, async (trx) => {
        const p = await trx
          .selectFrom('plan_drafts')
          .select(['id', 'status', 'planning_run_id'])
          .where('id', '=', d.record_id)
          .executeTakeFirst();
        return p?.status === 'failed' && `plan_failed:${p.id}:${p.planning_run_id}` === d.episode;
      });
    // ADR-0109: a review handoff is current while the task is still in that review entry and the
    // subscriber is still the reviewer named at that assignment version.
    if (d.kind === 'task_review' && reviewHandoffOf(d.episode))
      return withTenantTx(this.db, scope, async (trx) => {
        const h = await currentReviewHandoff(trx, d.record_id);
        return h?.episode === d.episode && h.reviewerUserId === d.user_id;
      });
    // ADR-0098: a failed or blocked task's episode is its transition into that state; a retry
    // that failed again, or an unblock that was blocked again, has its own delivery.
    // ADR-0156: so is an ordinary review's: a task that went through rework and entered review
    // again is a new review with its own delivery, even for the same reviewer. A title edit
    // records no transition, so it leaves the review (and its alert) current.
    if (
      (d.kind === 'failed_run' && !d.episode.startsWith('run_intent:')) ||
      d.kind === 'blocked_task' ||
      d.kind === 'task_review'
    )
      return withTenantTx(
        this.db,
        scope,
        async (trx) =>
          (await taskStateEpisode(trx, d.record_id)) ===
          (takeoverOf(d.episode)?.taskEpisode ?? d.episode),
      );
    return true;
  }

  /**
   * ADR-0153 "Open current action": the queue destination one recorded delivery still stands for,
   * for its subscriber now, or null once that work ended. The same checks the sender makes before
   * a request (`process`): the subscriber is an active member; the record is in their own work
   * queue for that kind (the one-record queue predicate, as their GET /work-queue would show it);
   * the delivery's episode is still the record's current one (so an old alert never points at a
   * later handoff, rework or verification episode of the same record); and a takeover alert's
   * suspension still applies. The path is the queue's own (`itemPath`, as in My Work). Nothing
   * is sent or recorded: the delivery's stored outcome is untouched.
   */
  async currentAction(
    tenantId: string,
    d: Pick<Claimed, 'id' | 'subscription_id' | 'kind' | 'episode' | 'record_id' | 'user_id'>,
  ): Promise<string | null> {
    const scope = { tenantId, userId: d.user_id };
    const role = await withUserTx(this.db, d.user_id, (trx) => membershipRole(trx, tenantId));
    if (!role || !isRole(role) || !can(role, 'tenant.read')) return null;
    const kind = queueKindOf(d.kind, d.episode);
    if (kind === null) return (await this.questionAlert(scope, role, d))?.path ?? null;
    const item = await this.queue.item(scope, role, kind, d.record_id);
    if (!item || !(await this.episodeCurrent(scope, d, item))) return null;
    if (takeoverOf(d.episode)) {
      if ((await this.takeoverHold(tenantId, d, item)) === TAKEOVER_ENDED) return null;
    }
    return itemPath(tenantId, item);
  }

  /**
   * ADR-0104: one alert per owner or admin for taking over a suspended person's follow-up.
   *
   * - A takeover delivery is sent only while the item the subscriber sees fell to them from that
   *   person because they are suspended, in the suspension the delivery names (still open, not
   *   ended by a reinstatement), and only when this subscription was not already sent the same
   *   task episode (the original failure's push, sent to them as a fallback).
   * - An original delivery for a task whose responsible person is suspended is not sent once a
   *   takeover delivery for the same subscription, suspension and task episode exists: the
   *   takeover alert stands for it.
   *
   * Returns the reason to skip, or null to send. The task's episode itself was checked by
   * `episodeCurrent`.
   */
  private async takeoverHold(
    tenantId: string,
    d: Pick<Claimed, 'id' | 'subscription_id' | 'kind' | 'episode'>,
    item: Item,
  ): Promise<string | null> {
    if (d.kind !== 'failed_run' && d.kind !== 'blocked_task') return null;
    const t = takeoverOf(d.episode);
    const from = item.routedFrom;
    if (!t && from?.reason !== 'suspended') return null;
    return withServiceTx(this.db, tenantId, async (trx) => {
      const open =
        from?.reason === 'suspended'
          ? await trx
              .selectFrom('membership_suspensions as s')
              .select('s.id')
              .where('s.user_id', '=', from.userId)
              .where(({ not, exists, selectFrom }) =>
                not(
                  exists(
                    selectFrom('membership_reinstatements as r')
                      .select('r.id')
                      .whereRef('r.tenant_id', '=', 's.tenant_id')
                      .whereRef('r.suspension_id', '=', 's.id'),
                  ),
                ),
              )
              .orderBy('s.created_at', 'desc')
              .orderBy('s.id', 'desc')
              .limit(1)
              .executeTakeFirst()
          : undefined;
      const delivery = (episode: string) =>
        trx
          .selectFrom('push_deliveries')
          .select(['id', 'status'])
          .where('subscription_id', '=', d.subscription_id)
          .where('episode', '=', episode)
          .where('id', '<>', d.id)
          .executeTakeFirst();
      if (!t) {
        if (open && (await delivery(`takeover:${open.id}:${d.episode}`)))
          return 'superseded by the takeover alert';
        return null;
      }
      if (open?.id !== t.suspensionId) return TAKEOVER_ENDED;
      if ((await delivery(t.taskEpisode))?.status === 'sent')
        return 'already alerted for this episode';
      return null;
    });
  }

  /**
   * ADR-0109: a review handoff alert is not sent when this subscription was already alerted for
   * the same review entry by the ordinary review push (the reviewer was eligible before being
   * named): they already know about this review.
   */
  private async handoffHold(tenantId: string, d: Claimed): Promise<string | null> {
    const h = d.kind === 'task_review' ? reviewHandoffOf(d.episode) : null;
    if (!h) return null;
    const prior = await withServiceTx(this.db, tenantId, (trx) =>
      trx
        .selectFrom('push_deliveries')
        .select('id')
        .where('subscription_id', '=', d.subscription_id)
        .where('episode', '=', h.taskEpisode)
        .where('status', '=', 'sent')
        .executeTakeFirst(),
    );
    return prior ? 'already alerted for this review' : null;
  }

  /**
   * ADR-0168, ADR-0183: the destination of a review question alert that is no queue item ("Answer
   * ready", "Question returned") for its subscriber now, or null once it is obsolete. ADR-0186:
   * likewise an "Accepted work reopened" alert.
   */
  private questionAlert(
    scope: TenantScope,
    role: Role,
    d: Pick<Claimed, 'kind' | 'episode' | 'record_id'>,
  ): Promise<{ path: string; companyName: string } | null> {
    if (d.kind === 'review_answer') return reviewAnswerAlert(this.db, scope, role, d);
    if (d.kind === 'review_returned') return reviewReturnAlert(this.db, scope, role, d);
    if (d.kind === 'knowledge_reopened') return knowledgeReopenedAlert(this.db, scope, role, d);
    return Promise.resolve(null);
  }

  /**
   * ADR-0141: the subscription's kinds as they are now, or null once it was revoked: re-read
   * right before the request, on every attempt (a backoff retry included). ADR-0193: with
   * whether it is paused now (its pause end still ahead by the database clock).
   */
  private async liveKinds(
    tenantId: string,
    subscriptionId: string,
  ): Promise<{ kinds: PushKind[]; paused: boolean } | null> {
    const r = await withServiceTx(this.db, tenantId, (trx) =>
      trx
        .selectFrom('push_subscriptions')
        .select(['kinds', sql<boolean>`coalesce(paused_until > now(), false)`.as('paused')])
        .where('id', '=', subscriptionId)
        .executeTakeFirst(),
    );
    return r ? { kinds: r.kinds, paused: r.paused } : null;
  }

  private async send(d: Claimed, payload: string): Promise<Outcome> {
    const vapid = this.env.VAPID;
    if (!vapid) return { status: 'skipped', reason: 'push is not configured' };
    const req = pushRequest(vapid, d, payload, TTL_SECONDS);
    try {
      const r = await guardedRequest({
        url: d.endpoint,
        method: 'POST',
        headers: { ...req.headers, 'user-agent': 'aicos-push' },
        body: req.body,
        policy: subscriptionNetPolicy(this.env.LOOPBACK_INTEGRATIONS),
        timeoutMs: 10_000,
        maxBytes: 4096,
        overflow: 'truncate',
      });
      if (r.status >= 200 && r.status < 300) return { status: 'sent', code: r.status };
      if (r.status === 404 || r.status === 410) return { status: 'gone', code: r.status };
      if (RETRYABLE.has(r.status)) {
        // ADR-0109: the same row is rescheduled; every later attempt re-checks everything.
        const attempts = d.attempts + 1;
        const notBefore = pushRetryAt({
          attempts,
          createdAt: d.created_at,
          now: Date.now(),
          retryAfter: r.headers['retry-after'],
        });
        if (notBefore)
          return {
            status: 'retried',
            reason: `HTTP ${r.status}; retrying`,
            code: r.status,
            notBefore,
          };
        return {
          status: 'failed',
          reason:
            attempts >= PUSH_MAX_ATTEMPTS
              ? `HTTP ${r.status} after ${attempts} attempts`
              : `HTTP ${r.status}; no retry before it expires`,
          code: r.status,
        };
      }
      return { status: 'failed', reason: `HTTP ${r.status}`, code: r.status };
    } catch (e) {
      if (e instanceof NetworkRefused || e instanceof OutboundError)
        return { status: 'failed', reason: e.message.slice(0, 300), code: null };
      throw e;
    }
  }

  private async process(c: { tenant_id: string; delivery_id: string; claim_token: string }) {
    const d = await withServiceTx(this.db, c.tenant_id, (trx) =>
      trx
        .selectFrom('push_deliveries as d')
        .innerJoin('push_subscriptions as s', 's.id', 'd.subscription_id')
        .select([
          'd.id',
          'd.subscription_id',
          'd.kind',
          'd.episode',
          'd.record_id',
          'd.created_at',
          's.user_id',
          's.endpoint',
          's.p256dh',
          's.auth',
          's.kinds',
          'd.attempts',
          sql<boolean>`coalesce(s.paused_until > now(), false)`.as('paused'),
        ])
        .where('d.id', '=', c.delivery_id)
        .where('d.claim_token', '=', c.claim_token)
        .where('d.status', '=', 'pending')
        .executeTakeFirst(),
    );
    if (!d) return null; // the subscription was removed, or another sender took over
    let outcome: Outcome;
    // Whether a request went to the push service (a refused address or a dropped connection
    // included): it counts as an attempt.
    let sent = false;
    if (!d.kinds.includes(d.kind)) outcome = { status: 'skipped', reason: 'kind turned off' };
    else if (Date.now() - d.created_at.getTime() > MAX_AGE_MS)
      outcome = { status: 'skipped', reason: 'expired before sending' };
    // ADR-0193: a paused browser is skipped before any eligibility work, and again (below) right
    // before the request. Final: resuming never replays what the pause skipped.
    else if (d.paused) outcome = { status: 'skipped', reason: DEVICE_PAUSED };
    else if (
      d.kind === 'review_answer' ||
      d.kind === 'review_returned' ||
      d.kind === 'knowledge_reopened'
    ) {
      // ADR-0168: "Answer ready" is no queue item: the reviewer, the review and the answer are
      // rechecked as the subscriber on every attempt, then the opt-in right before the request.
      // ADR-0183: so is "Question returned": the reviewer, the review and the unresolved return.
      // ADR-0186: so is "Accepted work reopened": membership, decision permission, the whole
      // lineage's visibility, the episode's correction and an undecided acceptance of theirs.
      const role = await withUserTx(this.db, d.user_id, (trx) => membershipRole(trx, c.tenant_id));
      const alert =
        role && isRole(role) && can(role, 'tenant.read')
          ? await this.questionAlert({ tenantId: c.tenant_id, userId: d.user_id }, role, d)
          : null;
      if (!role || !isRole(role)) outcome = { status: 'skipped', reason: 'not an active member' };
      else if (!alert) outcome = { status: 'skipped', reason: 'not actionable by the subscriber' };
      else {
        const live = await this.liveKinds(c.tenant_id, d.subscription_id);
        if (!live) return null;
        if (!live.kinds.includes(d.kind))
          outcome = { status: 'skipped', reason: 'kind turned off' };
        else if (live.paused) outcome = { status: 'skipped', reason: DEVICE_PAUSED };
        // ADR-0178: last, right before the request: the reviewer's committed "Mark seen" for this
        // answer (from any device) means none of their browsers is alerted again, a retry
        // included. A delivery already handed to the push service keeps its recorded outcome.
        else if (
          d.kind === 'review_answer' &&
          (await reviewAnswerSeen(
            this.db,
            { tenantId: c.tenant_id, userId: d.user_id },
            d.record_id,
          ))
        )
          outcome = { status: 'skipped', reason: ALREADY_SEEN };
        else {
          outcome = await this.send(
            d,
            JSON.stringify(
              PushPayload.parse({
                title: 'AI Company OS',
                body: `${
                  d.kind === 'review_answer'
                    ? ANSWER_TEXT
                    : d.kind === 'review_returned'
                      ? RETURNED_TEXT
                      : REOPENED_TEXT
                } ${company(alert.companyName)}.`,
                url: alert.path,
                tag:
                  d.kind === 'knowledge_reopened'
                    ? knowledgeReopenedTag(d.record_id)
                    : reviewQuestionEpisode(d.kind, d.record_id),
              }),
            ),
          );
          sent = outcome.status !== 'skipped';
        }
      }
    } else {
      const role = await withUserTx(this.db, d.user_id, (trx) => membershipRole(trx, c.tenant_id));
      const kind = queueKindOf(d.kind, d.episode);
      const item =
        role && isRole(role) && can(role, 'tenant.read') && kind !== null
          ? await this.queue.item(
              { tenantId: c.tenant_id, userId: d.user_id },
              role,
              kind,
              d.record_id,
            )
          : null;
      if (!role || !isRole(role)) outcome = { status: 'skipped', reason: 'not an active member' };
      else if (!item) outcome = { status: 'skipped', reason: 'not actionable by the subscriber' };
      else if (!(await this.episodeCurrent({ tenantId: c.tenant_id, userId: d.user_id }, d, item)))
        outcome = {
          status: 'skipped',
          reason:
            d.kind === 'verification_due'
              ? 'a later verification episode replaced it'
              : 'its episode is no longer current',
        };
      else {
        const hold =
          (await this.takeoverHold(c.tenant_id, d, item)) ??
          (await this.handoffHold(c.tenant_id, d)) ??
          (await withServiceTx(this.db, c.tenant_id, (trx) => planTakeoverHold(trx, d)));
        // ADR-0141: the eligibility checks above take time; the subscriber may have revoked this
        // browser (from any of their browsers) meanwhile. Its deliveries went with it.
        const live = hold ? null : await this.liveKinds(c.tenant_id, d.subscription_id);
        if (!hold && !live) return null;
        if (hold) outcome = { status: 'skipped', reason: hold };
        else if (!live?.kinds.includes(d.kind))
          outcome = { status: 'skipped', reason: 'kind turned off' };
        else if (live.paused) outcome = { status: 'skipped', reason: DEVICE_PAUSED };
        else {
          outcome = await this.send(
            d,
            JSON.stringify(
              payloadFor(
                c.tenant_id,
                item,
                takeoverOf(d.episode) !== null || planTakeoverOf(d.episode) !== null,
              ),
            ),
          );
          sent = outcome.status !== 'skipped';
        }
      }
    }
    await withServiceTx(this.db, c.tenant_id, async (trx) => {
      if (outcome.status === 'gone') {
        // The push service says the browser unsubscribed: forget it (and its deliveries).
        await trx.deleteFrom('push_subscriptions').where('id', '=', d.subscription_id).execute();
        return;
      }
      const attempts = sent ? d.attempts + 1 : d.attempts;
      // ADR-0142: when this attempt was made, so the subscriber's device list can say so.
      const attempted = sent ? { last_attempt_at: new Date() } : {};
      if (outcome.status === 'retried') {
        // ADR-0109: the same row stays pending (subscription, episode, created_at kept), due again
        // at `not_before`; releasing the claim lets any sender's later claim take it.
        await trx
          .updateTable('push_deliveries')
          .set({
            reason: outcome.reason,
            response_status: outcome.code,
            attempts,
            ...attempted,
            not_before: outcome.notBefore,
            claim_token: null,
            claimed_until: null,
          })
          .where('id', '=', d.id)
          .where('claim_token', '=', c.claim_token)
          .execute();
        return;
      }
      await trx
        .updateTable('push_deliveries')
        .set({
          status: outcome.status,
          reason: 'reason' in outcome ? outcome.reason : null,
          response_status: 'code' in outcome ? outcome.code : null,
          attempts,
          ...attempted,
          finished_at: new Date(),
          claim_token: null,
          claimed_until: null,
        })
        .where('id', '=', d.id)
        .where('claim_token', '=', c.claim_token)
        .execute();
    });
    return outcome.status;
  }

  /** One pass: claim pending deliveries and process each one. */
  async runOnce(): Promise<PushPass> {
    const pass: PushPass = { claimed: 0, sent: 0, skipped: 0, failed: 0, gone: 0, retried: 0 };
    // Sending a planned push is event delivery by the tenant's service principal (ADR-0036).
    if (!can('service', 'events.relay')) return pass;
    const claims = await sql<{ tenant_id: string; delivery_id: string; claim_token: string }>`
      SELECT * FROM auth.claim_push_deliveries(${BATCH}::integer, ${LEASE_SECONDS}::integer)`.execute(
      this.db,
    );
    for (const c of claims.rows) {
      pass.claimed += 1;
      try {
        const status = await this.process(c);
        if (status) pass[status] += 1;
      } catch (e) {
        // The lease lapses and the delivery is claimed again by a later pass.
        this.log.error(
          { err: e, deliveryId: c.delivery_id, tenantId: c.tenant_id },
          'push delivery not processed',
        );
      }
    }
    return pass;
  }

  start(intervalMs: number): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        let full = false;
        try {
          const p = await this.runOnce();
          full = p.claimed >= BATCH;
          if (p.claimed) this.log.info(p, 'push sender pass');
        } catch (e) {
          this.log.error({ err: e }, 'push sender pass failed');
        }
        if (!full && !stopped)
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, intervalMs);
          });
      }
    })();
    return {
      async stop() {
        stopped = true;
        wake?.();
        await loop;
      },
    };
  }
}
