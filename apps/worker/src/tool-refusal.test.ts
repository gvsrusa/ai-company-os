import { describe, expect, it } from 'vitest';
import { canonicalJson, refusalCode, workspaceRefusal } from './tool-refusal.js';

describe('workspaceRefusal (ADR-0137)', () => {
  const args = { path: '.git/config', content: 'x' };
  const msg = 'path .git/config is not allowed';
  it('keys the same call, refusal and committed state the same, key order aside', () => {
    const a = workspaceRefusal('workspace_write', args, msg, 's1')!;
    const b = workspaceRefusal(
      'workspace_write',
      { content: 'x', path: '.git/config' },
      msg,
      's1',
    )!;
    expect(a.key).toBe(b.key);
    expect(a.code).toBe('path_refused');
  });
  it('changes with the arguments, the workspace state, the message or the operation', () => {
    const a = workspaceRefusal('workspace_write', args, msg, 's1')!.key;
    expect(workspaceRefusal('workspace_write', { ...args, content: 'y' }, msg, 's1')!.key).not.toBe(
      a,
    );
    expect(workspaceRefusal('workspace_write', args, msg, 's2')!.key).not.toBe(a);
    expect(workspaceRefusal('workspace_write', args, `${msg}!`, 's1')!.key).not.toBe(a);
    expect(workspaceRefusal('workspace_read', args, msg, 's1')!.key).not.toBe(a);
  });
  it('never covers test runs or other tools', () => {
    expect(workspaceRefusal('run_tests', {}, 'tests failed', 's1')).toBeUndefined();
    expect(workspaceRefusal('task_details', {}, 'x', 's1')).toBeUndefined();
  });
  it('classifies refusal messages and serializes canonically', () => {
    expect(refusalCode("this write would make the run's publication 2000 bytes, more than")).toBe(
      'size_limit',
    );
    expect(refusalCode('no such file')).toBe('not_found');
    expect(refusalCode('the working copy changed since this read began')).toBe('stale_cursor');
    expect(refusalCode('content must be text')).toBe('invalid_input');
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: null })).toBe(
      '{"a":null,"b":[1,{"c":2,"d":1}]}',
    );
  });
});
