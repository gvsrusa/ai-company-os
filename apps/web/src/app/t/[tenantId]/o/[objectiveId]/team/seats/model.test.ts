import { describe, expect, it } from 'vitest';
import type { TeamSeat } from '@aicos/contracts';
import { boardColumns, filterSeats, retainedHistory, seatHref, seatParams } from './model';

const ada = '11111111-1111-4111-8111-111111111111';
const rex = '22222222-2222-4222-8222-222222222222';
const seat = (key: string, over: Partial<TeamSeat> = {}): TeamSeat =>
  ({
    id: `${key}-id`,
    employee: { id: ada, name: 'ada' },
    state: 'active',
    execution: 'working',
    reasoningGeneration: 2,
    history: { runs: 3, messages: 1, receipts: 2 },
    assignment: { key, taskId: key, title: key, state: 'running' },
    ...over,
  }) as TeamSeat;

describe('team seats model', () => {
  it('keeps only well-formed selections', () => {
    expect(seatParams({ view: 'board', member: ada, state: 'dormant', seat: 'x' })).toEqual({
      view: 'board',
      member: ada,
      state: 'dormant',
    });
    expect(seatParams({ view: 'grid', state: 'timeout' })).toEqual({ view: 'parallel' });
    expect(seatHref('/b', { view: 'parallel', seat: ada })).toBe(`/b?seat=${ada}`);
    expect(seatHref('/b', { view: 'single' }, { seat: rex })).toBe(`/b?view=single&seat=${rex}`);
  });

  it('filters by member and state; removed seats only on request', () => {
    const seats = [
      seat('api'),
      seat('feed', { execution: 'dormant' }),
      seat('schema', { employee: { id: rex, name: 'rex' } }),
      seat('old', { state: 'removed' }),
      seat('docs', { state: 'paused' }),
    ];
    expect(filterSeats(seats, { view: 'parallel' }).map((s) => s.assignment.key)).toEqual([
      'api',
      'feed',
      'schema',
      'docs',
    ]);
    expect(filterSeats(seats, { view: 'parallel', member: ada, state: 'dormant' })).toHaveLength(1);
    expect(filterSeats(seats, { view: 'parallel', state: 'removed' })[0]!.assignment.key).toBe(
      'old',
    );
    expect(filterSeats(seats, { view: 'parallel', state: 'paused' })[0]!.assignment.key).toBe(
      'docs',
    );
    expect(boardColumns(seats).map((c) => c.seats.length)).toEqual([1, 2, 0, 1, 1]);
  });

  it('names the retained history, hiding mail counts from non-stewards', () => {
    expect(retainedHistory(seat('api'))).toMatch(/^Keeps 3 runs, 1 message, 2 control receipts/);
    expect(
      retainedHistory(seat('api', { history: { runs: 1, messages: null, receipts: 0 } })),
    ).toMatch(/^Keeps 1 run, 0 control receipts attributed to generation 2; generation 3/);
  });
});
