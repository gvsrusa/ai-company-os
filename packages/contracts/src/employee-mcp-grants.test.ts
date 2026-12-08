import { describe, expect, it } from 'vitest';
import { EmployeeMcpGrantUpdate, EmployeeMcpGrantView } from './index.js';

const digest = `sha256:${'a'.repeat(64)}`;
const at = '2026-12-07T10:00:00.000Z';
const id = () => crypto.randomUUID();
const tool = {
  name: 'search',
  toolId: 'mcp:docs:search',
  description: 'Search the docs',
  requested: true,
  discovered: true,
  policyPermitted: true,
  effective: true,
  risk: 'read',
  approvalRequired: false,
  reason: 'effective',
};
const view = {
  companyId: id(),
  agent: { id: id(), name: 'Ada', roleTitle: 'Analyst', status: 'active', version: 3 },
  connection: {
    id: id(),
    alias: 'docs',
    displayName: 'Docs',
    status: 'active',
    discovery: 'discovered',
    version: 2,
    lastVerifiedAt: at,
    lastError: null,
  },
  policy: { version: 0, isDefault: true },
  basis: {
    agentVersion: 3,
    policyVersion: 0,
    connectionVersion: 2,
    discoveryDigest: digest,
    lastVerifiedAt: at,
  },
  tools: [tool, { ...tool, name: 'gone', toolId: 'mcp:docs:gone', description: null }],
  otherGrantCount: 1,
  maxTools: 30,
  canEdit: true,
  observedAt: at,
  version: 3,
};

describe('employee MCP grant contracts (Cowork 07b)', () => {
  it('parses a view, including a held tool the server no longer offers', () => {
    expect(EmployeeMcpGrantView.parse(view).tools[1]!.description).toBeNull();
  });

  it('rejects unknown keys and a malformed digest', () => {
    expect(EmployeeMcpGrantView.safeParse({ ...view, extra: 1 }).success).toBe(false);
    expect(
      EmployeeMcpGrantView.safeParse({ ...view, basis: { ...view.basis, discoveryDigest: 'x' } })
        .success,
    ).toBe(false);
  });

  it('accepts only distinct local tool names bound to a reviewed basis', () => {
    const basis = { policyVersion: 0, discoveryDigest: digest };
    expect(EmployeeMcpGrantUpdate.parse({ tools: ['search', 'a.b-c_d'], basis }).tools).toEqual([
      'search',
      'a.b-c_d',
    ]);
    for (const bad of [
      { tools: ['mcp:docs:search'], basis },
      { tools: ['search', 'search'], basis },
      { tools: Array.from({ length: 31 }, (_, i) => `t${i}`), basis },
      { tools: [], basis: { ...basis, alias: 'docs' } },
      { tools: [], basis, alias: 'docs' },
      { tools: [], basis: { policyVersion: -1, discoveryDigest: digest } },
    ])
      expect(EmployeeMcpGrantUpdate.safeParse(bad).success).toBe(false);
  });
});
