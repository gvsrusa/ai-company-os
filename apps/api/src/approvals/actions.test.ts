import { describe, expect, it } from 'vitest';
import { authorizeToolCall, IMPLEMENTED_TOOLS, TOOL_SPECS } from '@aicos/agent-runtime';
import { APPROVAL_ACTIONS, canonicalJson, roleMeets } from '@aicos/domain';
import { actionDef, APPROVAL_REGISTRY } from './actions.js';

describe('gated actions (NFR-002, ADR-0033)', () => {
  it('maps every high-risk tool to a registered approval action with an executor', () => {
    const high = Object.values(TOOL_SPECS).filter((t) => t.risk === 'high');
    expect(high.map((t) => t.name)).toContain('request_pull_request_merge');
    for (const t of high) {
      expect(APPROVAL_ACTIONS as readonly string[], t.name).toContain(t.approvalAction);
      expect(typeof actionDef(t.approvalAction!)?.execute, t.name).toBe('function');
      // The gateway admits it only because it is wired to the approval path.
      expect(authorizeToolCall(t.name, IMPLEMENTED_TOOLS, TOOL_SPECS)).toEqual({ allowed: true });
      expect(
        authorizeToolCall(t.name, IMPLEMENTED_TOOLS, {
          ...TOOL_SPECS,
          [t.name]: { risk: t.risk },
        }),
      ).toMatchObject({ allowed: false });
    }
  });
  it('registers exactly the domain action names, each with a conservative default', () => {
    expect(Object.keys(APPROVAL_REGISTRY).sort()).toEqual([...APPROVAL_ACTIONS].sort());
    for (const a of APPROVAL_ACTIONS)
      expect(APPROVAL_REGISTRY[a].defaultPolicy).toEqual({
        requiredApprovals: 1,
        approverRole: 'admin',
        expiresAfterHours: 72,
      });
    expect(typeof actionDef('data.export')?.execute).toBe('function');
    expect(actionDef('deploy.promote')).toBeUndefined();
    expect(actionDef('constructor')).toBeUndefined();
    expect(actionDef('__proto__')).toBeUndefined();
  });
  it('ranks approver roles and never admits auditors', () => {
    expect(roleMeets('owner', 'admin')).toBe(true);
    expect(roleMeets('admin', 'admin')).toBe(true);
    expect(roleMeets('member', 'admin')).toBe(false);
    expect(roleMeets('member', 'member')).toBe(true);
    expect(roleMeets('auditor', 'member')).toBe(false);
    expect(roleMeets('nobody', 'member')).toBe(false);
  });
  it('digests targets canonically (key order does not matter)', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,1]},"b":1}',
    );
    // jsonb has no undefined: a key holding undefined is absent, so digests match after storage.
    const t = { b: 1, a: undefined, c: { d: undefined, e: 'x' } };
    expect(canonicalJson(t)).toBe('{"b":1,"c":{"e":"x"}}');
    expect(canonicalJson(t)).toBe(canonicalJson(JSON.parse(JSON.stringify(t))));
  });
});
