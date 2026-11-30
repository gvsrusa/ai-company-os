import { describe, expect, it } from 'vitest';
import { TaskCoordinatorUpdate } from './task-coordinator.js';
import { TaskListQuery } from './task-list.js';

const ID = '7d4f0a4e-3c1b-4f3e-9a55-0f1d2c3b4a59';

describe('task coordinator contracts (ADR-0192)', () => {
  it('the Active view alone takes a Mine or Unclaimed filter', () => {
    expect(TaskListQuery.parse({ view: 'active', coordinator: 'mine' }).coordinator).toBe('mine');
    expect(
      TaskListQuery.parse({ view: 'active', state: 'ready', coordinator: 'unclaimed' }),
    ).toMatchObject({ state: 'ready', coordinator: 'unclaimed' });
    for (const q of [
      { view: 'finished', coordinator: 'mine' },
      { coordinator: 'unclaimed' },
      { view: 'active', coordinator: 'all' },
    ])
      expect(TaskListQuery.safeParse(q).success).toBe(false);
  });

  it('an assignment names exactly one person and nothing else', () => {
    expect(TaskCoordinatorUpdate.parse({ coordinatorId: ID })).toEqual({ coordinatorId: ID });
    for (const body of [{}, { coordinatorId: null }, { coordinatorId: ID, taskVersion: 3 }])
      expect(TaskCoordinatorUpdate.safeParse(body).success).toBe(false);
  });
});
