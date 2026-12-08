import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0220 (Cowork slice 11): the CLI agents an enrolled private worker installation detected
 * on its host. The worker runs a fixed catalog of metadata-only probes and reports bounded
 * results; the platform derives freshness, certification and current eligibility on every read.
 * Detection is not certification, and never enables launch (ADR-0045).
 */

/** The fixed probe catalog, in display order. */
export const CLI_PROBE_IDS = ['claude_code', 'codex', 'gemini_cli', 'hermes', 'openclaw'] as const;
export const CliProbeId = z.enum(CLI_PROBE_IDS).meta({ id: 'CliProbeId' });

/** Product names of the catalog entries (proposed product content, not tenant data). */
export const CLI_PROBE_NAMES: Record<z.infer<typeof CliProbeId>, string> = {
  claude_code: 'Claude Code',
  codex: 'Codex',
  gemini_cli: 'Gemini CLI',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
};

/**
 * What one probe observed. `unsupportedProbe`: the worker ships no enabled probe for that entry
 * (its executable or a metadata-only invocation is not known); nothing was run.
 */
export const CliProbeStatus = z
  .enum(['detected', 'missing', 'timedOut', 'unsupportedProbe', 'failed'])
  .meta({ id: 'CliProbeStatus' });

/** Why a probe that found its executable failed. */
export const CliProbeFailure = z
  .enum(['nonZeroExit', 'unrecognizedOutput', 'outputTooLarge', 'notExecutable', 'spawnFailed'])
  .meta({ id: 'CliProbeFailure' });

/** A version parsed from the probe's output (never the raw output). */
export const CliVersion = z
  .string()
  .regex(/^[0-9][0-9A-Za-z.+_-]{0,63}$/)
  .meta({ id: 'CliVersion' });

/** SHA-256 of the executable's contents (never its path). */
export const ExecutableSha256 = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/)
  .meta({ id: 'ExecutableSha256' });

export const CliProbeObservation = z
  .object({
    probe: CliProbeId,
    status: CliProbeStatus,
    version: CliVersion.nullable(),
    executableSha256: ExecutableSha256.nullable(),
    failure: CliProbeFailure.nullable(),
  })
  .strict()
  .superRefine((o, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (o.status === 'detected') {
      if (o.version === null || o.executableSha256 === null)
        fail('a detection carries the version and the executable digest');
      if (o.failure !== null) fail('a detection has no failure');
    } else if (o.version !== null) fail('only a detection carries a version');
    if (o.status === 'failed' && o.failure === null) fail('a failed probe says why');
    if (o.status !== 'detected' && o.status !== 'failed' && o.failure !== null)
      fail('only a failed probe has a failure');
    if ((o.status === 'missing' || o.status === 'unsupportedProbe') && o.executableSha256 !== null)
      fail('nothing was found to fingerprint');
  })
  .meta({ id: 'CliProbeObservation' });

/**
 * `POST /v1/worker-pools/installations/{installationId}/cli-inventory`, with the installation's
 * own live credential. `sequence` increases with every report of the installation;
 * `observedAt` is the worker's clock (refused when in the future); the server stamps receipt and
 * bounds expiry. A report cannot assert certification or eligibility.
 */
export const CliInventoryReport = z
  .object({
    reportId: Uuid,
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    observedAt: Timestamp,
    expiresInSeconds: z.number().int().min(60).max(3600),
    observations: z
      .array(CliProbeObservation)
      .min(1)
      .max(CLI_PROBE_IDS.length)
      .refine((l) => new Set(l.map((o) => o.probe)).size === l.length, 'one observation per probe'),
  })
  .strict()
  .meta({ id: 'CliInventoryReport' });

export const CliInventoryReceipt = z
  .object({
    reportId: Uuid,
    sequence: z.number().int().positive(),
    /** `duplicate`: the same report was already recorded; nothing changed. */
    outcome: z.enum(['recorded', 'duplicate']),
    receivedAt: Timestamp,
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'CliInventoryReceipt' });

/**
 * What a reader may conclude about one catalog entry now. Only `detected` is a current
 * detection: a fresh, attributable observation of an active, online installation of an active
 * pool. `stale`, `offline` and `revoked` keep the historical observation and remove current
 * availability.
 */
export const CliBackendState = z
  .enum([
    'neverProbed',
    'detected',
    'missing',
    'failed',
    'timedOut',
    'unsupportedProbe',
    'stale',
    'offline',
    'revoked',
  ])
  .meta({ id: 'CliBackendState' });

const LatestObservation = z
  .object({
    status: CliProbeStatus,
    version: CliVersion.nullable(),
    executableSha256: ExecutableSha256.nullable(),
    failure: CliProbeFailure.nullable(),
    reportId: Uuid,
    receivedAt: Timestamp,
    expiresAt: Timestamp,
  })
  .strict();
const Detection = z
  .object({
    version: CliVersion,
    executableSha256: ExecutableSha256,
    reportId: Uuid,
    receivedAt: Timestamp,
    expiresAt: Timestamp,
  })
  .strict();

export const CliBackendInventory = z
  .object({
    probe: CliProbeId,
    name: z.string(),
    state: CliBackendState,
    /** This probe's entry in the installation's latest report; null: never reported. */
    latest: LatestObservation.nullable(),
    /** The latest successful observation, kept across failed refreshes, expiry and revocation. */
    lastDetected: Detection.nullable(),
    /** The executable's digest differs from the detection before the latest one. */
    executableReplaced: z.boolean(),
    /** A runner/transport known to be compatible; null: none is known (no qualified adapter). */
    compatibleRunner: z.string().nullable(),
    /** A certification for this backend, version and installation exists (none today). */
    certified: z.boolean(),
    /** Certified and currently detected; detection alone is never eligible. */
    eligibleNow: z.boolean(),
  })
  .strict()
  .meta({ id: 'CliBackendInventory' });

/** `GET /v1/worker-pools/{poolId}/installations/{installationId}/cli-inventory` (owner/admin). */
export const InstallationCliInventory = z
  .object({
    poolId: Uuid,
    installationId: Uuid,
    poolStatus: z.enum(['active', 'revoked']),
    installationStatus: z.enum(['active', 'revoked']),
    /** Seen within the last 120 seconds (never when revoked). */
    online: z.boolean(),
    lastSeenAt: Timestamp.nullable(),
    /** The server time the states were derived at. */
    checkedAt: Timestamp,
    latestReport: z
      .object({
        reportId: Uuid,
        sequence: z.number().int().positive(),
        observedAt: Timestamp,
        receivedAt: Timestamp,
        expiresAt: Timestamp,
        fresh: z.boolean(),
      })
      .strict()
      .nullable(),
    /** Every catalog entry, in catalog order. */
    backends: z.array(CliBackendInventory).length(CLI_PROBE_IDS.length),
  })
  .strict()
  .meta({ id: 'InstallationCliInventory' });

export type CliInventoryReport = z.infer<typeof CliInventoryReport>;
export type InstallationCliInventory = z.infer<typeof InstallationCliInventory>;
export type CliBackendInventory = z.infer<typeof CliBackendInventory>;
