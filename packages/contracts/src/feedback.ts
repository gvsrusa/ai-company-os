import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { SecretReference } from './channel-bindings.js';

/**
 * Cowork 27 (docs/design/cowork/BATCH5.md §27, ADR-0239): review a redacted support report and
 * confirm its delivery.
 *
 * A report is the reporting person's own (nobody else reads it). The server redacts it on every
 * save: diagnostics are an allowlist of five keys with strict formats, and a value that looks
 * like a credential, carries a record identifier or a private path is removed (only its key and
 * the reason are kept, never the value). A preview binds the exact payload digest to the report
 * revision and the company's support destination revision; submit sends that reviewed payload
 * once under an Idempotency-Key. **Delivered** requires the intake's authenticated acceptance
 * ID; an ambiguous send stays **unknown** and is reconciled by the same key.
 *
 * The support intake adapter is **not yet qualified**: deployments reach only a loopback
 * stand-in, so a real destination is stored but never sent to.
 */

export const FEEDBACK_DESCRIPTION_MAX = 4000;
export const FEEDBACK_CONTACT_MAX = 254;
export const FEEDBACK_DIAGNOSTICS_MAX = 10;
/** Largest screenshot, in bytes. */
export const FEEDBACK_SCREENSHOT_MAX = 512 * 1024;

export const FeedbackModule = z.enum([
  'cowork',
  'tasks',
  'runs',
  'approvals',
  'knowledge',
  'integrations',
  'channels',
  'settings',
  'other',
]);
export type FeedbackModule = z.infer<typeof FeedbackModule>;

/** The diagnostic keys a report may carry (nothing else is ever collected). */
export const DiagnosticKey = z.enum([
  'error_code',
  'http_status',
  'build_id',
  'occurred_at',
  'route',
]);
export type DiagnosticKey = z.infer<typeof DiagnosticKey>;

/** One selected diagnostic; the server checks its format and redacts it. */
export const Diagnostic = z
  .object({ key: DiagnosticKey, value: z.string().min(1).max(200) })
  .strict();
export type Diagnostic = z.infer<typeof Diagnostic>;

export const RedactionReason = z.enum([
  'credential_like',
  'identifier',
  'private_path',
  'invalid_format',
  'stale_timestamp',
  'duplicate',
]);
export type RedactionReason = z.infer<typeof RedactionReason>;

/** What the server removed: keys and reasons only, never the removed values. */
export const RedactionSummary = z
  .object({
    removed: z.array(z.object({ key: DiagnosticKey, reason: RedactionReason }).strict()),
    descriptionRedactions: z.number().int().min(0),
  })
  .strict();
export type RedactionSummary = z.infer<typeof RedactionSummary>;

export const ScreenshotType = z.enum(['image/png', 'image/jpeg', 'image/webp']);
export const ScreenshotMeta = z
  .object({
    contentType: ScreenshotType,
    size: z.number().int().min(1).max(FEEDBACK_SCREENSHOT_MAX),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type ScreenshotMeta = z.infer<typeof ScreenshotMeta>;

const Description = z.string().trim().min(1).max(FEEDBACK_DESCRIPTION_MAX);
const Contact = z.string().trim().min(1).max(FEEDBACK_CONTACT_MAX);
const Revision = z.number().int().min(1);
export const PayloadDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'sha256:<64 hex>');

/** `POST /v1/companies/{companyId}/feedback/reports`: a private draft. */
export const FeedbackReportCreate = z
  .object({
    module: FeedbackModule,
    description: Description,
    contact: Contact.nullable().optional(),
    diagnostics: z.array(Diagnostic).max(FEEDBACK_DIAGNOSTICS_MAX).optional(),
  })
  .strict();
export type FeedbackReportCreate = z.infer<typeof FeedbackReportCreate>;

/**
 * `PATCH /v1/feedback/reports/{reportId}`: a new revision (the review is cleared). `diagnostics`
 * replaces the selection (remove one by leaving it out); `screenshot: null` removes the image.
 */
export const FeedbackReportEdit = z
  .object({
    expectedRevision: Revision,
    module: FeedbackModule.optional(),
    description: Description.optional(),
    contact: Contact.nullable().optional(),
    diagnostics: z.array(Diagnostic).max(FEEDBACK_DIAGNOSTICS_MAX).optional(),
    screenshot: z.null().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'expectedRevision'), {
    message: 'Nothing to change',
  });
export type FeedbackReportEdit = z.infer<typeof FeedbackReportEdit>;

/** `PUT /v1/feedback/reports/{reportId}/screenshot`: the exact image to send. */
export const FeedbackScreenshotPut = z
  .object({
    expectedRevision: Revision,
    contentType: ScreenshotType,
    dataBase64: z.base64().min(4),
  })
  .strict();
export type FeedbackScreenshotPut = z.infer<typeof FeedbackScreenshotPut>;

/** Preview and discard name the revision the person is looking at. */
export const FeedbackRevision = z.object({ expectedRevision: Revision }).strict();
export type FeedbackRevision = z.infer<typeof FeedbackRevision>;

/** `POST /v1/feedback/reports/{reportId}/submit` (with a required Idempotency-Key header). */
export const FeedbackSubmit = z
  .object({
    expectedRevision: Revision,
    payloadDigest: PayloadDigest,
    destinationRevision: Revision,
  })
  .strict();
export type FeedbackSubmit = z.infer<typeof FeedbackSubmit>;

/** `POST /v1/feedback/reports/{reportId}/reconcile`: ask the intake about one attempt. */
export const FeedbackReconcile = z.object({ attemptId: Uuid }).strict();
export type FeedbackReconcile = z.infer<typeof FeedbackReconcile>;

/** `PUT /v1/companies/{companyId}/feedback/destination` (owners and admins). */
export const SupportDestinationConfigure = z
  .object({
    label: z.string().trim().min(1).max(120),
    intakeUrl: z
      .url({ protocol: /^https?$/ })
      .max(500)
      .refine((u) => {
        const p = new URL(u);
        return !p.username && !p.password && !p.search && !p.hash;
      }, 'No credentials, query or fragment'),
    tokenRef: SecretReference,
    acceptanceKeyRef: SecretReference,
    /** The destination's current revision; 0 creates it. */
    expectedRevision: z.number().int().min(0),
  })
  .strict()
  .refine((v) => v.tokenRef !== v.acceptanceKeyRef, {
    path: ['acceptanceKeyRef'],
    message: 'The acceptance key must differ from the bearer token',
  });
export type SupportDestinationConfigure = z.infer<typeof SupportDestinationConfigure>;

export const SupportDestination = z
  .object({
    id: Uuid,
    label: z.string(),
    /** Scheme, host and port the report goes to. */
    host: z.string(),
    revision: Revision,
    updatedAt: Timestamp,
    /** Whether this deployment can deliver to it now (not yet qualified: loopback only). */
    available: z.boolean(),
    /** Owners and admins only. */
    intakeUrl: z.string().nullable(),
    tokenRef: z.string().nullable(),
    acceptanceKeyRef: z.string().nullable(),
  })
  .strict();
export type SupportDestination = z.infer<typeof SupportDestination>;

export const FeedbackDelivery = z.enum([
  'draft',
  'pending',
  'unknown',
  'rejected',
  'not_sent',
  'delivered',
  'discarded',
]);
export type FeedbackDelivery = z.infer<typeof FeedbackDelivery>;

export const FeedbackReportStatus = z.enum(['draft', 'submitted', 'delivered', 'discarded']);

export const FeedbackReportSummary = z
  .object({
    id: Uuid,
    module: FeedbackModule,
    status: FeedbackReportStatus,
    delivery: FeedbackDelivery,
    revision: Revision,
    excerpt: z.string().nullable(),
    acceptanceId: z.string().nullable(),
    updatedAt: Timestamp,
  })
  .strict();
export type FeedbackReportSummary = z.infer<typeof FeedbackReportSummary>;

/** `GET /v1/companies/{companyId}/feedback`. */
export const FeedbackOverview = z
  .object({
    companyId: Uuid,
    adapter: z
      .object({
        protocol: z.literal('support-intake-v1'),
        qualification: z.literal('not_yet_qualified'),
      })
      .strict(),
    destination: SupportDestination.nullable(),
    reports: z.array(FeedbackReportSummary),
    viewer: z.object({ canReport: z.boolean(), canConfigure: z.boolean() }).strict(),
  })
  .strict();
export type FeedbackOverview = z.infer<typeof FeedbackOverview>;

export const DeliveryAttemptState = z.enum([
  'sending',
  'delivered',
  'rejected',
  'unknown',
  'not_sent',
]);

/** One confirmed send. `deliveryKey` is the idempotency key the intake received. */
export const FeedbackDeliveryAttempt = z
  .object({
    id: Uuid,
    deliveryKey: Uuid,
    state: DeliveryAttemptState,
    reason: z.string().nullable(),
    providerStatus: z.number().int().nullable(),
    /** The intake's authenticated acceptance ID (delivered only). */
    acceptanceId: z.string().nullable(),
    payloadDigest: PayloadDigest,
    destinationId: Uuid,
    destinationRevision: Revision,
    reportRevision: Revision,
    sendCount: z.number().int().min(1),
    claimedAt: Timestamp,
    lastCheckedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    /** Unknown, or claimed by a process that is gone: ask the intake by its key. */
    reconcilable: z.boolean(),
  })
  .strict();
export type FeedbackDeliveryAttempt = z.infer<typeof FeedbackDeliveryAttempt>;

export const FeedbackReport = z
  .object({
    id: Uuid,
    companyId: Uuid,
    module: FeedbackModule,
    /** Null once delivered or discarded (only a content-free receipt is kept). */
    description: z.string().nullable(),
    contact: z.string().nullable(),
    diagnostics: z.array(Diagnostic),
    redactions: RedactionSummary,
    screenshot: ScreenshotMeta.nullable(),
    status: FeedbackReportStatus,
    delivery: FeedbackDelivery,
    revision: Revision,
    review: z
      .object({
        reportRevision: Revision,
        payloadDigest: PayloadDigest,
        destinationId: Uuid,
        destinationRevision: Revision,
        reviewedAt: Timestamp,
        /** Still this revision and the destination's current revision. */
        current: z.boolean(),
      })
      .strict()
      .nullable(),
    attempts: z.array(FeedbackDeliveryAttempt),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    finishedAt: Timestamp.nullable(),
    viewer: z
      .object({ canEdit: z.boolean(), canSubmit: z.boolean(), canDiscard: z.boolean() })
      .strict(),
  })
  .strict();
export type FeedbackReport = z.infer<typeof FeedbackReport>;

/** What the intake would receive (the screenshot as type, size and digest). */
export const FeedbackPayloadView = z
  .object({
    format: z.literal('aicos-support-report-v1'),
    module: FeedbackModule,
    description: z.string(),
    contact: z.string().nullable(),
    diagnostics: z.array(Diagnostic),
    screenshot: ScreenshotMeta.nullable(),
  })
  .strict();

export const FeedbackBlock = z.enum([
  'support_destination_missing',
  'support_destination_unavailable',
]);

/** `POST /v1/feedback/reports/{reportId}/preview`. */
export const FeedbackPreview = z
  .object({
    reportId: Uuid,
    reportRevision: Revision,
    payloadDigest: PayloadDigest,
    byteLength: z.number().int().min(1),
    payload: FeedbackPayloadView,
    redactions: RedactionSummary,
    destination: SupportDestination.nullable(),
    canSubmit: z.boolean(),
    blockedBy: FeedbackBlock.nullable(),
  })
  .strict();
export type FeedbackPreview = z.infer<typeof FeedbackPreview>;

/** Diagnostics the web collects for a contextual report: only allowlisted, scrubbed values. */
export function collectDiagnostics(context: {
  errorCode?: string | null;
  httpStatus?: number | null;
  buildId?: string | null;
  occurredAt?: Date | null;
  routePattern?: string | null;
}): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (context.errorCode && /^[a-z][a-z0-9_]{1,63}$/.test(context.errorCode))
    out.push({ key: 'error_code', value: context.errorCode });
  if (context.httpStatus && context.httpStatus >= 400 && context.httpStatus <= 599)
    out.push({ key: 'http_status', value: String(context.httpStatus) });
  if (context.buildId && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(context.buildId))
    out.push({ key: 'build_id', value: context.buildId });
  if (context.occurredAt && !Number.isNaN(context.occurredAt.getTime()))
    out.push({ key: 'occurred_at', value: context.occurredAt.toISOString() });
  if (context.routePattern) {
    const route = routePattern(context.routePattern);
    if (route) out.push({ key: 'route', value: route });
  }
  return out;
}

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A page path as a route pattern with no identifiers: `/t/<id>/c/<id>/cowork` becomes
 * `/t/[tenantId]/c/[companyId]/cowork`; any other identifier segment becomes `[id]`. Query and
 * fragment are dropped. Anything that is not an in-app path gives null.
 */
export function routePattern(path: string): string | null {
  const clean = path.split(/[?#]/)[0] ?? '';
  const parts = clean.split('/').filter(Boolean);
  if (parts[0] !== 't' || parts.length < 2 || parts.length > 13) return null;
  const names: Record<string, string> = {
    t: 'tenantId',
    c: 'companyId',
    p: 'projectId',
    o: 'objectiveId',
    task: 'taskId',
    run: 'runId',
    r: 'requirementId',
  };
  const out: string[] = [];
  for (const [i, seg] of parts.entries()) {
    const prev = parts[i - 1];
    if (UUID_SEGMENT.test(seg) || /\d{4,}/.test(seg) || (i === 1 && prev === 't'))
      out.push(`[${(prev && names[prev]) || 'id'}]`);
    else if (/^[a-z0-9-]{1,40}$/.test(seg)) out.push(seg);
    else out.push('[id]');
  }
  return '/' + out.join('/');
}
