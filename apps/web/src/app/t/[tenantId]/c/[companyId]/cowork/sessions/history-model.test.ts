import { describe, expect, it } from 'vitest';
import type { SessionHistoryItem } from '@aicos/contracts';
import {
  byDate,
  byProject,
  confirmLabel,
  dateBucket,
  movePin,
  reviewTarget,
  safeReturn,
  togglePin,
} from './history-model';

const A = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const B = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2c';

const item = (id: string, project: string, lastUsedAt: string) =>
  ({
    session: { id, project: { id: project, name: `P ${project.slice(-1)}` }, lastUsedAt },
  }) as unknown as SessionHistoryItem;

describe('session history model', () => {
  it('groups by project and by day, keeping server order', () => {
    const now = new Date('2026-12-08T12:00:00Z');
    const items = [
      item('1', A, '2026-12-08T09:00:00Z'),
      item('2', B, '2026-12-07T09:00:00Z'),
      item('3', A, '2026-10-01T09:00:00Z'),
    ];
    expect(byProject(items).map((g) => [g.name, g.items.length])).toEqual([
      ['P b', 2],
      ['P c', 1],
    ]);
    expect(byDate(items, now).map((g) => g.name)).toEqual(['Today', 'Yesterday', 'Older']);
    expect(dateBucket('2026-12-04T00:00:00Z', now)).toBe('Earlier this week');
    expect(dateBucket('2026-11-20T00:00:00Z', now)).toBe('Earlier this month');
  });

  it('pins, unpins and reorders without duplicates', () => {
    expect(togglePin([A], B, true)).toEqual([A, B]);
    expect(togglePin([A, B], A, true)).toEqual([B, A]);
    expect(togglePin([A, B], A, false)).toEqual([B]);
    expect(movePin([A, B], B, -1)).toEqual([B, A]);
    expect(movePin([A, B], A, -1)).toEqual([A, B]);
    expect(movePin([A, B], 'x', 1)).toEqual([A, B]);
  });

  it('accepts only well-formed review links', () => {
    expect(reviewTarget({ action: 'archive', group: A })).toEqual({
      action: 'archive',
      groupId: A,
    });
    expect(reviewTarget({ action: 'delete', ids: `${A},${B},${A}` })).toEqual({
      action: 'delete',
      sessionIds: [A, B],
    });
    for (const bad of [
      { action: 'purge', ids: A },
      { action: 'archive' },
      { action: 'archive', ids: 'x' },
      { action: 'archive', group: 'x' },
      { action: 'archive', group: A, ids: A },
    ])
      expect(reviewTarget(bad)).toBeNull();
  });

  it('follows only a return link to this session list', () => {
    const base = '/t/t1/c/c1/cowork/sessions';
    expect(safeReturn(base, `${base}?q=tariff`)).toBe(`${base}?q=tariff`);
    expect(safeReturn(base, base)).toBe(base);
    expect(safeReturn(base, 'https://evil.test/')).toBeNull();
    expect(safeReturn(base, `${base}x`)).toBeNull();
    expect(safeReturn(base, `${base}?next=//evil`)).toBeNull();
    expect(safeReturn(base, undefined)).toBeNull();
  });

  it('labels the confirmation with the exact count', () => {
    expect(confirmLabel('archive', 1)).toBe('Archive this session');
    expect(confirmLabel('delete', 3)).toBe('Delete these 3 sessions');
  });
});
