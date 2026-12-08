import { describe, expect, it } from 'vitest';
import {
  ComparisonGroupCreate,
  ComparisonGroupPreviewRequest,
  ComparisonSelect,
  ComparisonStop,
  differenceOrder,
  publicationPin,
  type ComparisonDifference,
  type ComparisonSelection,
} from './comparison-groups.js';

const agent = '00000000-0000-4000-8000-000000000001';
const digest = `sha256:${'a'.repeat(64)}`;
const attempts = [
  { agentId: agent, capMicros: 300_000 },
  { agentId: agent, capMicros: 400_000 },
];

describe('comparison group contracts (ADR-0246)', () => {
  it('takes exactly two attempts with a positive cap', () => {
    expect(ComparisonGroupPreviewRequest.safeParse({ attempts }).success).toBe(true);
    expect(ComparisonGroupPreviewRequest.safeParse({ attempts: [attempts[0]] }).success).toBe(
      false,
    );
    expect(
      ComparisonGroupPreviewRequest.safeParse({ attempts: [...attempts, attempts[0]] }).success,
    ).toBe(false);
    expect(
      ComparisonGroupPreviewRequest.safeParse({
        attempts: [{ agentId: agent, capMicros: 0 }, attempts[1]],
      }).success,
    ).toBe(false);
  });

  it('is strict and pins the brief on create', () => {
    const body = {
      clientRequestId: 'cmp-12345678',
      briefRevision: 2,
      briefDigest: digest,
      attempts,
    };
    expect(ComparisonGroupCreate.safeParse(body).success).toBe(true);
    expect(ComparisonGroupCreate.safeParse({ ...body, tenantId: agent }).success).toBe(false);
    expect(ComparisonGroupCreate.safeParse({ ...body, clientRequestId: 'short' }).success).toBe(
      false,
    );
    expect(ComparisonGroupCreate.safeParse({ ...body, briefDigest: 'sha256:x' }).success).toBe(
      false,
    );
  });

  it('selects one output by digest and terminal event', () => {
    const body = {
      clientRequestId: 'sel-12345678',
      attemptId: agent,
      terminalSeq: 7,
      outputDigest: digest,
    };
    expect(ComparisonSelect.safeParse(body).success).toBe(true);
    expect(ComparisonSelect.safeParse({ ...body, rationale: '  ' }).success).toBe(false);
    expect(ComparisonSelect.safeParse({ ...body, runId: agent }).success).toBe(false);
    expect(ComparisonStop.safeParse({}).success).toBe(true);
    expect(ComparisonStop.safeParse({ status: 'stopped' }).success).toBe(false);
  });

  it('orders changed paths first and pins the publication to the selection', () => {
    const d = (path: string, status: ComparisonDifference['status']) =>
      ({ path, a: null, b: null, status }) as ComparisonDifference;
    const sorted = [d('x', 'same'), d('y', 'only_b'), d('z', 'different')].sort(
      (l, r) => differenceOrder(l) - differenceOrder(r),
    );
    expect(sorted.map((x) => x.path)).toEqual(['z', 'y', 'x']);
    const s = { runId: agent, terminalSeq: 9, outputDigest: digest } as ComparisonSelection;
    expect(publicationPin(s)).toEqual({ runId: agent, terminalSeq: 9, manifestDigest: digest });
  });
});
