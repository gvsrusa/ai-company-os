import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Cowork 18 (docs/design/cowork/BATCH6.md §18, ADR-0246): a comparison group runs exactly two
 * isolated attempts against one pinned brief, compares their evidence and cost side by side, and
 * gives one selected result eligibility for the normal publication process.
 *
 * - Each attempt is a comparison child task (a copy of the parent brief on the same repository)
 *   with one run by its employee, its own staging namespace and its own reservation (the run's
 *   cost ceiling). The group cap is the sum of both reservations; both are reserved atomically
 *   before dispatch, or nothing is created.
 * - A selection binds the group `revision` (If-Match), the chosen attempt, its terminal event and
 *   the exact output digest (the attempt's file manifest digest). At most one selection exists.
 * - Publication is separate: a run of the parent task started from the selected attempt's files
 *   (`startFrom` with the selection's run, terminal sequence and digest). Each such run gets its
 *   own publication receipt. A stopped group admits no further effects.
 */

export const COMPARISON_ATTEMPT_COUNT = 2;
/** Largest reservation one attempt may carry, in micro-dollars ($1,000,000). */
export const COMPARISON_CAP_MAX_MICROS = 1_000_000_000_000;
export const COMPARISON_GROUP_STATUSES = ['running', 'selected', 'stopped'] as const;
export const COMPARISON_RUN_STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export const COMPARISON_DIFFERENCES = ['same', 'different', 'only_a', 'only_b'] as const;
export const COMPARISON_HEADROOM_BOUNDS = ['project', 'company'] as const;
export type ComparisonGroupStatus = (typeof COMPARISON_GROUP_STATUSES)[number];
export type ComparisonDifferenceStatus = (typeof COMPARISON_DIFFERENCES)[number];

export const ComparisonDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const ComparisonClientRequestId = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{8,128}$/, '8-128 letters, digits and . _ : -');
const Micros = z.number().int().min(0);
const Label = z.enum(['A', 'B']);
const Refusal = z.object({ code: z.string(), message: z.string() }).strict();

export const ComparisonAttemptInput = z
  .object({
    agentId: Uuid,
    capMicros: z.number().int().positive().max(COMPARISON_CAP_MAX_MICROS),
  })
  .strict()
  .meta({ id: 'ComparisonAttemptInput' });

/** `POST /v1/tasks/{taskId}/comparison-groups/preview`: what would be pinned and reserved. */
export const ComparisonGroupPreviewRequest = z
  .object({ attempts: z.tuple([ComparisonAttemptInput, ComparisonAttemptInput]) })
  .strict()
  .meta({ id: 'ComparisonGroupPreviewRequest' });
export type ComparisonGroupPreviewRequest = z.infer<typeof ComparisonGroupPreviewRequest>;

/** `POST /v1/tasks/{taskId}/comparison-groups`: start both attempts. */
export const ComparisonGroupCreate = z
  .object({
    clientRequestId: ComparisonClientRequestId,
    /** The parent task's version the preview showed; 412 if the brief changed since. */
    briefRevision: z.number().int().positive(),
    briefDigest: ComparisonDigest,
    attempts: z.tuple([ComparisonAttemptInput, ComparisonAttemptInput]),
  })
  .strict()
  .meta({ id: 'ComparisonGroupCreate' });
export type ComparisonGroupCreate = z.infer<typeof ComparisonGroupCreate>;

export const ComparisonBrief = z
  .object({
    taskId: Uuid,
    revision: z.number().int().positive(),
    digest: ComparisonDigest,
    title: z.string(),
    description: z.string(),
    criteria: z.array(z.string()),
    repositoryId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'ComparisonBrief' });

export const ComparisonHeadroom = z
  .object({
    /** The binding bound (null: neither a project nor a company limit applies). */
    bound: z.enum(COMPARISON_HEADROOM_BOUNDS).nullable(),
    remainingMicros: z.number().int().nullable(),
    requiredMicros: Micros,
    sufficient: z.boolean(),
  })
  .strict()
  .meta({ id: 'ComparisonHeadroom' });

export const ComparisonPreviewAttempt = z
  .object({
    ordinal: z.union([z.literal(1), z.literal(2)]),
    label: Label,
    agentId: Uuid,
    agentName: z.string().nullable(),
    modelRoutes: z.array(z.string()),
    capMicros: Micros,
  })
  .strict();

export const ComparisonGroupPreview = z
  .object({
    brief: ComparisonBrief,
    inputDigest: ComparisonDigest,
    attempts: z.array(ComparisonPreviewAttempt).length(COMPARISON_ATTEMPT_COUNT),
    groupCapMicros: Micros,
    headroom: ComparisonHeadroom,
    /** Why the group cannot start now (null: it can). */
    refusal: Refusal.nullable(),
  })
  .strict()
  .meta({ id: 'ComparisonGroupPreview' });
export type ComparisonGroupPreview = z.infer<typeof ComparisonGroupPreview>;

export const ComparisonSpend = z
  .object({
    reservedMicros: Micros,
    settledMicros: Micros,
    heldMicros: Micros,
    ambiguousMicros: Micros,
    calls: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'ComparisonSpend' });

export const ComparisonOutput = z
  .object({
    /** Whether the attempt's final files can be selected and published. */
    eligible: z.boolean(),
    refusal: Refusal.nullable(),
    terminal: z
      .object({ seq: z.number().int(), type: z.string(), recordedAt: Timestamp })
      .nullable(),
    manifestDigest: ComparisonDigest.nullable(),
    baseSha: z.string().nullable(),
    fileCount: z.number().int().min(0),
    totalBytes: z.number().int().min(0),
    lastTest: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict()
  .meta({ id: 'ComparisonOutput' });

export const ComparisonAttempt = z
  .object({
    id: Uuid,
    ordinal: z.union([z.literal(1), z.literal(2)]),
    label: Label,
    employee: z.object({ id: Uuid, name: z.string().nullable() }).strict(),
    modelRoutes: z.array(z.string()),
    childTaskId: Uuid,
    run: z
      .object({
        id: Uuid,
        state: z.enum(COMPARISON_RUN_STATES),
        outcome: z.string().nullable(),
        failureReason: z.string().nullable(),
        createdAt: Timestamp,
        endedAt: Timestamp.nullable(),
      })
      .strict(),
    stagingNamespace: z.string(),
    inputDigest: ComparisonDigest,
    spend: ComparisonSpend,
    output: ComparisonOutput,
    /** Whether the caller opened this attempt's evidence at its current output digest. */
    openedByViewer: z.boolean(),
  })
  .strict()
  .meta({ id: 'ComparisonAttempt' });
export type ComparisonAttempt = z.infer<typeof ComparisonAttempt>;

const SideFile = z
  .object({ sha256: z.string(), bytes: z.number().int().min(0), deleted: z.boolean() })
  .strict();
export const ComparisonDifference = z
  .object({
    path: z.string(),
    a: SideFile.nullable(),
    b: SideFile.nullable(),
    status: z.enum(COMPARISON_DIFFERENCES),
  })
  .strict()
  .meta({ id: 'ComparisonDifference' });
export type ComparisonDifference = z.infer<typeof ComparisonDifference>;

export const ComparisonSelection = z
  .object({
    id: Uuid,
    attemptId: Uuid,
    label: Label,
    runId: Uuid,
    groupRevision: z.number().int().positive(),
    terminalSeq: z.number().int().min(0),
    outputDigest: ComparisonDigest,
    rationale: z.string().nullable(),
    selectedBy: Uuid,
    selectedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ComparisonSelection' });
export type ComparisonSelection = z.infer<typeof ComparisonSelection>;

export const ComparisonPublication = z
  .object({
    id: Uuid,
    selectionId: Uuid,
    taskId: Uuid,
    runId: Uuid,
    runState: z.enum(COMPARISON_RUN_STATES),
    outputDigest: ComparisonDigest,
    createdBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ComparisonPublication' });

export const ComparisonGroup = z
  .object({
    id: Uuid,
    companyId: Uuid,
    projectId: Uuid,
    taskId: Uuid,
    brief: z
      .object({
        revision: z.number().int().positive(),
        digest: ComparisonDigest,
        title: z.string(),
        criteria: z.array(z.string()),
        /** The parent task's current version (≠ revision: the brief changed after pinning). */
        currentRevision: z.number().int().positive(),
        repositoryId: Uuid.nullable(),
      })
      .strict(),
    inputDigest: ComparisonDigest,
    capMicros: Micros,
    status: z.enum(COMPARISON_GROUP_STATUSES),
    revision: z.number().int().positive(),
    createdBy: Uuid,
    createdAt: Timestamp,
    stoppedBy: Uuid.nullable(),
    stoppedAt: Timestamp.nullable(),
    stopReason: z.string().nullable(),
    attempts: z.array(ComparisonAttempt).length(COMPARISON_ATTEMPT_COUNT),
    differences: z.array(ComparisonDifference),
    selection: ComparisonSelection.nullable(),
    publications: z.array(ComparisonPublication),
    viewer: z
      .object({
        /** Owner, admin or the parent task's reviewer, while the group is running. */
        canSelect: z.boolean(),
        canStop: z.boolean(),
        /** May start the publication run of the selected result (run.start). */
        canPublish: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'ComparisonGroup' });
export type ComparisonGroup = z.infer<typeof ComparisonGroup>;

export const ComparisonGroupSummary = z
  .object({
    id: Uuid,
    status: z.enum(COMPARISON_GROUP_STATUSES),
    revision: z.number().int().positive(),
    capMicros: Micros,
    createdAt: Timestamp,
    selectedLabel: Label.nullable(),
    attempts: z.array(
      z
        .object({
          label: Label,
          employeeName: z.string().nullable(),
          runState: z.enum(COMPARISON_RUN_STATES),
        })
        .strict(),
    ),
  })
  .strict();
export const ComparisonGroupList = z
  .object({
    taskId: Uuid,
    groups: z.array(ComparisonGroupSummary),
    viewer: z.object({ canCreate: z.boolean() }).strict(),
  })
  .strict()
  .meta({ id: 'ComparisonGroupList' });
export type ComparisonGroupList = z.infer<typeof ComparisonGroupList>;

export const ComparisonEvidenceFile = z
  .object({
    path: z.string(),
    sha256: z.string(),
    bytes: z.number().int().min(0),
    deleted: z.boolean(),
    writes: z.number().int().min(0),
    lastSeq: z.number().int().nullable(),
  })
  .strict();
/** `GET …/attempts/{attemptId}/evidence`: the attempt's final files; records the caller's open. */
export const ComparisonAttemptEvidence = z
  .object({
    groupId: Uuid,
    attempt: ComparisonAttempt,
    files: z.array(ComparisonEvidenceFile),
  })
  .strict()
  .meta({ id: 'ComparisonAttemptEvidence' });
export type ComparisonAttemptEvidence = z.infer<typeof ComparisonAttemptEvidence>;

/** `POST /v1/comparison-groups/{id}/selection` (If-Match: group revision). */
export const ComparisonSelect = z
  .object({
    clientRequestId: ComparisonClientRequestId,
    attemptId: Uuid,
    terminalSeq: z.number().int().min(0),
    outputDigest: ComparisonDigest,
    rationale: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()
  .meta({ id: 'ComparisonSelect' });
export type ComparisonSelect = z.infer<typeof ComparisonSelect>;

/** `POST /v1/comparison-groups/{id}/stop` (If-Match: group revision). */
export const ComparisonStop = z
  .object({ reason: z.string().trim().min(1).max(1000).optional() })
  .strict()
  .meta({ id: 'ComparisonStop' });
export type ComparisonStop = z.infer<typeof ComparisonStop>;

/** Which differences to show first: changed paths, then one-sided, then identical. */
export function differenceOrder(d: ComparisonDifference): number {
  return { different: 0, only_a: 1, only_b: 1, same: 2 }[d.status];
}

/** The start-from pin that publishes the selected result through the parent task's start path. */
export function publicationPin(s: ComparisonSelection) {
  return { runId: s.runId, terminalSeq: s.terminalSeq, manifestDigest: s.outputDigest };
}
