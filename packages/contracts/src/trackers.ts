import { z } from 'zod';
import {
  TRACKER_CONFLICT_POLICIES,
  TRACKER_CONFLICT_REASONS,
  TRACKER_CONFLICT_SIDES,
  TRACKER_PROVIDERS,
  TRACKER_SYNC_STATUSES,
} from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';

/**
 * External tracker sync (PRD WORK-003, INT-006; ADR-0042). Issue titles and bodies are untrusted
 * text: shown as data, and given to agents only as untrusted data.
 */
export const TrackerProvider = z.enum(TRACKER_PROVIDERS);
export const TrackerConflictPolicy = z.enum(TRACKER_CONFLICT_POLICIES);
export const TrackerSyncStatus = z.enum(TRACKER_SYNC_STATUSES);
export const TrackerConflictReason = z.enum(TRACKER_CONFLICT_REASONS);
export const TrackerConflictSide = z.enum(TRACKER_CONFLICT_SIDES);

export const TrackerLinkCreate = z
  .object({
    /** A GitHub repository of the task's company with an active GitHub connection. */
    repositoryId: Uuid,
    /** true: open a new issue from the task. false: link the existing `issueNumber`. */
    createIssue: z.boolean(),
    issueNumber: z.number().int().positive().max(2_147_483_647).optional(),
    conflictPolicy: TrackerConflictPolicy.default('manual'),
  })
  .strict()
  .refine((v) => v.createIssue === (v.issueNumber === undefined), {
    message: 'give issueNumber exactly when createIssue is false',
    path: ['issueNumber'],
  })
  .meta({ id: 'TrackerLinkCreate' });
export const TrackerLinkUpdate = z
  .object({ conflictPolicy: TrackerConflictPolicy })
  .strict()
  .meta({ id: 'TrackerLinkUpdate' });

export const TrackerLink = z
  .object({
    id: Uuid,
    companyId: Uuid,
    taskId: Uuid,
    provider: TrackerProvider,
    repositoryId: Uuid,
    issueNumber: z.number().int().positive(),
    issueUrl: z.string(),
    conflictPolicy: TrackerConflictPolicy,
    /** Set by an `issues` webhook delivery: the issue changed since the last sync. */
    needsSync: z.boolean(),
    lastSyncedAt: Timestamp.nullable(),
    lastSyncStatus: TrackerSyncStatus.nullable(),
    lastSyncError: z.string().nullable(),
    externalUpdatedAt: Timestamp.nullable(),
    localVersionSynced: z.number().int().positive().nullable(),
    /** The task's title or description holds issue text (untrusted data for agents). */
    trackerText: z.boolean(),
    openConflictId: Uuid.nullable(),
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TrackerLink' });

export const TrackerSnapshot = z
  .object({
    title: z.string(),
    body: z.string(),
    state: z.string(),
    version: z.number().int().optional(),
    updatedAt: z.string().optional(),
  })
  .strict();
export const TrackerConflict = z
  .object({
    id: Uuid,
    linkId: Uuid,
    taskId: Uuid,
    reason: TrackerConflictReason,
    /** The task when the conflict was detected. */
    local: TrackerSnapshot,
    /** The issue when the conflict was detected (untrusted text). */
    external: TrackerSnapshot,
    status: z.enum(['open', 'resolved']),
    resolution: TrackerConflictSide.nullable(),
    resolvedBy: Uuid.nullable(),
    resolvedAt: Timestamp.nullable(),
    detectedBy: Uuid,
    detectedAt: Timestamp,
    version: Version,
  })
  .strict()
  .meta({ id: 'TrackerConflict' });
export const TrackerConflictList = z
  .object({ items: z.array(TrackerConflict) })
  .strict()
  .meta({ id: 'TrackerConflictList' });
export const TrackerConflictResolve = z
  .object({ side: TrackerConflictSide })
  .strict()
  .meta({ id: 'TrackerConflictResolve' });

export const TrackerSyncResult = z
  .object({
    outcome: TrackerSyncStatus,
    link: TrackerLink,
    /** The open conflict, when the outcome is `conflict`. */
    conflict: TrackerConflict.nullable(),
    /** Task fields written from the issue (pulled), or issue fields written from the task (pushed). */
    changed: z.array(z.string()),
    /** Why the sync failed (recorded on the link), when the outcome is `failed`. */
    error: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'TrackerSyncResult' });
