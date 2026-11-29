import { z } from 'zod';
import {
  ATTESTATION_SUBJECTS,
  CHANGE_RISKS,
  CHANGE_STATUSES,
  MAX_ATTESTATION_DAYS,
  SECURITY_SYNC_OUTCOMES,
  SEVERITIES,
  SIGNAL_KINDS,
  SIGNAL_ORIGINS,
  SIGNAL_STATUSES,
} from '@aicos/domain';
import { DisplayName, Timestamp, Uuid, Version } from './common.js';
import { SecretRef } from './engineering.js';
import { Environment } from './catalog.js';

/**
 * Operational signals, remediation change records, service ownership and policy attestations
 * (PRD OPS-004, OPS-005, OPS-006; ADR-0041). Signal titles and details are untrusted text.
 */
export const SignalKind = z.enum(SIGNAL_KINDS);
export const Severity = z.enum(SEVERITIES);
export const SignalOrigin = z.enum(SIGNAL_ORIGINS);
export const SignalStatus = z.enum(SIGNAL_STATUSES);
export const ChangeRisk = z.enum(CHANGE_RISKS);
export const ChangeStatus = z.enum(CHANGE_STATUSES);
export const AttestationSubject = z.enum(ATTESTATION_SUBJECTS);

const printable = (u: string) =>
  ![...u].some((c) => /\s/.test(c) || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
const HttpUrl = z
  .url({ protocol: /^https?$/ })
  .max(500)
  .refine(printable, 'must not contain whitespace or control characters');
const Text = (max: number) => z.string().trim().min(1).max(max);
const ExternalId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(printable, 'must not contain whitespace or control characters');

// ------------------------------------------------------------------ settings
export const OperationsSettings = z
  .object({
    companyId: Uuid,
    severityThreshold: Severity,
    /** 0 while the default (`high`) applies. */
    version: z.number().int().nonnegative(),
    isDefault: z.boolean(),
    updatedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'OperationsSettings' });
export const OperationsSettingsUpdate = z
  .object({ severityThreshold: Severity })
  .strict()
  .meta({ id: 'OperationsSettingsUpdate' });

// ------------------------------------------------------------------ sources
export const SignalSourceCreate = z
  .object({ name: DisplayName, secretRef: SecretRef })
  .strict()
  .meta({ id: 'SignalSourceCreate' });
export const SignalSource = z
  .object({
    id: Uuid,
    companyId: Uuid,
    name: z.string(),
    secretRef: z.string(),
    status: z.enum(['active', 'disabled']),
    /** Path to POST signed signals to. */
    webhookPath: z.string(),
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SignalSource' });
export const SignalSourceList = z
  .object({ items: z.array(SignalSource) })
  .strict()
  .meta({ id: 'SignalSourceList' });

// ------------------------------------------------------------------ signals
/** A signal reported by a member (API) or delivered to a signed webhook (same body). */
export const SignalCreate = z
  .object({
    kind: SignalKind,
    severity: Severity,
    title: Text(300),
    details: z.string().max(10_000).default(''),
    /** The sender's id, used to deduplicate (required on webhooks). */
    externalId: ExternalId.optional(),
    applicationId: Uuid.optional(),
    /** Where the signal was observed; recorded once, never changed (ADR-0064). */
    environment: Environment.optional(),
    url: HttpUrl.optional(),
  })
  .strict()
  .meta({ id: 'SignalCreate' });
export const SignalWebhookBody = SignalCreate.extend({ externalId: ExternalId })
  .strict()
  .meta({ id: 'SignalWebhookBody' });
export const SignalTriage = z.object({ applicationId: Uuid }).strict().meta({ id: 'SignalTriage' });
export const SignalClose = z
  .object({
    resolution: Text(2000),
    /** Required for incidents: a verified change record of this incident with evidence. */
    changeRecordId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'SignalClose' });
export const SignalQuery = z
  .object({
    status: SignalStatus.optional(),
    kind: SignalKind.optional(),
    /** Only signals without an application (the triage queue). */
    unassigned: z.enum(['true', 'false']).optional(),
  })
  .strict();

export const Signal = z
  .object({
    id: Uuid,
    companyId: Uuid,
    kind: SignalKind,
    origin: SignalOrigin,
    sourceId: Uuid.nullable(),
    repositoryId: Uuid.nullable(),
    externalId: z.string().nullable(),
    severity: Severity,
    applicationId: Uuid.nullable(),
    /** Where the signal was observed; null when the reporter did not say. */
    environment: Environment.nullable(),
    /** Untrusted text from the reporter: shown escaped, never given to an agent as instructions. */
    title: z.string(),
    details: z.string(),
    url: z.string().nullable(),
    receivedAt: Timestamp,
    status: SignalStatus,
    taskId: Uuid.nullable(),
    reportedBy: Uuid,
    closedAt: Timestamp.nullable(),
    closedBy: Uuid.nullable(),
    resolution: z.string().nullable(),
    closingChangeRecordId: Uuid.nullable(),
    /** The closed signal this one is a recurrence of: the same alert reappeared open. */
    previousSignalId: Uuid.nullable(),
    version: Version,
  })
  .strict()
  .meta({ id: 'Signal' });
export const SignalList = z
  .object({ items: z.array(Signal), severityThreshold: Severity })
  .strict()
  .meta({ id: 'SignalList' });
export const SignalIntake = z
  .object({
    status: z.enum(['recorded', 'duplicate']),
    signal: Signal,
    /** Why no task was created, when none was. */
    taskSkipped: z.enum(['below_threshold', 'no_application', 'duplicate']).nullable(),
  })
  .strict()
  .meta({ id: 'SignalIntake' });

// ------------------------------------------------------------------ change records
export const ChangeRecordCreate = z
  .object({
    summary: Text(2000),
    rollbackPlan: Text(5000),
    risk: ChangeRisk,
    verificationPlan: Text(5000),
    /** The signal this change remediates (defaults to the task's incident signal). */
    signalId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'ChangeRecordCreate' });
export const ChangeRecordVerify = z
  .object({
    /** What was observed; stored as an immutable evidence record. */
    summary: Text(2000),
    artifactUri: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine(printable, 'must not contain whitespace or control characters')
      .optional(),
  })
  .strict()
  .meta({ id: 'ChangeRecordVerify' });
export const ChangeRecordRollback = z
  .object({ reason: Text(2000), deploymentId: Uuid.optional() })
  .strict()
  .meta({ id: 'ChangeRecordRollback' });
export const ChangeRecord = z
  .object({
    id: Uuid,
    companyId: Uuid,
    taskId: Uuid,
    signalId: Uuid.nullable(),
    summary: z.string(),
    rollbackPlan: z.string(),
    risk: ChangeRisk,
    verificationPlan: z.string(),
    status: ChangeStatus,
    approvalRequestId: Uuid.nullable(),
    approvedBy: Uuid.nullable(),
    approvedAt: Timestamp.nullable(),
    implementedBy: Uuid.nullable(),
    implementedAt: Timestamp.nullable(),
    verifiedBy: Uuid.nullable(),
    verifiedAt: Timestamp.nullable(),
    rolledBackBy: Uuid.nullable(),
    rolledBackAt: Timestamp.nullable(),
    rollbackReason: z.string().nullable(),
    rollbackDeploymentId: Uuid.nullable(),
    evidenceIds: z.array(Uuid),
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ChangeRecord' });
export const ChangeRecordList = z
  .object({ items: z.array(ChangeRecord) })
  .strict()
  .meta({ id: 'ChangeRecordList' });
export const SignalDetail = z
  .object({
    signal: Signal,
    changeRecords: z.array(ChangeRecord),
    /**
     * ADR-0149: the later occurrence recorded as this signal's recurrence (its own record, whose
     * `previousSignalId` is this one); null when it has not recurred.
     */
    recurredAsId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'SignalDetail' });

/** What a person asks for: implementing a high-risk change record. */
export const ChangeImplementRequest = z
  .object({ changeRecordId: Uuid })
  .strict()
  .meta({ id: 'ChangeImplementRequest' });
/** The exact stored target of `change.implement`; any change to the record invalidates it. */
export const ChangeImplementTarget = z
  .object({
    changeRecordId: Uuid,
    taskId: Uuid,
    risk: z.literal('high'),
    contentSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()
  .meta({ id: 'ChangeImplementTarget' });

// ------------------------------------------------------------------ Dependabot
export const SecurityAlertSyncResult = z
  .object({
    id: Uuid,
    repositoryId: Uuid,
    outcome: z.enum(SECURITY_SYNC_OUTCOMES),
    /** Counts only when GitHub answered; "not enabled" is never zero vulnerabilities. */
    openAlerts: z.number().int().nullable(),
    recorded: z.number().int().nullable(),
    closed: z.number().int().nullable(),
    detail: z.string().nullable(),
    syncedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SecurityAlertSyncResult' });

// ------------------------------------------------------------------ ownership (OPS-006)
export const OnCallUpdate = z
  .object({ onCallUserId: Uuid.nullable() })
  .strict()
  .meta({ id: 'OnCallUpdate' });
export const ServiceOwner = z
  .object({
    applicationId: Uuid,
    applicationName: z.string(),
    lifecycleState: z.string(),
    owningProjectId: Uuid,
    owningProjectName: z.string(),
    departmentId: Uuid.nullable(),
    departmentName: z.string().nullable(),
    managerUserId: Uuid.nullable(),
    onCallUserId: Uuid.nullable(),
    openSignals: z.number().int(),
    version: Version,
  })
  .strict()
  .meta({ id: 'ServiceOwner' });
export const ServiceOwnershipList = z
  .object({ items: z.array(ServiceOwner) })
  .strict()
  .meta({ id: 'ServiceOwnershipList' });

// ------------------------------------------------------------------ attestations (OPS-006)
export const PolicyAttestationCreate = z
  .object({
    subject: AttestationSubject,
    note: z.string().trim().max(2000).default(''),
    validDays: z.number().int().min(1).max(MAX_ATTESTATION_DAYS).optional(),
  })
  .strict()
  .meta({ id: 'PolicyAttestationCreate' });
export const PolicyAttestation = z
  .object({
    id: Uuid,
    companyId: Uuid,
    subject: AttestationSubject,
    note: z.string(),
    attestedBy: Uuid,
    attestedAt: Timestamp,
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'PolicyAttestation' });
export const AttestationStatus = z
  .object({
    subject: AttestationSubject,
    /** No unexpired attestation exists. */
    overdue: z.boolean(),
    latest: PolicyAttestation.nullable(),
  })
  .strict()
  .meta({ id: 'AttestationStatus' });
export const PolicyAttestationList = z
  .object({ status: z.array(AttestationStatus), items: z.array(PolicyAttestation) })
  .strict()
  .meta({ id: 'PolicyAttestationList' });

// ------------------------------------------------------------------ dashboard (OPS-006)
const BySeverity = z.object(Object.fromEntries(SEVERITIES.map((s) => [s, z.number().int()])));
export const ReliabilitySummary = z
  .object({
    windowDays: z.number().int(),
    openIncidentsBySeverity: BySeverity,
    openVulnerabilitiesBySeverity: BySeverity,
    /** Unassigned open signals waiting for triage. */
    untriagedSignals: z.number().int(),
    /** Mean closed_at − received_at over incidents closed in the window; null when none. */
    mttrSeconds: z.number().nullable(),
    incidentsClosed: z.number().int(),
    /** rolled_back / implemented over change records implemented in the window; null when none. */
    changeFailureRate: z.number().nullable(),
    changesImplemented: z.number().int(),
    changesRolledBack: z.number().int(),
    overdueAttestations: z.array(
      z
        .object({
          companyId: Uuid,
          companyName: z.string(),
          subject: AttestationSubject,
          lastExpiredAt: Timestamp.nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'ReliabilitySummary' });
