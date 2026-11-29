import { describe, expect, it } from 'vitest';
import { parsePreviewed, planChanges, previewedOf } from './blueprint-plan-diff';

const item = (
  kind: 'department' | 'approval_policy',
  key: string,
  action: 'create' | 'present' | 'kept' | 'weakens' | 'conflict',
  detail: string | null = null,
) => ({ kind, key, action, id: null, detail });

describe('planChanges (ADR-0154)', () => {
  it('lists changed, new and removed items in plain words', () => {
    const before = parsePreviewed(
      previewedOf([
        item('department', 'eng', 'create'),
        item('approval_policy', 'approval_policy:merge', 'create'),
        item('department', 'ops', 'create'),
      ]),
    );
    const rows = planChanges(before, [
      item('department', 'eng', 'create'),
      item('approval_policy', 'approval_policy:merge', 'kept', 'The company has its own.'),
      item('department', 'qa', 'create'),
    ]);
    expect(rows).toEqual([
      {
        label: 'Approval policy approval_policy:merge',
        value: 'Was Create; now Kept: The company has its own.',
      },
      { label: 'Department qa', value: 'New in the plan: Create' },
      { label: 'Department ops', value: 'No longer in the plan' },
    ]);
  });

  it('says so when only the binding differs, and when the preview cannot be read', () => {
    const same = [item('department', 'eng', 'present')];
    expect(planChanges(parsePreviewed(previewedOf(same)), same)[0]!.value).toMatch(
      /another company, version or policy choice/,
    );
    expect(parsePreviewed('not json')).toBeNull();
    expect(parsePreviewed('[["department","eng","explode",null]]')).toBeNull();
    expect(planChanges(null, same)[0]!.value).toMatch(/could not be compared/);
  });
});
