import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { PlanTaskKey } from './planning.js';
import { TaskState } from './runtime.js';

/**
 * Cowork 17a (docs/design/cowork/BATCH4.md §17a, ADR-0230): recipient-bound team mail.
 *
 * Mail is addressed from one assignment of an applied plan to another assignment of the same
 * plan, never to an employee: two assignments held by the same employee keep separate mailboxes.
 * A person acts for an assignment while they steward it (its task's reviewer, or the sponsor of
 * its active mandate); that is checked at every send, read, acknowledgement and attachment read.
 * Attachments are references to immutable bytes a run of the sender's own assignment produced:
 * an artifact, or one recorded run-file write. A private folder pin is not offered yet.
 * An acknowledgement confirms receipt only. Reading mail starts, charges and approves nothing.
 */

/** Most attachment references one message carries. */
export const TEAM_MAIL_ATTACHMENTS_MAX = 5;
/** Longest message body (characters, after trimming). */
export const TEAM_MAIL_BODY_MAX = 8000;
/** Most messages one mailbox page lists (newest delivery first). */
export const TEAM_MAIL_PAGE = 50;

export const TeamMailClientMessageId = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{8,128}$/, '8-128 letters, digits and . _ : -');

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** One reference to attach: an artifact, or a run-file write (run and event sequence). */
export const TeamMailAttachmentRef = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('artifact'), artifactId: Uuid }).strict(),
    z
      .object({
        kind: z.literal('run_file'),
        runId: Uuid,
        seq: z.number().int().min(1).max(2_147_483_647),
      })
      .strict(),
  ])
  .meta({ id: 'TeamMailAttachmentRef' });
export type TeamMailAttachmentRef = z.infer<typeof TeamMailAttachmentRef>;

/**
 * `POST /v1/objectives/{objectiveId}/team-mail`. The sender and recipient are assignment keys of
 * the named applied plan. `clientMessageId` makes the send idempotent per sender assignment: the
 * same request returns the original delivery (200); a different one under the same id is
 * refused (409 `team_mail_key_reused`).
 */
export const TeamMailSend = z
  .object({
    draftId: Uuid,
    senderKey: PlanTaskKey,
    recipientKey: PlanTaskKey,
    clientMessageId: TeamMailClientMessageId,
    body: z.string().trim().min(1).max(TEAM_MAIL_BODY_MAX),
    attachments: z.array(TeamMailAttachmentRef).max(TEAM_MAIL_ATTACHMENTS_MAX).optional(),
    /** An approval request a run of the sender or recipient assignment asked for. */
    relatedApprovalId: Uuid.nullable().optional(),
  })
  .strict()
  .refine((m) => m.senderKey !== m.recipientKey, {
    path: ['recipientKey'],
    message: 'Address another assignment than the sender',
  })
  .meta({ id: 'TeamMailSend' });
export type TeamMailSend = z.infer<typeof TeamMailSend>;

/**
 * `POST /v1/agent-runs/{runId}/team-mail` (run envelope as bearer, ADR-0230 17b): the sender
 * assignment, plan and acting sponsor come from the authenticated run and cannot be supplied.
 */
export const TeamMailRunSend = z
  .object({
    recipientKey: PlanTaskKey,
    clientMessageId: TeamMailClientMessageId,
    body: z.string().trim().min(1).max(TEAM_MAIL_BODY_MAX),
    attachments: z.array(TeamMailAttachmentRef).max(TEAM_MAIL_ATTACHMENTS_MAX).optional(),
    relatedApprovalId: Uuid.nullable().optional(),
  })
  .strict()
  .meta({ id: 'TeamMailRunSend' });
export type TeamMailRunSend = z.infer<typeof TeamMailRunSend>;

/** `POST /v1/team-mail/{messageId}/attachments/{position}/revocation`. */
export const TeamMailRevoke = z
  .object({ reason: z.string().trim().min(1).max(500) })
  .strict()
  .meta({ id: 'TeamMailRevoke' });
export type TeamMailRevoke = z.infer<typeof TeamMailRevoke>;

export const TeamMailMailboxQuery = z
  .object({
    /** An applied plan of this objective; omitted: the latest one. */
    draftId: Uuid.optional(),
    /** The assignment whose mailbox to read; only a steward of it may. */
    assignment: PlanTaskKey.optional(),
    /** Only messages with a lower delivery sequence (the previous page's `nextBefore`). */
    before: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
  })
  .strict()
  .meta({ id: 'TeamMailMailboxQuery' });
export type TeamMailMailboxQuery = z.infer<typeof TeamMailMailboxQuery>;

const Employee = z.object({ id: Uuid, name: z.string() }).strict().nullable();
const AssignmentRef = z
  .object({ key: PlanTaskKey, taskId: Uuid, title: z.string().nullable() })
  .strict();

export const TEAM_MAIL_STATUSES = [
  'delivered',
  'acknowledged',
  'authority_expired',
  'undelivered',
] as const;
export const TEAM_MAIL_ATTACHMENT_ACCESS = [
  'available',
  'revoked',
  'inaccessible',
  'authority_expired',
] as const;

/**
 * One attachment reference. `revision` names the immutable source (`artifact:<id>` or
 * `run:<runId>@<seq>`); `digest` is the verified digest at send. `path` is a run-file write's
 * workspace path, shown only to the mailbox. `access` says whether its bytes can be read now.
 */
export const TeamMailAttachment = z
  .object({
    position: z
      .number()
      .int()
      .min(0)
      .max(TEAM_MAIL_ATTACHMENTS_MAX - 1),
    kind: z.enum(['artifact', 'run_file']),
    artifactId: Uuid,
    runId: Uuid,
    seq: z.number().int().min(1).nullable(),
    path: z.string().nullable(),
    revision: z.string().min(1).max(200),
    digest: Digest,
    sizeBytes: z.number().int().min(0),
    contentType: z.string(),
    access: z.enum(TEAM_MAIL_ATTACHMENT_ACCESS),
    revocation: z.object({ at: Timestamp, reason: z.string().nullable() }).strict().nullable(),
  })
  .strict()
  .meta({ id: 'TeamMailAttachment' });
export type TeamMailAttachment = z.infer<typeof TeamMailAttachment>;

/**
 * One message as its sender or recipient reads it. `status` distinguishes delivered,
 * acknowledged, expired sender authority and undelivered; each attachment carries its own access.
 */
export const TeamMailMessage = z
  .object({
    id: Uuid,
    objectiveId: Uuid,
    draftId: Uuid,
    projectId: Uuid,
    sender: z
      .object({
        assignment: AssignmentRef,
        employee: Employee,
        /** ADR-0230 (17b): the authenticated run that sent it; null when a person sent it. */
        runId: Uuid.nullable(),
        actingPrincipal: z.object({ type: z.literal('user'), id: Uuid }).strict(),
        /** The parent authority: the acting person's membership, or their mandate for the task. */
        authority: z
          .object({
            kind: z.enum(['membership', 'mandate']),
            mandateId: Uuid.nullable(),
            membershipVersion: z.number().int().positive(),
            status: z.enum(['current', 'expired']),
          })
          .strict(),
      })
      .strict(),
    recipient: z
      .object({
        assignment: AssignmentRef,
        employee: Employee,
        /** The assignment's latest run and active mandate when the message was sent. */
        runId: Uuid.nullable(),
        mandateId: Uuid.nullable(),
      })
      .strict(),
    clientMessageId: TeamMailClientMessageId,
    requestDigest: Digest,
    /** The recipient mailbox's ordered delivery sequence. */
    sequence: z.number().int().positive(),
    body: z.string(),
    relatedApprovalId: Uuid.nullable(),
    sentAt: Timestamp,
    delivery: z
      .object({
        state: z.enum(['delivered', 'undelivered']),
        reason: z.enum(['assignment_closed', 'no_employee']).nullable(),
        deliveredAt: Timestamp.nullable(),
      })
      .strict(),
    acknowledgement: z.object({ by: Uuid, at: Timestamp }).strict().nullable(),
    status: z.enum(TEAM_MAIL_STATUSES),
    attachments: z.array(TeamMailAttachment).max(TEAM_MAIL_ATTACHMENTS_MAX),
    viewer: z
      .object({
        isRecipient: z.boolean(),
        isSender: z.boolean(),
        canAcknowledge: z.boolean(),
        canRevoke: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'TeamMailMessage' });
export type TeamMailMessage = z.infer<typeof TeamMailMessage>;

/** `GET /v1/objectives/{objectiveId}/team-mail`. */
export const TeamMailMailbox = z
  .object({
    objectiveId: Uuid,
    /** The applied plan read; null when none of this objective is applied. */
    draftId: Uuid.nullable(),
    assignments: z.array(
      z
        .object({
          key: PlanTaskKey,
          taskId: Uuid,
          title: z.string(),
          state: TaskState,
          employee: Employee,
          /** Whether the caller acts for this assignment (reviewer or active mandate sponsor). */
          actsFor: z.boolean(),
          /** Delivered messages not yet acknowledged; null when the caller does not act for it. */
          unacknowledged: z.number().int().min(0).nullable(),
        })
        .strict(),
    ),
    /** The requested assignment's mailbox page, newest delivery first. */
    mailbox: z
      .object({
        assignment: PlanTaskKey,
        messages: z.array(TeamMailMessage).max(TEAM_MAIL_PAGE),
        nextBefore: z.number().int().positive().nullable(),
      })
      .strict()
      .nullable(),
    viewer: z.object({ canSend: z.boolean() }).strict(),
  })
  .strict()
  .meta({ id: 'TeamMailMailbox' });
export type TeamMailMailbox = z.infer<typeof TeamMailMailbox>;
