import { describe, expect, it } from 'vitest';
import { intakeHref, issueLine, readIntakeQuery } from './intake-model';

const u = '0b6f6c2e-6d7a-4c1e-9d3a-1f2e3d4c5b6a';
const v = '1b6f6c2e-6d7a-4c1e-9d3a-1f2e3d4c5b6a';

describe('skill intake model (ADR-0223 addendum)', () => {
  it('reads only well-formed ids and safe paths', () => {
    expect(
      readIntakeQuery({
        intake: u,
        item: 'x',
        revoke: `${u},bad,${v},${u}`,
        version: v,
        path: 'a/b.md',
      }),
    ).toEqual({ intake: u, item: undefined, revoke: [u, v], version: v, path: 'a/b.md' });
    expect(readIntakeQuery({ path: '../etc/passwd' }).path).toBeUndefined();
    expect(readIntakeQuery({ path: 'a/../b' }).path).toBeUndefined();
    expect(readIntakeQuery({ revoke: [u, v] }).revoke).toEqual([u, v]);
  });

  it('builds links back and names issues with their path', () => {
    expect(intakeHref('t', 'c', { intake: u }, 'intake')).toBe(
      `/t/t/c/c/agents/skills?intake=${u}#intake`,
    );
    expect(intakeHref('t', 'c', {})).toBe('/t/t/c/c/agents/skills');
    expect(issueLine({ code: 'executable', path: 'run.sh', message: 'A program.' })).toBe(
      'Program or executable — run.sh: A program.',
    );
  });
});
