import { describe, expect, it } from 'vitest';
import { briefChanges } from './run-brief.js';

const R1 = { id: '00000000-0000-4000-8000-000000000001', key: 'REQ-1', version: 2, statement: 'A' };
const R2 = { id: '00000000-0000-4000-8000-000000000002', key: 'REQ-2', version: 2, statement: 'B' };
const R3 = { id: '00000000-0000-4000-8000-000000000003', key: 'REQ-3', version: 2, statement: 'C' };
const base = {
  title: 'T',
  description: 'D',
  acceptanceCriteria: ['one', 'two'],
  trackerText: false,
  requirements: [R1, R2],
};

describe('briefChanges (ADR-0107)', () => {
  it('reports nothing for an unchanged brief', () => {
    expect(briefChanges(base, structuredClone(base), () => undefined)).toEqual([]);
  });

  it('reports text, criteria order and provenance changes', () => {
    const now = {
      ...base,
      title: 'T2',
      description: 'D2',
      acceptanceCriteria: ['two', 'one'],
      trackerText: true,
    };
    expect(briefChanges(base, now, () => undefined).map((c) => c.kind)).toEqual([
      'title',
      'description',
      'acceptance_criteria',
      'tracker_text',
    ]);
    expect(
      briefChanges(base, { ...base, acceptanceCriteria: ['one'] }, () => undefined)[0]?.kind,
    ).toBe('acceptance_criteria');
  });

  it('names superseded, unlinked, changed and newly linked requirements', () => {
    const now = { ...base, requirements: [{ ...R2, statement: 'B2' }, R3] };
    const out = briefChanges(base, now, (id) => (id === R1.id ? 'superseded' : undefined));
    expect(out).toEqual([
      { kind: 'requirement_superseded', requirementId: R1.id, key: 'REQ-1' },
      { kind: 'requirement_changed', requirementId: R2.id, key: 'REQ-2' },
      { kind: 'requirement_added', requirementId: R3.id, key: 'REQ-3' },
    ]);
    expect(briefChanges(base, { ...base, requirements: [R2] }, () => 'agreed')[0]).toEqual({
      kind: 'requirement_removed',
      requirementId: R1.id,
      key: 'REQ-1',
    });
  });
});
