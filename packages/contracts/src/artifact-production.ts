import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { ArtifactSourceRevision } from './artifact-derivatives.js';
import { WordProduction } from './word-production.js';

/**
 * Cowork 23a (ADR-0238): the shared, format-neutral artifact-production job, and its spreadsheet
 * extension.
 *
 * A job is previewed and then confirmed against one authorized task, one acceptance criterion of
 * the version reviewed, pinned input revisions (22b's `ArtifactSourceRevision`, reached through the
 * criterion's evidence), the AI employee (and optional skill) it is produced for, an execution
 * location and limits. The preview is digested; confirming sends the digest back and anything that
 * changed since refuses with 412 `artifact_production_preview_stale`. Each attempt is leased,
 * re-reads and re-hashes its inputs, and completes only while it holds the live lease. Output
 * bytes (immutable provenance) and the validator's receipt are recorded separately; an independent
 * reader's receipt is recorded apart from both. A validated workbook is offered as task evidence
 * (`artifact_production`) for the reviewer to cite; producing it records no acceptance.
 *
 * Producers for other formats (23b–e) reuse the job, input, attempt, output, validation and
 * receipt shapes and add their own extension next to `spreadsheet`.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Build = z.string().regex(/^[a-z0-9][a-z0-9._@/-]{0,99}$/);
/** Strict plain decimals (no exponent, no thousands separators). */
const Decimal = z.string().regex(/^-?\d{1,15}(\.\d{1,6})?$/);

export const ARTIFACT_PRODUCTION_FORMATS = ['xlsx'] as const;
/** `private_worker` is part of the contract and refused (409 route_unqualified) until qualified. */
export const ARTIFACT_PRODUCTION_LOCATIONS = ['platform_network_denied', 'private_worker'] as const;
export const ARTIFACT_PRODUCTION_COLUMN_TYPES = ['text', 'number', 'integer', 'date'] as const;
export const ARTIFACT_PRODUCTION_CHART_KINDS = ['column', 'bar', 'pie'] as const;
/** What a CSV of the workbook's summary loses, stated with every CSV. */
export const ARTIFACT_PRODUCTION_CSV_LOSS = [
  'formulas_as_values',
  'formatting_dropped',
  'data_sheet_dropped',
  'chart_dropped',
  'formula_like_text_escaped',
] as const;
export const ARTIFACT_PRODUCTION_LIMITS_MAX = {
  maxInputBytes: 5_242_880,
  maxRows: 10_000,
  maxOutputBytes: 5_242_880,
  timeoutSeconds: 60,
} as const;
/** Validator check identifiers, in the order they run. */
export const ARTIFACT_PRODUCTION_CHECKS = [
  'archive_safe',
  'sheets',
  'header_row',
  'row_count',
  'cell_types',
  'data_values',
  'formulas_admitted',
  'group_totals',
  'grand_total',
  'requested_totals',
  'number_format',
  'chart_ranges',
  'csv_summary',
] as const;
/** Why an attempt produced nothing (`failure.reason`). */
export const ARTIFACT_PRODUCTION_FAILURES = [
  'macro_bearing',
  'unsupported_input',
  'invalid_encoding',
  'invalid_table',
  'missing_column',
  'invalid_value',
  'exceeds_limits',
  'input_changed',
  'timed_out',
  'producer_error',
] as const;

export const ArtifactProductionColumn = z
  .object({
    header: z.string().min(1).max(100),
    type: z.enum(ARTIFACT_PRODUCTION_COLUMN_TYPES),
  })
  .strict();

/**
 * The spreadsheet extension. Columns name source headers to keep, each with the type every cell
 * must parse as (cells that do not refuse the job; nothing is guessed). `groupBy` names a text
 * column and `measure` a number or integer column of `columns`. `decimals` rounds totals half away
 * from zero. Imported text is always written as text; only the producer's own formulas appear.
 */
export const SpreadsheetSpec = z
  .object({
    sheetName: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_]{0,30}$/)
      .refine((s) => s.toLowerCase() !== 'summary', 'The summary sheet is named Summary.'),
    columns: z.array(ArtifactProductionColumn).min(1).max(30),
    dedupe: z.boolean(),
    groupBy: z.string().min(1).max(100),
    measure: z.string().min(1).max(100),
    decimals: z.number().int().min(0).max(4),
    chart: z
      .object({ kind: z.enum(ARTIFACT_PRODUCTION_CHART_KINDS), title: z.string().min(1).max(100) })
      .strict()
      .nullable(),
    /** Also deliver the summary as CSV, with its stated loss. CSV alone never meets the gate. */
    csv: z.boolean(),
    /** What the person expects, compared with the source by the validator; null when not given. */
    expectedRows: z.number().int().min(0).max(10_000).nullable(),
    expectedTotal: Decimal.nullable(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const headers = s.columns.map((c) => c.header);
    if (new Set(headers).size !== headers.length)
      ctx.addIssue({ code: 'custom', path: ['columns'], message: 'Each column appears once.' });
    const type = (h: string) => s.columns.find((c) => c.header === h)?.type;
    if (type(s.groupBy) !== 'text')
      ctx.addIssue({ code: 'custom', path: ['groupBy'], message: 'Name a text column.' });
    if (!['number', 'integer'].includes(type(s.measure) ?? ''))
      ctx.addIssue({ code: 'custom', path: ['measure'], message: 'Name a number column.' });
  });

export const ArtifactProductionLimits = z
  .object({
    maxInputBytes: z.number().int().min(1).max(ARTIFACT_PRODUCTION_LIMITS_MAX.maxInputBytes),
    maxRows: z.number().int().min(1).max(ARTIFACT_PRODUCTION_LIMITS_MAX.maxRows),
    maxOutputBytes: z.number().int().min(1024).max(ARTIFACT_PRODUCTION_LIMITS_MAX.maxOutputBytes),
    timeoutSeconds: z.number().int().min(1).max(ARTIFACT_PRODUCTION_LIMITS_MAX.timeoutSeconds),
  })
  .strict();

/** Preview body (POST …/artifact-productions/preview). */
export const ArtifactProductionRequest = z
  .object({
    criterion: z
      .object({
        position: z.number().int().min(0).max(99),
        criterion: z.string().min(1).max(2000),
        taskVersion: z.number().int().positive(),
      })
      .strict(),
    /** Pinned input revisions, each the criterion's evidence. This lane produces from one. */
    inputs: z
      .array(z.object({ evidenceId: Uuid }).strict())
      .min(1)
      .max(4),
    agentId: Uuid,
    skillKey: z
      .string()
      .regex(/^[a-z][a-z0-9-]{1,62}$/)
      .nullable(),
    location: z.enum(ARTIFACT_PRODUCTION_LOCATIONS),
    limits: ArtifactProductionLimits.partial().strict().nullable(),
    spreadsheet: SpreadsheetSpec,
  })
  .strict();

/** Confirm body (POST …/artifact-productions, Idempotency-Key): the request and its preview digest. */
export const ArtifactProductionConfirm = ArtifactProductionRequest.extend({
  previewSha256: Sha256,
}).strict();

export const ArtifactProductionInput = z
  .object({
    evidenceId: Uuid,
    source: ArtifactSourceRevision,
    bytes: z.number().int().nonnegative(),
  })
  .strict();

const Employee = z.object({ id: Uuid, name: z.string() }).strict();
const Skill = z.object({ key: z.string(), versionId: Uuid.nullable() }).strict();

/** Everything the person reviews before "Produce", digested into `previewSha256`. */
export const ArtifactProductionPreview = z
  .object({
    taskId: Uuid,
    taskTitle: z.string(),
    taskVersion: z.number().int().positive(),
    criterion: z.object({ position: z.number().int(), text: z.string() }).strict(),
    format: z.enum(ARTIFACT_PRODUCTION_FORMATS),
    inputs: z.array(
      ArtifactProductionInput.extend({
        columns: z.array(z.string()),
        rows: z.number().int().nonnegative(),
      }).strict(),
    ),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.literal('platform_network_denied'),
    producer: z.object({ build: Build, writer: z.string() }).strict(),
    validator: z.object({ build: Build }).strict(),
    limits: ArtifactProductionLimits,
    spreadsheet: SpreadsheetSpec,
    workbook: z
      .object({
        sheets: z.array(z.record(z.string(), z.unknown())),
        chart: z
          .object({ kind: z.enum(ARTIFACT_PRODUCTION_CHART_KINDS), title: z.string() })
          .strict()
          .nullable(),
      })
      .strict(),
    csv: z
      .object({ loss: z.array(z.enum(ARTIFACT_PRODUCTION_CSV_LOSS)) })
      .strict()
      .nullable(),
    checks: z.array(
      z.object({ id: z.enum(ARTIFACT_PRODUCTION_CHECKS), label: z.string() }).strict(),
    ),
    previewSha256: Sha256,
  })
  .strict();

export const ArtifactProductionCheck = z
  .object({
    id: z.enum(ARTIFACT_PRODUCTION_CHECKS),
    outcome: z.enum(['passed', 'failed']),
    detail: z.string(),
  })
  .strict();

/** The validator's independently expected values (from the pinned source only). */
export const ArtifactProductionExpected = z
  .object({
    rows: z.number().int().nonnegative(),
    duplicatesRemoved: z.number().int().nonnegative(),
    groups: z.array(
      z.object({ group: z.string(), total: z.string(), rows: z.number().int() }).strict(),
    ),
    total: z.string(),
  })
  .strict();

export const ArtifactProductionReaderReceipt = z
  .object({
    id: Uuid,
    reader: z.string(),
    readerVersion: z.string(),
    outputSha256: Sha256,
    outcome: z.enum(['passed', 'failed']),
    mismatches: z.array(z.string()),
    recalculated: z.record(z.string(), z.string()),
    editReopen: z
      .object({
        cell: z.string(),
        value: z.string(),
        afterReopen: z.record(z.string(), z.string()),
        chartRanges: z.array(z.string()),
      })
      .strict(),
    recordedBy: Uuid,
    recordedAt: Timestamp,
  })
  .strict();

/**
 * Job states: `queued` (waiting for a worker), `producing` (an attempt holds a live lease),
 * `worker_lost` (the lease expired; lease the next attempt), `validated`, `validation_failed`
 * (bytes exist but a check failed: visible, never offered as evidence) and `production_failed`
 * (nothing was produced; `failure` says why).
 */
export const ARTIFACT_PRODUCTION_STATES = [
  'queued',
  'producing',
  'worker_lost',
  'validated',
  'validation_failed',
  'production_failed',
] as const;

export const ArtifactProduction = z
  .object({
    id: Uuid,
    taskId: Uuid,
    taskVersion: z.number().int().positive(),
    criterion: z.object({ position: z.number().int(), text: z.string() }).strict(),
    format: z.enum(ARTIFACT_PRODUCTION_FORMATS),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.enum(ARTIFACT_PRODUCTION_LOCATIONS),
    producer: z.object({ build: Build, writer: z.string() }).strict(),
    validator: z.object({ build: Build }).strict(),
    limits: ArtifactProductionLimits,
    spreadsheet: SpreadsheetSpec,
    previewSha256: Sha256,
    state: z.enum(ARTIFACT_PRODUCTION_STATES),
    attempt: z.number().int().nonnegative(),
    failure: z
      .object({ reason: z.enum(ARTIFACT_PRODUCTION_FAILURES), detail: z.string().nullable() })
      .strict()
      .nullable(),
    inputs: z.array(ArtifactProductionInput),
    attempts: z.array(
      z
        .object({
          attempt: z.number().int().positive(),
          leasedAt: Timestamp,
          leaseExpiresAt: Timestamp,
          inputsRehashed: z.boolean(),
          outcome: z.enum(['completed', 'failed', 'lost', 'superseded']).nullable(),
          finishedAt: Timestamp.nullable(),
        })
        .strict(),
    ),
    outputs: z.array(
      z
        .object({
          role: z.enum(['workbook', 'csv']),
          sha256: Sha256,
          bytes: z.number().int().positive(),
          mime: z.enum([
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'text/csv; charset=utf-8',
          ]),
          producerBuild: Build,
          conversionLoss: z.array(z.enum(ARTIFACT_PRODUCTION_CSV_LOSS)),
          attempt: z.number().int().positive(),
          createdAt: Timestamp,
        })
        .strict(),
    ),
    summary: z
      .object({
        rowsIn: z.number().int(),
        duplicatesRemoved: z.number().int(),
        rowsOut: z.number().int(),
        groups: z.number().int(),
        total: z.string(),
      })
      .strict()
      .nullable(),
    validation: z
      .object({
        validatorBuild: Build,
        outcome: z.enum(['passed', 'failed']),
        checks: z.array(ArtifactProductionCheck),
        expected: ArtifactProductionExpected.nullable(),
        outputSha256: Sha256,
        createdAt: Timestamp,
      })
      .strict()
      .nullable(),
    readerReceipts: z.array(ArtifactProductionReaderReceipt),
    /** A passed reader receipt exists for the delivered workbook's digest. */
    independentlyAccepted: z.boolean(),
    /** The task evidence offering the validated workbook for citation; null until validated. */
    evidenceId: Uuid.nullable(),
    createdAt: Timestamp,
    completedAt: Timestamp.nullable(),
  })
  .strict();

/** Jobs of every lane; `format` tells them apart (23c adds `docx`). */
export const ArtifactProductionList = z
  .object({ items: z.array(z.union([ArtifactProduction, WordProduction])) })
  .strict();

/** Body of POST …/reader-receipts: what an independent reader showed. */
export const ArtifactProductionReaderReceiptCreate = z
  .object({
    outputSha256: Sha256,
    reader: z
      .object({ name: z.string().min(1).max(100), version: z.string().min(1).max(100) })
      .strict(),
    /** Summary cell (e.g. `Summary!B2`) → value the reader shows after recalculating. */
    recalculated: z.record(z.string().max(64), z.string().max(64)),
    editReopen: z
      .object({
        /** The source cell edited, e.g. `Orders!E2` (a measure cell of a data row). */
        cell: z.string().min(1).max(64),
        value: z.string().min(1).max(64),
        afterReopen: z.record(z.string().max(64), z.string().max(64)),
        chartRanges: z.array(z.string().max(200)).max(10),
      })
      .strict(),
  })
  .strict();
