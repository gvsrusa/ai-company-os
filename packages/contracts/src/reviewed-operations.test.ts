import { describe, expect, it } from 'vitest';
import { ReviewedPath, ReviewedPathReceipt, SurvivorGuard, reviewedOutcomeOf } from './index.js';

const digest = `sha256:${'a'.repeat(64)}`;

describe('reviewed operation contracts', () => {
  it('maps every batch receipt status to one outcome', () => {
    expect(reviewedOutcomeOf('applied')).toBe('confirmed');
    for (const s of ['untouched', 'changed_source', 'changed_destination', 'refused'])
      expect(reviewedOutcomeOf(s)).toBe('refused');
    expect(reviewedOutcomeOf('needs_inspection')).toBe('reconciliation');
    expect(reviewedOutcomeOf('pending')).toBeNull();
  });

  it('accepts file digests, Git blobs and absence, nothing else', () => {
    const p = { reference: 'op1', path: 'a/b.txt', before: digest, after: 'absent' };
    expect(ReviewedPath.safeParse(p).success).toBe(true);
    expect(ReviewedPath.safeParse({ ...p, after: `100644 sha1:${'b'.repeat(40)}` }).success).toBe(
      true,
    );
    expect(ReviewedPath.safeParse({ ...p, after: 'deleted' }).success).toBe(false);
    expect(ReviewedPath.safeParse({ ...p, path: '../x' }).success).toBe(false);
    expect(ReviewedPath.safeParse({ ...p, extra: 1 }).success).toBe(false);
  });

  it('requires a complete survivor guard and a receipt outcome', () => {
    const g = {
      handle: crypto.randomUUID(),
      generation: 1,
      path: 'keep.txt',
      digest,
      sizeBytes: 4,
    };
    expect(SurvivorGuard.safeParse(g).success).toBe(true);
    expect(SurvivorGuard.safeParse({ ...g, generation: 0 }).success).toBe(false);
    const r = {
      reference: 'op1',
      outcome: 'refused',
      status: 'refused',
      observed: null,
      reason: 'x',
    };
    expect(ReviewedPathReceipt.safeParse(r).success).toBe(true);
    expect(ReviewedPathReceipt.safeParse({ ...r, outcome: 'done' }).success).toBe(false);
  });
});
