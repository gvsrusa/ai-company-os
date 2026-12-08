import { describe, expect, it } from 'vitest';
import { TeamBoardTask } from '@aicos/contracts';
import {
  boardParams,
  dependencyHref,
  findingsText,
  groupBoard,
  implementerText,
  selectHref,
  waitsLine,
  type Assignment,
} from './model';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const assignment = (n: number, over: Partial<Assignment> = {}): Assignment =>
  TeamBoardTask.parse({
    key: `t${n}`,
    position: n,
    taskId: id(n),
    title: `Task ${n}`,
    state: 'proposed',
    version: 1,
    stage: 'applied',
    implementer: null,
    reviewerUserId: null,
    entered: null,
    dependencies: [],
    dependenciesComplete: true,
    readiness: { status: 'unassigned', code: 'no_employee', message: 'x', blockerTaskId: null },
    launch: null,
    run: null,
    reviews: [],
    approvals: [],
    acceptance: null,
    evidence: [],
    evidenceTruncated: false,
    ...over,
  });

describe('team board model', () => {
  it('reads only well-formed draft and task ids from the URL', () => {
    expect(boardParams({ draft: id(1).toUpperCase(), task: 'nope' })).toEqual({
      draft: id(1),
      task: undefined,
    });
    expect(boardParams({ draft: [id(1), id(2)] })).toEqual({ draft: undefined, task: undefined });
  });

  it('groups by readiness in acting order and keeps duplicate titles apart', () => {
    const ready = { status: 'startable' as const, code: null, message: null, blockerTaskId: null };
    const groups = groupBoard([
      assignment(1, { title: 'Write the guide' }),
      assignment(2, { title: 'Write the guide', readiness: ready }),
      assignment(3, {
        readiness: {
          status: 'unknown',
          code: 'dependencies_unread',
          message: 'x',
          blockerTaskId: null,
        },
      }),
    ]);
    expect(groups.map((g) => g.name)).toEqual(['Can start', 'Nobody chosen', 'Readiness unknown']);
    expect(groups[0]!.items.map((i) => i.taskId)).toEqual([id(2)]);
    expect(groups[1]!.items.map((i) => i.taskId)).toEqual([id(1)]);
  });

  it('says who implements, what blocks and what reviewers found without inferring', () => {
    expect(implementerText(assignment(1))).toBe('Nobody chosen');
    expect(
      implementerText(assignment(1, { implementer: { id: id(9), name: 'Ada', source: 'run' } })),
    ).toBe('Ada (ran it)');
    expect(findingsText({ high: 1, medium: 0, low: 2 })).toBe('1 high, 2 low');
    expect(findingsText({ high: 0, medium: 0, low: 0 })).toBe('No findings');
    const dep = (n: number, status: 'blocking' | 'satisfied') => ({
      taskId: id(n),
      title: `Dep ${n}`,
      state: 'proposed' as const,
      key: n === 5 ? `t${n}` : null,
      status,
      satisfiedBy: status === 'satisfied' ? ('accepted' as const) : null,
      capabilityRequestId: null,
    });
    const a = assignment(1, { dependencies: [dep(5, 'blocking'), dep(6, 'satisfied')] });
    expect(waitsLine(a)).toBe('Waits for Dep 5');
    expect(waitsLine(assignment(2))).toBeNull();
    const base = '/t/x/o/y/team';
    expect(dependencyHref('x', base, id(7), a.dependencies[0]!)).toBe(
      selectHref(base, id(7), id(5)),
    );
    expect(dependencyHref('x', base, id(7), a.dependencies[1]!)).toBe(`/t/x/task/${id(6)}`);
    expect(selectHref(base, id(7), id(5))).toBe(
      `${base}?draft=${id(7)}&task=${id(5)}#assignment-${id(5)}`,
    );
  });
});
