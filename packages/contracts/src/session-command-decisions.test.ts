import { describe, expect, it } from 'vitest';
import {
  CommandStopRequest,
  QuestionAnswer,
  SessionCommandReceipt,
  SessionDecisionAsk,
  SessionInvocationAsk,
} from './session-command-decisions.js';

const id = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const d = `sha256:${'0'.repeat(64)}`;
const q = {
  clientRequestId: id,
  kind: 'question',
  expiresInSeconds: 60,
  prompt: 'Which?',
  mode: 'single',
  options: [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B' },
  ],
};

describe('Cowork 14e contracts', () => {
  it('accepts bounded questions and refuses malformed ones', () => {
    expect(SessionDecisionAsk.safeParse(q).success).toBe(true);
    for (const bad of [
      { ...q, options: [{ id: 'a', label: 'A' }] },
      { ...q, expiresInSeconds: 10 },
      { ...q, mode: 'text' },
      { ...q, options: [q.options[0], q.options[0]] },
      { ...q, mode: 'multiple', maxSelections: 3 },
      { ...q, extra: true },
    ])
      expect(SessionDecisionAsk.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('requires every binding of an invocation request', () => {
    const inv = {
      clientRequestId: id,
      kind: 'invocation',
      expiresInSeconds: 60,
      toolSeq: 1,
      tool: 'task_details',
      argumentsRedacted: { id: '[redacted]' },
      argumentsDigest: d,
      toolRevision: d,
      destination: 'tasks',
      scope: 'one task',
      consequences: { allow: 'reads', deny: 'skips' },
    };
    expect(SessionInvocationAsk.safeParse(inv).success).toBe(true);
    const missing: Partial<typeof inv> = { ...inv };
    delete missing.argumentsDigest;
    expect(SessionInvocationAsk.safeParse(missing).success).toBe(false);
  });

  it('keeps answers, stops and receipts strict', () => {
    expect(
      QuestionAnswer.safeParse({ clientDecisionId: id, requestDigest: d, optionIds: ['a'] })
        .success,
    ).toBe(true);
    expect(
      QuestionAnswer.safeParse({
        clientDecisionId: id,
        requestDigest: d,
        optionIds: ['a'],
        text: 'x',
      }).success,
    ).toBe(false);
    expect(CommandStopRequest.safeParse({ clientDecisionId: id, generation: 0 }).success).toBe(
      false,
    );
    expect(
      SessionCommandReceipt.safeParse({ generation: 1, kind: 'terminated', exitCode: 1 }).success,
    ).toBe(false);
    expect(
      SessionCommandReceipt.safeParse({ generation: 1, kind: 'exited', exitCode: 1 }).success,
    ).toBe(true);
  });
});
