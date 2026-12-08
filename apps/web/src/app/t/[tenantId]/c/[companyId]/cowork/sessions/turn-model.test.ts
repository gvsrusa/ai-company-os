import { describe, expect, it } from 'vitest';
import {
  TurnEvent,
  mergeTurnEvents,
  toolCards,
  turnCopyText,
  type TurnAction,
} from '@aicos/contracts';
import {
  announce,
  dropMention,
  historyStep,
  mentionQuery,
  slashMatches,
  slashQuery,
  usd,
} from './turn-model';

const at = '2026-12-08T10:00:00.000Z';
const ev = (e: Record<string, unknown>) => TurnEvent.parse({ occurredAt: at, ...e });
const run: TurnAction = {
  name: 'run',
  usage: '/run',
  label: 'Run a task',
  description: 'd',
  scope: 'project',
  eligible: true,
  reason: null,
};

describe('composer aids (14c)', () => {
  it('completes only eligible slash commands typed at the start', () => {
    expect(slashQuery('/')).toBe('');
    expect(slashQuery('/ru')).toBe('ru');
    expect(slashQuery('hello /ru')).toBeNull();
    expect(slashQuery('/run now')).toBeNull();
    expect(slashMatches([run], 'r')).toEqual([run]);
    expect(slashMatches([run], 'x')).toEqual([]);
    expect(slashMatches([{ ...run, eligible: false }], '')).toEqual([]);
  });

  it('finds the @mention at the caret and removes it once a file is picked', () => {
    const d = 'see @rea';
    expect(mentionQuery(d, d.length)).toBe('rea');
    expect(mentionQuery('mail@example', 12)).toBeNull();
    expect(mentionQuery('see', 3)).toBeNull();
    expect(dropMention(d, d.length)).toEqual({ text: 'see ', caret: 4 });
  });

  it('walks the person’s own history and returns to the draft', () => {
    const h = ['newest', 'older'];
    expect(historyStep(h, -1, 'up')).toBe(0);
    expect(historyStep(h, 0, 'up')).toBe(1);
    expect(historyStep(h, 1, 'up')).toBe(1);
    expect(historyStep(h, 0, 'down')).toBe(-1);
    expect(historyStep([], -1, 'up')).toBe(-1);
  });

  it('formats charges like the rest of the app', () => {
    expect(usd(2_000_000)).toBe('$2.00');
    expect(usd(5)).toBe('$0.000005');
  });
});

describe('turn cards (14c)', () => {
  const events = [
    ev({ sequence: 1, sourceEventId: 'run_event:a', kind: 'state', state: 'queued' }),
    ev({
      sequence: 2,
      sourceEventId: 'run_event:b',
      kind: 'text',
      text: 'Reading.',
      truncated: false,
    }),
    ev({
      sequence: 3,
      sourceEventId: 'run_event:c',
      kind: 'tool',
      invocation: 5,
      tool: 'task_details',
      state: 'requested',
      detail: '{}',
    }),
    ev({
      sequence: 4,
      sourceEventId: 'run_event:d',
      kind: 'tool',
      invocation: 5,
      tool: 'task_details',
      state: 'succeeded',
      detail: '',
    }),
    ev({ sequence: 5, sourceEventId: 'run_event:e', kind: 'terminal', outcome: 'completed' }),
  ];

  it('merges overlapping pages without repeating text or cards', () => {
    const merged = mergeTurnEvents(events.slice(0, 3), events.slice(1));
    expect(merged.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(toolCards(merged)).toHaveLength(1);
    expect(toolCards(merged)[0]!.state).toBe('succeeded');
  });

  it('copies only the visible turn', () => {
    const text = turnCopyText({ prompt: 'Go', events, output: 'Result.' });
    expect(text).toBe(
      'You: Go\n\nReading.\n\n[task_details: succeeded]\n\nRun completed.\n\nResult.',
    );
  });

  it('announces tool states and completion, not every word', () => {
    expect(announce(events.slice(1, 2), 'live')).toBe('New text from the employee');
    expect(announce(events.slice(2), 'terminal')).toBe(
      'task_details requested. task_details finished. Run completed',
    );
    expect(announce([], 'unavailable')).toBe('This turn is no longer available to you');
  });
});
