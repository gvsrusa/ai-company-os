import { describe, expect, it } from 'vitest';
import { TurnDecisions, decisionsLive } from '@aicos/contracts';
import {
  STOP_SAY,
  answerSay,
  cards,
  commandSay,
  refreshAfter,
  refusalSay,
  selectionValid,
  textValid,
} from './model';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const D = `sha256:${'0'.repeat(64)}`;
const T = '2026-12-08T10:00:00.000Z';

const question = (over: object = {}) => ({
  id: U(1),
  kind: 'question' as const,
  runId: U(9),
  anchorSequence: 4,
  requestDigest: D,
  createdAt: T,
  expiresAt: '2026-12-08T11:00:00.000Z',
  status: 'pending' as const,
  response: null,
  canDecide: true,
  prompt: 'Which?',
  mode: 'multiple' as const,
  options: [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta' },
    { id: 'c', label: 'Gamma' },
  ],
  minSelections: 1,
  maxSelections: 2,
  maxLength: null,
  ...over,
});
const command = (over: object = {}) => ({
  id: U(3),
  runId: U(9),
  anchorSequence: 2,
  instanceId: 'pid-1',
  generation: 1,
  name: 'pnpm test',
  stopSupported: true,
  startedAt: T,
  state: 'running' as const,
  ending: null,
  stopStatus: 'none' as const,
  stopRequest: null,
  receipts: [],
  canStop: true,
  ...over,
});
const decisions = (over: object = {}) =>
  TurnDecisions.parse({
    sessionId: U(5),
    turnId: U(6),
    runId: U(9),
    turnState: 'running',
    canDecide: true,
    questions: [question()],
    invocations: [],
    commands: [command()],
    ...over,
  });

describe('Cowork 14e decision cards', () => {
  it('orders cards by their stream anchor', () => {
    const c = cards(decisions());
    expect(c.map((x) => x.kind)).toEqual(['command', 'question']);
  });

  it('validates selections and text like the API', () => {
    const q = TurnDecisions.parse(decisions()).questions[0]!;
    expect(selectionValid(q, ['a'])).toBe(true);
    expect(selectionValid(q, ['a', 'b'])).toBe(true);
    expect(selectionValid(q, [])).toBe(false);
    expect(selectionValid(q, ['a', 'a'])).toBe(false);
    expect(selectionValid(q, ['a', 'b', 'c'])).toBe(false);
    expect(selectionValid(q, ['z'])).toBe(false);
    const t = decisions({
      questions: [
        question({
          mode: 'text',
          options: [],
          minSelections: null,
          maxSelections: null,
          maxLength: 3,
        }),
      ],
    }).questions[0]!;
    expect(textValid(t, 'abc')).toBe(true);
    expect(textValid(t, '   ')).toBe(false);
    expect(textValid(t, 'abcd')).toBe(false);
  });

  it('shows recorded answers by label', () => {
    const q = decisions({
      questions: [
        question({
          status: 'answered',
          response: {
            actorId: U(7),
            disposition: 'answered',
            answer: { optionIds: ['b', 'a'] },
            decidedAt: T,
          },
        }),
      ],
    }).questions[0]!;
    expect(answerSay(q)).toBe('Beta, Alpha');
  });

  it('never calls a command stopped without the termination receipt', () => {
    expect(STOP_SAY.requested).not.toMatch(/^Stopped/);
    expect(STOP_SAY.acknowledged).not.toMatch(/^Stopped/);
    expect(STOP_SAY.terminated).toMatch(/^Stopped/);
    const exited = decisions({
      commands: [
        command({
          state: 'ended',
          ending: 'exited',
          canStop: false,
          receipts: [{ kind: 'exited', exitCode: 0, detail: null, at: T }],
        }),
      ],
    }).commands[0]!;
    expect(commandSay(exited)).toBe('Exited with code 0');
  });

  it.each(['queued', 'running'])(
    'follows an empty decision list while the turn is %s',
    (turnState) => {
      expect(
        decisionsLive(decisions({ turnState, questions: [], invocations: [], commands: [] })),
      ).toBe(true);
    },
  );

  it('stops following after the turn ends even if the last cards were pending', () => {
    expect(decisionsLive(decisions({ turnState: 'completed' }))).toBe(false);
  });

  it('explains refusals and refreshes stale cards', () => {
    expect(refusalSay('session_decision_resolved', 'x')).toMatch(/decided this first/);
    expect(refusalSay(null, 'fallback')).toBe('fallback');
    expect(refreshAfter('session_decision_stale')).toBe(true);
    expect(refreshAfter('validation_failed')).toBe(false);
  });
});
