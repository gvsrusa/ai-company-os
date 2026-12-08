import { describe, expect, it } from 'vitest';
import {
  TeamAssignmentAggregateReview,
  TeamAssignmentPropose,
  TeamAssignmentResultStage,
  TeamAssignmentRunPropose,
} from './index.js';

const id = () => crypto.randomUUID();
const terms = (over: Record<string, unknown> = {}) => ({
  childKey: 'api',
  clientRequestId: 'req-00000001',
  scope: { summary: 'Build the API', paths: ['src/api'] },
  capMicros: 300_000,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});

describe('team assignment contracts', () => {
  it('a person names the plan and leader; never the leader as its own child', () => {
    const ok = (o: Record<string, unknown>) =>
      TeamAssignmentPropose.safeParse({ draftId: id(), leaderKey: 'schema', ...terms(o) }).success;
    expect(ok({})).toBe(true);
    expect(ok({ childKey: 'schema' })).toBe(false);
    expect(ok({ capMicros: 0 })).toBe(false);
    expect(ok({ scope: { summary: 'x', paths: ['../etc'] } })).toBe(false);
    expect(ok({ scope: { summary: 'x', paths: ['/abs'] } })).toBe(false);
    expect(ok({ sponsorId: id() })).toBe(false);
  });

  it('a run supplies no leader, plan or sponsor', () => {
    expect(TeamAssignmentRunPropose.safeParse(terms()).success).toBe(true);
    for (const k of ['leaderKey', 'draftId', 'sponsorId'])
      expect(TeamAssignmentRunPropose.safeParse(terms({ [k]: 'schema' })).success).toBe(false);
  });

  it('stages against an exact base digest, or none for a new file', () => {
    const stage = (baseDigest: unknown) =>
      TeamAssignmentResultStage.safeParse({ path: 'src/api/x.ts', baseDigest, artifactId: id() })
        .success;
    expect(stage(`sha256:${'a'.repeat(64)}`)).toBe(true);
    expect(stage(null)).toBe(true);
    expect(stage('sha256:short')).toBe(false);
  });

  it('accepts an aggregate only when every criterion is met', () => {
    const review = (decision: string, met: boolean) =>
      TeamAssignmentAggregateReview.safeParse({
        draftId: id(),
        leaderKey: 'schema',
        decision,
        note: 'Checked.',
        resultIds: [id()],
        criteria: [{ criterion: 'Tests pass', met }],
      }).success;
    expect(review('accepted', true)).toBe(true);
    expect(review('accepted', false)).toBe(false);
    expect(review('returned', false)).toBe(true);
  });
});
