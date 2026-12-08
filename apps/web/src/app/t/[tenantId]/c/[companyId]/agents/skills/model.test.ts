import { describe, expect, it } from 'vitest';
import {
  activationLine,
  assignmentLine,
  diffSummary,
  parsePackage,
  readQuery,
  skillsHref,
} from './model';

const d = 'sha256:' + 'a'.repeat(64);

describe('skills catalog model (ADR-0223)', () => {
  it('reads only valid query values and builds links back', () => {
    expect(readQuery({ skill: 'criteria-check', source: 'builtin' })).toEqual({
      skill: 'criteria-check',
      source: 'builtin',
    });
    expect(readQuery({ skill: '../x', source: 'other' })).toEqual({
      skill: undefined,
      source: undefined,
    });
    expect(skillsHref('t', 'c', { skill: 'a-b', source: 'company' }, 'skill')).toBe(
      '/t/t/c/c/agents/skills?source=company&skill=a-b#skill',
    );
  });

  it('says why an employee can or cannot use a version, and why a run was not given a skill', () => {
    const a = {
      agentId: d,
      agentName: 'Ada',
      agentStatus: 'active',
      key: 'k1',
      state: 'assigned' as const,
      revision: 1,
      effectiveTools: ['task_details'],
      missingTools: ['workspace_read'],
      canUse: false,
    };
    expect(assignmentLine(a)).toBe('Missing Read repository files');
    expect(assignmentLine({ ...a, canUse: true, missingTools: [] })).toBe('Assigned · can use it');
    expect(activationLine({ state: 'active', reason: null, missingTools: [] })).toBe(
      'Given to the run',
    );
    expect(
      activationLine({ state: 'excluded', reason: 'missingTools', missingTools: ['mcp:x:y'] }),
    ).toBe('Missing tools: mcp:x:y');
  });

  it('summarises an update and refuses a non-object package', () => {
    expect(
      diffSummary({
        versionFrom: '1.0.0',
        versionTo: '1.1.0',
        digestFrom: d,
        digestTo: d,
        toolsAdded: ['workspace_read'],
        toolsRemoved: [],
        toolsKept: ['task_details'],
        filesAdded: [],
        filesRemoved: [],
        filesChanged: [{ path: 'SKILL.md', from: d, to: d }],
        filesUnchanged: [],
        inputsChanged: false,
        outputsChanged: false,
      }),
    ).toBe('1.0.0 → 1.1.0: adds Read repository files; 1 file changed');
    expect(parsePackage('[1]').ok).toBe(false);
    expect(parsePackage('{').ok).toBe(false);
    expect(parsePackage('{"manifest":{}}')).toEqual({ ok: true, value: { manifest: {} } });
  });
});
