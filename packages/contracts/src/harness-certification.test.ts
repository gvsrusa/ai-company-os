import { describe, expect, it } from 'vitest';
import {
  HARNESS_CHECKS,
  HarnessAttempt,
  HarnessAttemptRequest,
  HarnessCheck,
  HarnessCleanupReceipt,
  HarnessTupleRevocationRequest,
  HarnessUsage,
} from './index.js';

const sha = `sha256:${'a'.repeat(64)}`;
const check = (o: Record<string, unknown> = {}) => ({
  check: 'isolatingRuntime',
  met: false,
  observedBy: 'notObserved',
  detail: 'No isolating runtime is qualified.',
  ...o,
});
const none = {
  disposition: 'none',
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
};
const attempt = (o: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  probe: 'codex',
  binaryVersion: '0.172.0',
  executableSha256: sha,
  detectionReportId: crypto.randomUUID(),
  adapter: 'codex_exec',
  adapterVersion: '1.0.0',
  protocolVersion: 'codex-exec-jsonl/1',
  transport: 'stdio',
  mode: 'readOnly',
  runtime: null,
  mcpConfigDigest: null,
  outcome: 'refused',
  code: 'runtime_unqualified',
  reason: '5 of 9 prerequisites unmet.',
  checks: [check()],
  usage: none,
  exit: null,
  cleanup: null,
  runId: null,
  requestedBy: crypto.randomUUID(),
  requestedAt: '2026-12-08T10:00:00.000Z',
  ...o,
});

describe('harness certification contracts (ADR-0229)', () => {
  it('requests one attempt for the reviewed Codex binary, strictly', () => {
    const ok = {
      probe: 'codex',
      mode: 'readOnly',
      binaryVersion: '0.172.0',
      executableSha256: sha,
    };
    expect(HarnessAttemptRequest.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, probe: 'claude_code' },
      { ...ok, mode: 'fullAuto' },
      { ...ok, executableSha256: 'sha256:abc' },
      { ...ok, certified: true },
    ])
      expect(HarnessAttemptRequest.safeParse(bad).success).toBe(false);
  });

  it('never counts an unobserved check as met', () => {
    expect(HarnessCheck.safeParse(check()).success).toBe(true);
    expect(HarnessCheck.safeParse(check({ met: true })).success).toBe(false);
    expect(HarnessCheck.safeParse(check({ met: true, observedBy: 'platform' })).success).toBe(true);
    expect(HarnessCheck.safeParse(check({ check: 'trustMe' })).success).toBe(false);
    expect(HARNESS_CHECKS).toHaveLength(9);
  });

  it('keeps unknown usage explicit', () => {
    expect(HarnessUsage.safeParse(none).success).toBe(true);
    expect(HarnessUsage.safeParse({ ...none, disposition: 'unknown' }).success).toBe(true);
    expect(HarnessUsage.safeParse({ ...none, disposition: 'known' }).success).toBe(false);
    expect(
      HarnessUsage.safeParse({
        disposition: 'known',
        inputTokens: 1,
        cachedInputTokens: null,
        outputTokens: 2,
      }).success,
    ).toBe(true);
    expect(HarnessUsage.safeParse({ ...none, inputTokens: 3 }).success).toBe(false);
  });

  it('a refusal executed nothing, and only a fully met attempt passes', () => {
    expect(HarnessAttempt.safeParse(attempt()).success).toBe(true);
    const cleanup = { homeRemoved: true, workspaceUnchanged: true, strayProcessesRemained: false };
    expect(HarnessCleanupReceipt.safeParse(cleanup).success).toBe(true);
    expect(HarnessAttempt.safeParse(attempt({ cleanup })).success).toBe(false);
    expect(HarnessAttempt.safeParse(attempt({ runId: crypto.randomUUID() })).success).toBe(false);
    expect(HarnessAttempt.safeParse(attempt({ outcome: 'passed' })).success).toBe(false);
  });

  it('bounds a revocation reason', () => {
    expect(HarnessTupleRevocationRequest.safeParse({ reason: 'Binary replaced' }).success).toBe(
      true,
    );
    expect(HarnessTupleRevocationRequest.safeParse({ reason: '  ' }).success).toBe(false);
    expect(HarnessTupleRevocationRequest.safeParse({ reason: 'a\u0007b' }).success).toBe(false);
    expect(HarnessTupleRevocationRequest.safeParse({ reason: 'x', more: 1 }).success).toBe(false);
  });
});
