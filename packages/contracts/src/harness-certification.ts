import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { CliProbeId, CliVersion, ExecutableSha256 } from './cli-inventory.js';

/**
 * ADR-0229 (Cowork slice 12): certification of one mediated external harness on a private
 * installation. A tuple is the installation, the detected binary version and executable digest,
 * the adapter and protocol version, the transport, the mode, the runtime and the effective MCP
 * configuration digest. Detection (ADR-0220) is never certification. Live certification and
 * launch stay disabled until the queue 2a isolating-runtime and 2b broker proofs pass: until then
 * every attempt is recorded as `refused` with the prerequisite checks it was decided on.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** The only adapter: Codex CLI `exec --json`, driven over stdio. */
export const HarnessAdapterId = z.enum(['codex_exec']).meta({ id: 'HarnessAdapterId' });
/** `readOnly`: Codex's read-only sandbox, no approvals, no write-back. Full-auto is separate. */
export const HarnessMode = z.enum(['readOnly']).meta({ id: 'HarnessMode' });
export const HarnessTransport = z.enum(['stdio']).meta({ id: 'HarnessTransport' });

export const HarnessAdapter = z
  .object({
    id: HarnessAdapterId,
    probe: CliProbeId,
    adapterVersion: z.string().regex(/^[0-9]+(\.[0-9]+){0,2}$/),
    protocolVersion: z.string().regex(/^[a-z][a-z0-9.-]{0,39}\/[0-9]+$/),
    transport: HarnessTransport,
    modes: z.array(HarnessMode).min(1),
  })
  .strict()
  .meta({ id: 'HarnessAdapter' });

/**
 * What a reader may conclude about one catalog backend on one installation now. `unsupported`:
 * no adapter exists for it. `detected`: the binary is detected but a prerequisite for a test is
 * unmet. `eligibleForTest`: every prerequisite is met. `certified`: a current certified tuple
 * matches the detected binary. `drifted`: the certified binary or version is no longer what is
 * detected. `revoked`: the installation, its pool or the certified tuple is revoked.
 */
export const HarnessTupleState = z
  .enum([
    'notDetected',
    'detected',
    'offline',
    'unsupported',
    'eligibleForTest',
    'certified',
    'drifted',
    'revoked',
  ])
  .meta({ id: 'HarnessTupleState' });

export const HARNESS_CHECKS = [
  'installationActive',
  'installationOnline',
  'binaryDetected',
  'adapterSupportsVersion',
  'isolatingRuntime',
  'brokerModelEffects',
  'brokerToolEffects',
  'credentialCutoff',
  'replacementDrain',
] as const;
export const HarnessCheckName = z.enum(HARNESS_CHECKS).meta({ id: 'HarnessCheckName' });

/**
 * One prerequisite and who observed it: the platform itself, the customer-managed host (its own
 * report), or nobody. Nothing unobserved counts as met.
 */
export const HarnessCheck = z
  .object({
    check: HarnessCheckName,
    met: z.boolean(),
    observedBy: z.enum(['platform', 'customerHost', 'notObserved']),
    detail: z.string().min(1).max(300),
  })
  .strict()
  .refine((c) => !(c.observedBy === 'notObserved' && c.met), 'nothing unobserved counts as met')
  .meta({ id: 'HarnessCheck' });

export const HarnessOutcome = z
  .enum([
    'refused',
    'passed',
    'failed',
    'deniedTool',
    'malformedOutput',
    'timedOut',
    'stopped',
    'workerLost',
  ])
  .meta({ id: 'HarnessOutcome' });

/** `unknown`: the harness reported no usable usage; `fenced`: settled against the reservation. */
export const HarnessUsage = z
  .object({
    disposition: z.enum(['none', 'known', 'unknown', 'fenced']),
    inputTokens: z.number().int().nonnegative().nullable(),
    cachedInputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((u, ctx) => {
    const known = u.inputTokens !== null && u.outputTokens !== null;
    if ((u.disposition === 'known') !== known)
      ctx.addIssue({ code: 'custom', message: 'token counts exist exactly when usage is known' });
    if (
      u.disposition !== 'known' &&
      (u.inputTokens !== null || u.cachedInputTokens !== null || u.outputTokens !== null)
    )
      ctx.addIssue({ code: 'custom', message: 'token counts exist exactly when usage is known' });
  })
  .meta({ id: 'HarnessUsage' });

/** One effect the adapter observed in the harness's event stream (never its content). */
export const HarnessObservedOperation = z
  .object({
    kind: z.enum(['mcpToolCall', 'commandExecution', 'fileChange', 'webSearch', 'agentMessage']),
    server: z.string().max(100).nullable(),
    tool: z.string().max(100).nullable(),
    permitted: z.boolean(),
  })
  .strict()
  .meta({ id: 'HarnessObservedOperation' });

export const HarnessExitReceipt = z
  .object({
    stopReason: z.enum([
      'completed',
      'failed',
      'timeout',
      'stopRequested',
      'deniedTool',
      'malformedOutput',
      'outputLimit',
      'workspaceModified',
    ]),
    exitCode: z.number().int().nullable(),
    signal: z.number().int().nullable(),
    durationMs: z.number().int().nonnegative(),
    /** No process of the harness's process group remained after the stop. */
    processTreeTerminated: z.boolean(),
    observedOperations: z.array(HarnessObservedOperation).max(200),
  })
  .strict()
  .meta({ id: 'HarnessExitReceipt' });

export const HarnessCleanupReceipt = z
  .object({
    /** The per-run harness home (configuration, session files) was removed. */
    homeRemoved: z.boolean(),
    /** Read-only mode: the pinned workspace's digest is unchanged after the run. */
    workspaceUnchanged: z.boolean().nullable(),
    /** A process of the harness's group outlived it (it was then killed). */
    strayProcessesRemained: z.boolean(),
  })
  .strict()
  .meta({ id: 'HarnessCleanupReceipt' });

export const HarnessAttempt = z
  .object({
    id: Uuid,
    probe: CliProbeId,
    binaryVersion: CliVersion,
    executableSha256: ExecutableSha256,
    detectionReportId: Uuid,
    adapter: HarnessAdapterId,
    adapterVersion: z.string(),
    protocolVersion: z.string(),
    transport: HarnessTransport,
    mode: HarnessMode,
    runtime: z.string().nullable(),
    mcpConfigDigest: Sha256.nullable(),
    outcome: HarnessOutcome,
    code: z.string().regex(/^[a-z][a-z_]{1,40}$/),
    reason: z.string().min(1).max(500),
    checks: z.array(HarnessCheck).min(1).max(16),
    usage: HarnessUsage,
    exit: HarnessExitReceipt.nullable(),
    cleanup: HarnessCleanupReceipt.nullable(),
    runId: Uuid.nullable(),
    requestedBy: Uuid,
    requestedAt: Timestamp,
  })
  .strict()
  .superRefine((a, ctx) => {
    if (
      a.outcome === 'refused' &&
      (a.exit || a.cleanup || a.runId || a.usage.disposition !== 'none')
    )
      ctx.addIssue({ code: 'custom', message: 'a refusal executed nothing' });
    if (a.outcome === 'passed' && !a.checks.every((c) => c.met))
      ctx.addIssue({ code: 'custom', message: 'only an attempt with every check met passes' });
  })
  .meta({ id: 'HarnessAttempt' });

export const HarnessCertifiedTuple = z
  .object({
    id: Uuid,
    probe: CliProbeId,
    binaryVersion: CliVersion,
    executableSha256: ExecutableSha256,
    adapter: HarnessAdapterId,
    adapterVersion: z.string(),
    protocolVersion: z.string(),
    transport: HarnessTransport,
    mode: HarnessMode,
    runtime: z.string(),
    mcpConfigDigest: Sha256,
    attemptId: Uuid,
    certifiedAt: Timestamp,
    revocation: z
      .object({ reason: z.string(), revokedBy: Uuid, revokedAt: Timestamp })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'HarnessCertifiedTuple' });

const Detection = z
  .object({
    version: CliVersion,
    executableSha256: ExecutableSha256,
    reportId: Uuid,
    receivedAt: Timestamp,
    expiresAt: Timestamp,
    /** The detection is in the latest report, and that report has not expired. */
    current: z.boolean(),
  })
  .strict();

export const HarnessBackendCertification = z
  .object({
    probe: CliProbeId,
    name: z.string(),
    state: HarnessTupleState,
    /** The adapter for this backend; null: none exists (`unsupported`). */
    adapter: HarnessAdapter.nullable(),
    /** Modes certified for the currently detected binary (only these may be offered to launch). */
    certifiedModes: z.array(HarnessMode),
    /** The latest successful detection, current or not. */
    detection: Detection.nullable(),
    /** The prerequisites of a certification test now (empty without an adapter). */
    checks: z.array(HarnessCheck),
    /** An attempt for the current detection may be recorded now (it is refused while any check
     * is unmet). */
    canAttempt: z.boolean(),
    /** Certified tuples of this backend on this installation, newest first (at most 5). */
    certifications: z.array(HarnessCertifiedTuple).max(5),
    /** Attempts on this installation, newest first (at most 10). */
    attempts: z.array(HarnessAttempt).max(10),
  })
  .strict()
  .meta({ id: 'HarnessBackendCertification' });

/** `GET /v1/worker-pools/{poolId}/installations/{installationId}/harness-certification`. */
export const InstallationHarnessCertification = z
  .object({
    poolId: Uuid,
    installationId: Uuid,
    checkedAt: Timestamp,
    /** Live certification and launch of any harness on any installation (false until qualified). */
    liveExecution: z.object({ enabled: z.boolean(), reason: z.string() }).strict(),
    backends: z.array(HarnessBackendCertification),
  })
  .strict()
  .meta({ id: 'InstallationHarnessCertification' });

/**
 * `POST …/harness-certification/attempts` (owner/admin, optional Idempotency-Key). The version
 * and digest are the detection the person reviewed; another current detection answers 412.
 */
export const HarnessAttemptRequest = z
  .object({
    probe: z.literal('codex'),
    mode: HarnessMode,
    binaryVersion: CliVersion,
    executableSha256: ExecutableSha256,
  })
  .strict()
  .meta({ id: 'HarnessAttemptRequest' });

/** `POST /v1/harness-tuples/{tupleId}/revocation` (owner/admin). */
export const HarnessTupleRevocationRequest = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((s) => !/\p{Cc}/u.test(s), 'no control characters'),
  })
  .strict()
  .meta({ id: 'HarnessTupleRevocationRequest' });

export const HarnessTupleRevocation = z
  .object({
    tupleId: Uuid,
    reason: z.string(),
    revokedBy: Uuid,
    revokedAt: Timestamp,
    /** `alreadyRevoked`: the tuple was revoked before; the original revocation is returned. */
    outcome: z.enum(['recorded', 'alreadyRevoked']),
  })
  .strict()
  .meta({ id: 'HarnessTupleRevocation' });

export type HarnessAttempt = z.infer<typeof HarnessAttempt>;
export type HarnessCheck = z.infer<typeof HarnessCheck>;
export type HarnessBackendCertification = z.infer<typeof HarnessBackendCertification>;
export type InstallationHarnessCertification = z.infer<typeof InstallationHarnessCertification>;
export type HarnessAttemptRequest = z.infer<typeof HarnessAttemptRequest>;
export type HarnessTupleState = z.infer<typeof HarnessTupleState>;
