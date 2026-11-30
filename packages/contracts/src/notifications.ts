import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import type { WorkQueueLink } from './operations.js';

/**
 * Browser push for actionable work (ADR-0058). A person opts one browser in, per tenant, for some
 * of the work-queue kinds. The lock-screen text is generic and the click target is an app path.
 */

/**
 * The kinds a browser can opt in to. Narrower than the work-queue kinds: a failed handoff
 * (`failed_handoff`, ADR-0056) is delivered to those who opted in to `failed_run`. A production
 * verification follow-up (`verification_due`, ADR-0072), a staging invalidation and a migration
 * ready to complete (ADR-0096) are each their own opt-in, off until a person turns them on.
 */
export const PushKind = z.enum([
  'approval',
  'task_review',
  'failed_run',
  'blocked_task',
  'verification_due',
  /** A live release's staging evidence stopped holding (ADR-0089); its own opt-in (ADR-0096). */
  'staging_invalidated',
  /** A consumer migration ready to complete (ADR-0086); its own opt-in (ADR-0096). */
  'migration_ready',
  /** A generated task plan waiting for a decision (ADR-0095); its own opt-in (ADR-0101). */
  'plan_ready',
  /** A plan whose generation failed (ADR-0103); its own opt-in. */
  'plan_failed',
  /**
   * ADR-0117: requested rework (ADR-0112) waiting for the person who starts it; its own opt-in.
   * The click opens the task's run preview; nothing starts until they choose.
   */
  'rework_requested',
  /**
   * ADR-0125: a provider question (ADR-0117) waiting for the person who must answer it, the
   * requester or the teammate it was handed to; its own opt-in. The text names the company only;
   * the click opens the request's answer form. ADR-0130: under the same opt-in, an owner is told
   * when a question's holder can no longer answer it; the click opens its recovery panel.
   */
  'capability_question',
  /**
   * ADR-0134: a live run whose outcome stayed unknown for a second consecutive check (one
   * uninterrupted unknown period), for owners; its own opt-in, off unless a person turns it on.
   * The text names the company only; the click opens the run's outcome panel.
   */
  'run_outcome_unknown',
  /**
   * ADR-0163: a GitHub Issues sync conflict newly recorded (ADR-0158), for owners and admins who
   * may resolve it; its own opt-in, off unless a person turns it on. Once per stored conflict; the
   * text names the company only and the click opens that conflict's side-by-side form.
   */
  'tracker_conflict',
  /**
   * ADR-0168: "Question for you": a review question asked of this teammate (ADR-0163); its own
   * opt-in, off unless a person turns it on. Once per question; the text names the company only
   * and the click opens that exact question on the task page.
   */
  'review_question',
  /**
   * ADR-0168: "Answer ready": the teammate answered the reviewer's question while that review is
   * still open; its own opt-in. Once per question; the answer stays on the task page.
   */
  'review_answer',
  /**
   * ADR-0183: "Question returned": the teammate asked returned the reviewer's question as the
   * wrong person to answer it (ADR-0178), while that review is still open and the return is
   * unresolved; its own opt-in. Once per return; the teammate's reason stays on the task page and
   * the click opens that exact question with its "Ask someone else" control.
   */
  'review_returned',
  /**
   * ADR-0186: "Accepted work reopened": a knowledge correction reopened accepted work the
   * subscriber is named on as reviewer (its acceptance receipt), while at least one of those
   * acceptances is still undecided for the current correction; its own opt-in. Once per device
   * and correction episode (the version, its lineage head and the head's invalidation); the
   * click opens the corrected version's undecided rows.
   */
  'knowledge_reopened',
]);

const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/** base64url (padding optional) that decodes to exactly `bytes` bytes. Browser-safe. */
function b64urlBytes(bytes: number, firstChar?: string) {
  const chars = Math.ceil((bytes * 4) / 3);
  return z
    .string()
    .max(100)
    .regex(B64URL, 'must be base64url')
    .refine((v) => {
      const bare = v.replace(/=+$/, '');
      return bare.length === chars && (firstChar === undefined || bare.startsWith(firstChar));
    }, `must encode ${bytes} bytes`);
}

/** A push service endpoint: https, no credentials or fragment, bounded length. */
export const PushEndpoint = z
  .string()
  .min(12)
  .max(1024)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && !u.username && !u.password && !u.hash && !!u.hostname;
    } catch {
      return false;
    }
  }, 'must be an https URL without credentials or fragment')
  .meta({ example: 'https://fcm.googleapis.com/fcm/send/…' });

/**
 * ADR-0141: the subscriber's own name for one browser ("Work laptop"): plain text, trimmed,
 * 1–60 characters, no control characters. Rendered as text only.
 */
export const PushDeviceLabel = z
  .string()
  .trim()
  .min(1)
  .max(60)
  // eslint-disable-next-line no-control-regex
  .refine((v) => !/[\u0000-\u001f\u007f-\u009f]/.test(v), 'must not contain control characters')
  .meta({ example: 'Work laptop' });

export const PushSubscriptionCreate = z
  .object({
    endpoint: PushEndpoint,
    keys: z
      .object({
        /** The browser's P-256 public key, uncompressed point (65 bytes, so it starts 0x04 → 'B'). */
        p256dh: b64urlBytes(65, 'B'),
        /** The subscription's authentication secret (16 bytes). */
        auth: b64urlBytes(16),
      })
      .strict(),
    kinds: z
      .array(PushKind)
      .min(1)
      .max(17)
      .refine((k) => new Set(k).size === k.length, 'kinds must not repeat'),
    /** ADR-0141: optional name for this browser; omitted keeps an existing name. */
    label: PushDeviceLabel.nullable().optional(),
  })
  .strict()
  .meta({ id: 'PushSubscriptionCreate' });

/**
 * The SHA-256 of a subscription's endpoint, base64url without padding (43 characters): lets the
 * browser that holds the endpoint recognize its own subscription (ADR-0141) without the list
 * carrying endpoint URLs, which are delivery capabilities.
 */
export const PushEndpointDigest = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * A subscription as its owner sees it ("My notification devices", ADR-0141). Neither the
 * endpoint nor the keys are returned: only the endpoint's digest, so this browser can be marked.
 */
export const PushSubscription = z
  .object({
    id: Uuid,
    tenantId: Uuid,
    /** Null for a browser its owner has not named (legacy subscriptions included). */
    label: PushDeviceLabel.nullable(),
    endpointDigest: PushEndpointDigest,
    kinds: z.array(PushKind),
    /**
     * ADR-0193: the end of a pause still in effect: until then this browser receives nothing
     * (each delivery planned meanwhile is recorded as `skipped_device_paused`). Null when it is
     * not paused: never paused, resumed, or the end has passed.
     */
    pausedUntil: Timestamp.nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'PushSubscription' });

/**
 * ADR-0142: what happened to a browser's most recent recorded delivery, as an allowlisted state.
 * The push service's own error text, the endpoint, the keys and the item's content never leave
 * the server; a 2xx is acceptance by the push service only, not proof the browser showed it.
 */
export const PushDeliveryState = z.enum([
  /** The push service answered 2xx: it accepted the message for this browser. */
  'accepted',
  /** Planned, not attempted yet (the sender picks it up within seconds). */
  'waiting',
  /** The push service asked to try later (429/503); `nextRetryAt` says when. */
  'retry_scheduled',
  /** The push service kept asking to try later until the attempts or the hour ran out. */
  'retries_exhausted',
  /** The push service refused it with another HTTP status (`httpStatus`). */
  'rejected',
  /** The connection failed or timed out: it may or may not have arrived; not retried. */
  'network_uncertain',
  /** Not sent: by sending time the work had moved (handled, reassigned, superseded). */
  'skipped_work_moved',
  /** Not sent: this browser was already alerted about the same work. */
  'skipped_already_alerted',
  /** Not sent: this browser had that kind of notification turned off. */
  'skipped_kind_off',
  /** ADR-0178: not sent: the reviewer had already marked that answer seen. */
  'skipped_already_seen',
  /** Not sent: it waited more than an hour for a sender and was no longer news. */
  'skipped_expired',
  /** Not sent: the subscriber was not an active member at sending time. */
  'skipped_not_member',
  /** ADR-0193: not sent: this browser was paused at sending time (a retry included). */
  'skipped_device_paused',
  /** Not sent: browser push was not configured on the server at sending time. */
  'skipped_not_configured',
  /** Not sent, for another recorded reason. */
  'skipped',
]);

/** ADR-0142: the plain-language sentence for each delivery state (shared by API and web). */
export const PUSH_DELIVERY_EXPLANATION: Record<z.infer<typeof PushDeliveryState>, string> = {
  accepted:
    'Accepted by the push service. Whether the browser then showed it depends on the browser and the device.',
  waiting: 'Waiting to be sent; not attempted yet.',
  retry_scheduled: 'The push service asked to try again later; a retry is scheduled.',
  retries_exhausted:
    'The push service kept asking to try again later; it was not delivered before the retries ran out.',
  rejected: 'Refused by the push service; not retried.',
  network_uncertain:
    'The connection to the push service failed; it may or may not have arrived, so it was not retried.',
  skipped_work_moved:
    'Skipped because the work moved: by sending time it was handled, reassigned or superseded.',
  skipped_already_alerted: 'Skipped because this browser was already alerted about the same work.',
  skipped_kind_off: 'Skipped because this kind of notification was turned off for this browser.',
  skipped_already_seen:
    'Skipped because you had already marked that answer seen, on this or another device.',
  skipped_expired: 'Skipped because it waited more than an hour to be sent and was no longer news.',
  skipped_not_member: 'Skipped because you were not an active member of this organization then.',
  skipped_device_paused:
    'Skipped because this browser was paused then. The work itself stays in My Work; resuming does not resend it.',
  skipped_not_configured: 'Skipped because browser notifications were not set up on the server.',
  skipped: 'Skipped; it was not sent.',
};

/** ADR-0142: a browser's most recent recorded delivery (null on the device: no recorded attempt). */
export const PushLastDelivery = z
  .object({
    /** ADR-0153: the delivery's id, to resolve its current action on demand. */
    id: Uuid,
    state: PushDeliveryState,
    /** PUSH_DELIVERY_EXPLANATION[state]. */
    explanation: z.string().min(1).max(200),
    /** The notification kind it was about (the item itself stays on the authenticated page). */
    kind: PushKind,
    plannedAt: Timestamp,
    /** When the last request to the push service was made; null when none was or it predates ADR-0142. */
    attemptedAt: Timestamp.nullable(),
    /** When it reached a final state; null while waiting or retrying. */
    finishedAt: Timestamp.nullable(),
    /** The scheduled retry (`retry_scheduled` only). */
    nextRetryAt: Timestamp.nullable(),
    /** HTTP requests made to the push service for it. */
    attempts: z.number().int().min(0),
    /** The push service's HTTP status for the last request; null when none answered. */
    httpStatus: z.number().int().min(100).max(599).nullable(),
  })
  .strict()
  .meta({ id: 'PushLastDelivery' });

/** A device in the caller's list, with its most recent recorded delivery (ADR-0142). */
export const PushDevice = PushSubscription.extend({
  lastDelivery: PushLastDelivery.nullable(),
})
  .strict()
  .meta({ id: 'PushDevice' });

/**
 * ADR-0150 "Recent deliveries": one of the caller's browsers' deliveries, newest planned first,
 * paged by the immutable (created_at, id). Each item is one delivery with its latest known
 * outcome, explained as in `PushLastDelivery`; a retry updates its row, never adds one.
 */
export const PushDeliveryPage = z
  .object({ items: z.array(PushLastDelivery), nextCursor: z.string().nullable() })
  .strict()
  .meta({ id: 'PushDeliveryPage' });

/**
 * ADR-0153 "Open current action": whether one delivery of one of the caller's browsers still
 * stands for work the caller can do now. `open`: the record is in the caller's own work queue
 * (the same one-record predicate the sender checks) in the very episode the delivery announced,
 * and `path` is the queue's own destination for it (`queueLinkPath`, as in My Work). `ended`:
 * the work was handled, reassigned or superseded by a later episode (`path` null). Resolved on
 * demand; reading it sends nothing and leaves the delivery's recorded outcome unchanged.
 */
export const PushDeliveryAction = z
  .object({
    deliveryId: Uuid,
    kind: PushKind,
    state: z.enum(['open', 'ended']),
    /** A same-origin app path (page, tab and anchor of the action); null once it ended. */
    path: z
      .string()
      .regex(/^\/t\/[0-9a-f-]{36}\//)
      .nullable(),
  })
  .strict()
  .meta({ id: 'PushDeliveryAction' });

export const PushSubscriptionList = z
  .object({
    /** False when the deployment has no VAPID keys configured: push is off. */
    available: z.boolean(),
    /** The VAPID application server key (base64url) to subscribe with; null when unavailable. */
    publicKey: z.string().nullable(),
    items: z.array(PushDevice),
  })
  .strict()
  .meta({ id: 'PushSubscriptionList' });

/** ADR-0193: the longest a browser may be paused, from the moment the pause is set. */
export const PUSH_PAUSE_MAX_DAYS = 30;

/**
 * ADR-0193 "Pause until…": one absolute instant, in the future and at most
 * PUSH_PAUSE_MAX_DAYS ahead (checked by the API against its own clock). Setting it again moves
 * the end; the kinds the browser notifies about are unchanged.
 */
export const PushSubscriptionPause = z
  .object({ until: Timestamp })
  .strict()
  .meta({ id: 'PushSubscriptionPause' });

/** ADR-0141: rename one of the caller's own browsers; null clears the name. */
export const PushSubscriptionUpdate = z
  .object({ label: PushDeviceLabel.nullable() })
  .strict()
  .meta({ id: 'PushSubscriptionUpdate' });

/**
 * A same-origin app path a notification may open: `/t/<tenant uuid>` followed by plain path
 * segments, optionally one query — `?tab=<name>`, or `?draft=<lower-case uuid>` (one exact plan
 * draft, ADR-0101), or `?review=undecided` (a corrected version's undecided accepted work,
 * ADR-0186) — optionally `#<element id>` (lower-case letters, digits and hyphens: the
 * queue link's anchor, ADR-0096). No scheme, host, `//`, backslash, dot segments or other query.
 * apps/web/public/sw.js repeats this pattern.
 */
const APP_PATH =
  /^\/t\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/[A-Za-z0-9_-]+)*(\?(tab=[a-z_]{1,30}|draft=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|review=undecided))?(#[a-z][a-z0-9-]{0,79})?$/;
export function isSafeAppPath(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 300 && APP_PATH.test(v);
}

/** What the service worker receives (encrypted end to end to the browser). */
export const PushPayload = z
  .object({
    title: z.string().min(1).max(80),
    body: z.string().min(1).max(160),
    url: z.string().refine(isSafeAppPath, 'must be a same-origin app path'),
    tag: z.string().min(1).max(100),
  })
  .strict()
  .meta({ id: 'PushPayload' });

/** A work-queue link (WorkQueueLink, operations.ts). */
type QueueLink = z.infer<typeof WorkQueueLink>;
/** The element id each link anchor lands on (a migration's row is named by its id). */
const ANCHOR_ID: Partial<Record<NonNullable<QueueLink['anchor']>, string>> = {
  handoff: 'handoff',
  verification: 'verification-h',
  recovery: 'recovery-h',
  plan: 'plan-h',
  outcome: 'outcome-unknown-h',
  // ADR-0112: the task page opens its run preview at this anchor.
  rework: 'start-run',
  // ADR-0117: the capability request's next-step form, where the requester answers.
  answer: 'step-h',
  // ADR-0130: the capability request's provider-question panel, where an owner recovers it.
  question: 'question-h',
  // ADR-0181: the knowledge version's "Accepted work to revisit" section.
  accepted_work: 'revisit-h',
};

/**
 * The one app path of a work-queue link (ADR-0096): the page, its tab and the anchor of the
 * action. The web queue links to it and a push notification opens it, so both land on the same
 * control. `recordId` names a migration's row for the `migration` anchor.
 */
export function queueLinkPath(tenantId: string, link: QueueLink, recordId: string): string {
  const base = `/t/${tenantId}`;
  const { resource, id, tab, anchor } = link;
  const path =
    resource === 'task'
      ? `${base}/task/${id}`
      : resource === 'interface'
        ? `${base}/i/${id}`
        : resource === 'application'
          ? `${base}/a/${id}`
          : resource === 'approval_request'
            ? `${base}/approvals/${id}`
            : resource === 'deployment'
              ? `${base}/d/${id}`
              : resource === 'objective'
                ? `${base}/o/${id}`
                : resource === 'run'
                  ? `${base}/run/${id}`
                  : resource === 'knowledge'
                    ? link.companyId
                      ? `${base}/c/${link.companyId}/knowledge/${id}`
                      : base
                    : `${base}/cr/${id}`;
  // An anchor without its own entry lands on the element of the same id.
  const at =
    anchor === 'migration'
      ? `migration-${recordId}`
      : anchor === 'tracker_conflict'
        ? `conflict-${recordId}`
        : anchor === 'review_question'
          ? `review-question-${recordId}`
          : anchor
            ? (ANCHOR_ID[anchor] ?? anchor)
            : null;
  // ADR-0095: an objective link opens one exact plan draft (pushed as `plan_ready`, ADR-0101).
  // ADR-0181: accepted work opens on its undecided rows (in one project when the queue was
  // filtered by it). ADR-0186: "Accepted work reopened" pushes the unfiltered form, which the
  // push path pattern admits (`?review=undecided`, no project).
  const query = tab
    ? `?tab=${tab}`
    : link.draftId
      ? `?draft=${link.draftId}`
      : anchor === 'accepted_work'
        ? `?review=undecided${link.projectId ? `&project=${link.projectId}` : ''}`
        : '';
  return `${path}${query}${at ? `#${at}` : ''}`;
}
