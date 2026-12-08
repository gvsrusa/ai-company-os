import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0236 (Cowork slice 12b): a custom ACP (Agent Client Protocol v1) agent registered on one
 * enrolled private installation, repaired by version-checked revisions, handshaken and certified
 * per mode. A registration revision is the reviewed invocation: the installation-resolved
 * executable path, the structured argument vector and its digest, the adapter, protocol and
 * transport, and the credential references (environment name → tenant secret and version; never
 * a value). The installation resolves the executable (metadata and digest only). A handshake is
 * execution behind the isolated job gate, so while the queue 2a/2b proofs are open every attempt
 * is recorded as `refused` with the checks it was decided on. A successful handshake is never a
 * passed task: only a mode whose bounded task passed on the exact tuple is certified.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const NoControl = (s: string) => !/\p{Cc}/u.test(s);

export const AcpAdapterId = z.enum(['acp_stdio']).meta({ id: 'AcpAdapterId' });
/** Only stdio is supported; any other transport is refused at registration. */
export const AcpTransport = z.enum(['stdio']).meta({ id: 'AcpTransport' });

/** An absolute executable path on the installation: no `.`/`..` segments, no trailing slash. */
export const AcpExecutablePath = z
  .string()
  .min(2)
  .max(1024)
  .regex(/^\//, 'must be absolute')
  .refine(NoControl, 'no control characters')
  .refine((p) => !/(^|\/)\.\.?(\/|$)/.test(p) && !p.includes('//') && !p.endsWith('/'), {
    message: 'must be a normalized absolute path',
  })
  .meta({ id: 'AcpExecutablePath' });

/** The structured argument vector (never a shell string). */
export const AcpArguments = z
  .array(z.string().min(1).max(512).refine(NoControl, 'no control characters'))
  .max(32)
  .meta({ id: 'AcpArguments' });

const ReservedEnv = /^(PATH|HOME)$|^(LD_|DYLD_|AICOS_)/;
export const AcpEnvName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
  .refine((s) => !ReservedEnv.test(s), 'reserved environment name')
  .meta({ id: 'AcpEnvName' });

/** A credential reference as submitted: the tenant secret (by name, in the company) for `env`. */
export const AcpCredentialReferenceInput = z
  .object({ env: AcpEnvName, secret: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/) })
  .strict()
  .meta({ id: 'AcpCredentialReferenceInput' });

const uniqueEnv = (refs: { env: string }[]) => new Set(refs.map((r) => r.env)).size === refs.length;

const invocationShape = {
  executablePath: AcpExecutablePath,
  arguments: AcpArguments,
  transport: AcpTransport,
  credentialReferences: z
    .array(AcpCredentialReferenceInput)
    .max(8)
    .refine(uniqueEnv, 'environment names must be distinct'),
};

/** `POST …/acp-registrations` (owner/admin, optional Idempotency-Key). */
export const AcpRegistrationCreate = z
  .object({
    name: z.string().trim().min(1).max(80).refine(NoControl, 'no control characters'),
    ...invocationShape,
  })
  .strict()
  .meta({ id: 'AcpRegistrationCreate' });

/** `POST /v1/acp-registrations/{registrationId}/revisions`: a version-checked repair. */
export const AcpRegistrationRepair = z
  .object({ expectedRevision: z.number().int().min(1), ...invocationShape })
  .strict()
  .meta({ id: 'AcpRegistrationRepair' });

/** `POST …/acp-registrations/preview`: review an invocation (and its diff for a repair). */
export const AcpRegistrationPreviewRequest = z
  .object({ registrationId: Uuid.nullable(), ...invocationShape })
  .strict()
  .meta({ id: 'AcpRegistrationPreviewRequest' });

/** A pinned credential reference: the secret's id and the version the revision was reviewed at. */
export const AcpCredentialReference = z
  .object({
    env: AcpEnvName,
    secretId: Uuid,
    secretName: z.string(),
    version: z.number().int().min(1),
  })
  .strict()
  .meta({ id: 'AcpCredentialReference' });

export const AcpReviewedInvocation = z
  .object({
    executablePath: AcpExecutablePath,
    arguments: AcpArguments,
    argumentsDigest: Sha256,
    transport: AcpTransport,
    adapter: AcpAdapterId,
    adapterVersion: z.string(),
    protocolVersion: z.literal('acp/1'),
    credentialReferences: z.array(AcpCredentialReference).max(8),
    /** Over the executable path, arguments, transport, adapter, protocol and references. */
    invocationDigest: Sha256,
  })
  .strict()
  .meta({ id: 'AcpReviewedInvocation' });

export const AcpInvocationChange = z
  .object({
    field: z.enum(['executablePath', 'arguments', 'transport', 'credentialReferences']),
    from: z.string(),
    to: z.string(),
  })
  .strict()
  .meta({ id: 'AcpInvocationChange' });

export const AcpRegistrationPreview = z
  .object({
    reviewed: AcpReviewedInvocation,
    /** The revision a repair would replace (null: a new registration). */
    basedOnRevision: z.number().int().min(1).nullable(),
    changes: z.array(AcpInvocationChange),
  })
  .strict()
  .meta({ id: 'AcpRegistrationPreview' });

export const AcpResolutionStatus = z
  .enum(['resolved', 'missing', 'notExecutable', 'failed'])
  .meta({ id: 'AcpResolutionStatus' });

/** What the installation last found at the current revision's executable path. */
export const AcpResolution = z
  .object({
    status: AcpResolutionStatus,
    executableSha256: Sha256.nullable(),
    observedAt: Timestamp,
    receivedAt: Timestamp,
    expiresAt: Timestamp,
    /** Not expired. */
    current: z.boolean(),
  })
  .strict()
  .meta({ id: 'AcpResolution' });

export const ACP_CHECKS = [
  'installationActive',
  'installationOnline',
  'executableResolved',
  'transportSupported',
  'credentialReferencesCurrent',
  'isolatingRuntime',
  'brokerModelEffects',
  'brokerToolEffects',
  'credentialCutoff',
  'replacementDrain',
] as const;

export const AcpCheck = z
  .object({
    check: z.enum(ACP_CHECKS),
    met: z.boolean(),
    observedBy: z.enum(['platform', 'customerHost', 'notObserved']),
    detail: z.string().min(1).max(300),
  })
  .strict()
  .refine((c) => !(c.observedBy === 'notObserved' && c.met), 'nothing unobserved counts as met')
  .meta({ id: 'AcpCheck' });

export const AcpHandshakeOutcome = z
  .enum([
    'refused',
    'handshaken',
    'missingExecutable',
    'offline',
    'authenticationRequired',
    'incompatible',
    'malformedOutput',
    'timedOut',
    'stopped',
  ])
  .meta({ id: 'AcpHandshakeOutcome' });

export const AcpMode = z
  .object({ id: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/), name: z.string().max(100) })
  .strict()
  .meta({ id: 'AcpMode' });

/** What a successful handshake negotiated. It proves the protocol, never a task. */
export const AcpHandshakeFacts = z
  .object({
    protocolVersion: z.number().int(),
    agentName: z.string().nullable(),
    agentVersion: z.string().nullable(),
    capabilities: z.record(z.string(), z.boolean()),
    authMethods: z.array(z.string()).max(8),
    modes: z.array(AcpMode).max(16),
  })
  .strict()
  .meta({ id: 'AcpHandshakeFacts' });

export const AcpHandshakeAttempt = z
  .object({
    id: Uuid,
    revision: z.number().int().min(1),
    invocationDigest: Sha256,
    /** The resolution the person reviewed (null: missing or not resolved). */
    executableSha256: Sha256.nullable(),
    resolutionStatus: AcpResolutionStatus.nullable(),
    adapter: AcpAdapterId,
    adapterVersion: z.string(),
    protocolVersion: z.literal('acp/1'),
    transport: AcpTransport,
    outcome: AcpHandshakeOutcome,
    code: z.string().regex(/^[a-z][a-z_]{1,40}$/),
    reason: z.string().min(1).max(500),
    checks: z.array(AcpCheck).min(1).max(16),
    handshake: AcpHandshakeFacts.nullable(),
    runtime: z.string().nullable(),
    exit: z.record(z.string(), z.unknown()).nullable(),
    requestedBy: Uuid,
    requestedAt: Timestamp,
  })
  .strict()
  .superRefine((a, ctx) => {
    if (a.outcome === 'refused' && (a.handshake || a.runtime || a.exit))
      ctx.addIssue({ code: 'custom', message: 'a refusal executed nothing' });
    if (a.outcome === 'handshaken' && (!a.handshake || !a.checks.every((c) => c.met)))
      ctx.addIssue({ code: 'custom', message: 'only a handshake with every check met succeeds' });
  })
  .meta({ id: 'AcpHandshakeAttempt' });

export const AcpModeCertification = z
  .object({
    id: Uuid,
    revision: z.number().int().min(1),
    mode: z.string(),
    autonomy: z.enum(['supervised', 'fullAuto']),
    executableSha256: Sha256,
    invocationDigest: Sha256,
    runtime: z.string(),
    mcpConfigDigest: Sha256,
    handshakeAttemptId: Uuid,
    certifiedAt: Timestamp,
    /** Of the current revision, and its executable is the one resolved now. */
    current: z.boolean(),
  })
  .strict()
  .meta({ id: 'AcpModeCertification' });

/** One row of the mode matrix of the current revision. */
export const AcpModeQualification = z
  .object({
    mode: z.string(),
    name: z.string(),
    /** Advertised by the latest successful handshake of the current revision. */
    advertised: z.boolean(),
    /** A bounded task passed in this mode on the current tuple (not merely a handshake). */
    certified: z.boolean(),
    autonomy: z.enum(['supervised', 'fullAuto']).nullable(),
    eligibleNow: z.boolean(),
    /** Why it may not be launched now (empty when eligible). */
    missing: z.array(z.string()),
  })
  .strict()
  .meta({ id: 'AcpModeQualification' });

/**
 * What an operator may conclude about a registration now. `unresolved`: the installation has not
 * resolved the current revision's executable (or that expired). `unchecked`: resolved, no attempt
 * yet. `retestRequired`: repaired, no attempt of the new revision. `drifted`: another executable
 * is resolved than the one last reviewed. `refused`: the latest attempt was refused before any
 * execution. `handshaken`: the protocol answered but no mode is certified. `certified`: at least
 * one mode is certified on the current tuple.
 */
export const AcpRegistrationState = z
  .enum([
    'unresolved',
    'unchecked',
    'missingExecutable',
    'offline',
    'authenticationRequired',
    'incompatible',
    'refused',
    'failed',
    'drifted',
    'retestRequired',
    'handshaken',
    'certified',
    'revoked',
  ])
  .meta({ id: 'AcpRegistrationState' });

export const AcpRegistrationRevocation = z
  .object({
    registrationId: Uuid,
    revision: z.number().int().min(1),
    reason: z.string(),
    revokedBy: Uuid,
    revokedAt: Timestamp,
    /** `alreadyRevoked`: the original revocation is returned. */
    outcome: z.enum(['recorded', 'alreadyRevoked']),
  })
  .strict()
  .meta({ id: 'AcpRegistrationRevocation' });

export const AcpRegistration = z
  .object({
    id: Uuid,
    poolId: Uuid,
    installationId: Uuid,
    name: z.string(),
    state: AcpRegistrationState,
    revision: z.number().int().min(1),
    current: AcpReviewedInvocation,
    /** What the latest repair changed (empty for revision 1). */
    repairChanges: z.array(AcpInvocationChange),
    resolution: AcpResolution.nullable(),
    /** The prerequisites of a handshake of the current revision now. */
    checks: z.array(AcpCheck),
    /** A handshake attempt may be recorded now (it is refused while any check is unmet). */
    canHandshake: z.boolean(),
    attempts: z.array(AcpHandshakeAttempt).max(10),
    certifications: z.array(AcpModeCertification).max(10),
    modes: z.array(AcpModeQualification).max(16),
    /** Bounded full-auto is offered only for a currently certified full-auto mode and mandate. */
    fullAuto: z.object({ offered: z.boolean(), missing: z.array(z.string()) }).strict(),
    revocation: AcpRegistrationRevocation.omit({ registrationId: true, outcome: true }).nullable(),
    createdBy: Uuid,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'AcpRegistration' });

/** `GET /v1/worker-pools/{poolId}/installations/{installationId}/acp-registrations`. */
export const InstallationAcpRegistrations = z
  .object({
    poolId: Uuid,
    installationId: Uuid,
    checkedAt: Timestamp,
    liveExecution: z.object({ enabled: z.boolean(), reason: z.string() }).strict(),
    adapter: z
      .object({
        id: AcpAdapterId,
        adapterVersion: z.string(),
        protocolVersion: z.literal('acp/1'),
        transports: z.array(AcpTransport),
      })
      .strict(),
    registrations: z.array(AcpRegistration).max(50),
  })
  .strict()
  .meta({ id: 'InstallationAcpRegistrations' });

/**
 * `POST /v1/acp-registrations/{registrationId}/handshake-attempts` (owner/admin, optional
 * Idempotency-Key). The revision and resolved digest are what the person reviewed; another
 * current revision or resolution answers 412 and records nothing.
 */
export const AcpHandshakeAttemptRequest = z
  .object({ revision: z.number().int().min(1), executableSha256: Sha256.nullable() })
  .strict()
  .meta({ id: 'AcpHandshakeAttemptRequest' });

/** `POST /v1/acp-registrations/{registrationId}/revocation` (owner/admin). */
export const AcpRegistrationRevocationRequest = z
  .object({
    reason: z.string().trim().min(1).max(500).refine(NoControl, 'no control characters'),
  })
  .strict()
  .meta({ id: 'AcpRegistrationRevocationRequest' });

/** `GET /v1/worker-pools/installations/{installationId}/acp-registrations` (installation). */
export const AcpWorkerRegistrations = z
  .object({
    registrations: z
      .array(
        z
          .object({
            registrationId: Uuid,
            revision: z.number().int().min(1),
            executablePath: AcpExecutablePath,
          })
          .strict(),
      )
      .max(50),
  })
  .strict()
  .meta({ id: 'AcpWorkerRegistrations' });

/** `POST /v1/worker-pools/installations/{installationId}/acp-resolutions` (installation). */
export const AcpResolutionReport = z
  .object({
    registrationId: Uuid,
    revision: z.number().int().min(1),
    status: AcpResolutionStatus,
    executableSha256: Sha256.nullable(),
    observedAt: Timestamp,
  })
  .strict()
  .refine((r) => (r.status === 'resolved') === (r.executableSha256 !== null), {
    message: 'only a resolved executable has a digest, and it always does',
    path: ['executableSha256'],
  })
  .meta({ id: 'AcpResolutionReport' });

export const AcpResolutionRecorded = z
  .object({
    registrationId: Uuid,
    revision: z.number().int().min(1),
    outcome: z.literal('recorded'),
    receivedAt: Timestamp,
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'AcpResolutionRecorded' });

export type AcpRegistration = z.infer<typeof AcpRegistration>;
export type AcpRegistrationState = z.infer<typeof AcpRegistrationState>;
export type AcpHandshakeAttempt = z.infer<typeof AcpHandshakeAttempt>;
export type AcpCheck = z.infer<typeof AcpCheck>;
export type AcpInvocationChange = z.infer<typeof AcpInvocationChange>;
export type InstallationAcpRegistrations = z.infer<typeof InstallationAcpRegistrations>;
export type AcpRegistrationCreate = z.infer<typeof AcpRegistrationCreate>;
export type AcpRegistrationRepair = z.infer<typeof AcpRegistrationRepair>;
export type AcpResolutionReport = z.infer<typeof AcpResolutionReport>;
