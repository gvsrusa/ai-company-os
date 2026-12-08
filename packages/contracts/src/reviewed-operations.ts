import { z } from 'zod';
import { FileBatchPath } from './file-batches.js';

/**
 * Frozen shared format for Cowork 10b (duplicate cleanup) and 10c (Git index changes): the
 * private-worker reviewed operation and its per-path receipt (ADR-0226 addendum, ADR-0235).
 * Mirrors `crates/worker-execution/src/reviewed_ops.rs`; the canonical digest text lives there.
 */

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** A before/after state: `absent`, a file digest, or a mode-qualified Git blob. */
export const ReviewedState = z.union([
  z.literal('absent'),
  Digest,
  z.string().regex(/^(100644|100755|120000) sha1:[0-9a-f]{40}$/),
]);

export const ReviewedPath = z
  .object({
    reference: z.string().min(1).max(64),
    path: FileBatchPath,
    before: ReviewedState,
    after: ReviewedState,
  })
  .strict()
  .meta({ id: 'ReviewedPath' });
export type ReviewedPath = z.infer<typeof ReviewedPath>;

/** The copy every removal of one duplicate group must leave intact (10b). */
export const SurvivorGuard = z
  .object({
    handle: z.uuid(),
    generation: z.number().int().min(1),
    path: FileBatchPath,
    digest: Digest,
    sizeBytes: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'SurvivorGuard' });
export type SurvivorGuard = z.infer<typeof SurvivorGuard>;

export const ReviewedOutcome = z.enum(['confirmed', 'refused', 'reconciliation']);
export type ReviewedOutcome = z.infer<typeof ReviewedOutcome>;

export const ReviewedPathReceipt = z
  .object({
    reference: z.string().min(1).max(64),
    outcome: ReviewedOutcome,
    status: z.string().min(1).max(40),
    observed: ReviewedState.nullable(),
    reason: z.string().min(1).max(300).nullable(),
  })
  .strict()
  .meta({ id: 'ReviewedPathReceipt' });
export type ReviewedPathReceipt = z.infer<typeof ReviewedPathReceipt>;

/** The outcome of an ADR-0226 file-batch receipt status (`pending` has none yet). */
export function reviewedOutcomeOf(status: string): ReviewedOutcome | null {
  if (status === 'applied') return 'confirmed';
  if (['untouched', 'changed_source', 'changed_destination', 'refused'].includes(status))
    return 'refused';
  if (status === 'needs_inspection') return 'reconciliation';
  return null;
}
