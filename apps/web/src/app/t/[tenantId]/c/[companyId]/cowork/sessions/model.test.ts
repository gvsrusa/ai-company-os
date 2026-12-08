import { describe, expect, it } from 'vitest';
import type { CoworkSession } from '@aicos/contracts';
import {
  appendOutcome,
  groupByProject,
  parseReferences,
  referenceHref,
  referenceLabel,
} from './model';

const id = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';

describe('cowork sessions model', () => {
  it('names a retained reference and hides an inaccessible one', () => {
    expect(
      referenceLabel({ kind: 'task', id, status: 'retained', title: 'Rank', state: 'in_review' }),
    ).toBe('Task: Rank (in review)');
    expect(
      referenceLabel({ kind: 'run', id, status: 'inaccessible', title: null, state: null }),
    ).toBe('Run: not available to you');
    expect(
      referenceHref('t1', { kind: 'run', id, status: 'retained', title: 'x', state: 'queued' }),
    ).toBe(`/t/t1/run/${id}`);
    expect(
      referenceHref('t1', { kind: 'task', id, status: 'inaccessible', title: null, state: null }),
    ).toBeNull();
  });

  it('reads picked references once each and ignores malformed values', () => {
    expect(parseReferences([`task:${id}`, `task:${id}`, 'folder:x', 'nope', `run:${id}`])).toEqual([
      { kind: 'task', id },
      { kind: 'run', id },
    ]);
  });

  it('groups recents by project in server order', () => {
    const s = (n: string, p: string) =>
      ({ id: n, project: { id: p, name: p }, title: n }) as unknown as CoworkSession;
    expect(
      groupByProject([s('a', 'Commerce'), s('b', 'Analytics'), s('c', 'Commerce')]).map((g) => [
        g.name,
        g.items.map((i) => i.id),
      ]),
    ).toEqual([
      ['Commerce', ['a', 'c']],
      ['Analytics', ['b']],
    ]);
  });

  it('classifies append answers', () => {
    expect(appendOutcome(201)).toBe('sent');
    expect(appendOutcome(200)).toBe('replayed');
    expect(appendOutcome(412, 'precondition_failed')).toBe('stale');
    expect(appendOutcome(422, 'idempotency_key_reuse')).toBe('reused');
    expect(appendOutcome(400, 'validation_failed')).toBe('invalid');
    expect(appendOutcome(404, 'not_found')).toBe('gone');
    expect(appendOutcome(503, 'unavailable')).toBe('failed');
  });
});
