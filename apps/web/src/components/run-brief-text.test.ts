import { describe, expect, it } from 'vitest';
import { briefChangeText } from './run-brief-text';

describe('briefChangeText (ADR-0107)', () => {
  it('is empty when nothing changed', () => {
    expect(briefChangeText([])).toBe('');
  });
  it('lists each change in plain words', () => {
    expect(
      briefChangeText([
        { kind: 'acceptance_criteria', requirementId: null, key: null },
        {
          kind: 'requirement_superseded',
          requirementId: '00000000-0000-4000-8000-000000000001',
          key: 'REQ-3',
        },
        {
          kind: 'requirement_added',
          requirementId: '00000000-0000-4000-8000-000000000002',
          key: 'REQ-4',
        },
      ]),
    ).toBe('the acceptance criteria were edited; REQ-3 was superseded; REQ-4 was linked');
  });
});
