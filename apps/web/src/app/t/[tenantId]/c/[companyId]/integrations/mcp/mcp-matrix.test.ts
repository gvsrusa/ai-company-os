import { describe, expect, it } from 'vitest';
import type { EmployeeMcpToolAccess } from '@aicos/contracts';
import { accessText, grantChanges } from '../../../../../../../components/mcp-grant-diff';
import { cellText, discovery, matrixCell, serverColumns } from './mcp-matrix';

const server = (over: Record<string, unknown> = {}) => ({
  provider: 'mcp' as const,
  alias: 'docs',
  status: 'active' as const,
  lastVerifiedAt: '2026-12-07T10:00:00.000Z',
  tools: [
    { name: 'search', description: '', readOnly: true },
    { name: 'create_ticket', description: '', readOnly: false },
  ],
  ...over,
});

describe('MCP grant matrix (Cowork 07b)', () => {
  it('keeps never verified, pending, failed and revoked distinct', () => {
    expect(discovery({ status: 'pending', lastVerifiedAt: null })).toBe('never_verified');
    expect(discovery({ status: 'pending', lastVerifiedAt: '2026-12-07T10:00:00.000Z' })).toBe(
      'pending',
    );
    expect(discovery({ status: 'failed', lastVerifiedAt: null })).toBe('failed');
    expect(discovery({ status: 'revoked', lastVerifiedAt: null })).toBe('revoked');
    expect(discovery({ status: 'active', lastVerifiedAt: '2026-12-07T10:00:00.000Z' })).toBe(
      'discovered',
    );
  });

  it('counts only this server and applies policy, discovery and status', () => {
    const agent = {
      allowedTools: ['task_details', 'mcp:docs:search', 'mcp:docs:gone', 'mcp:docsx:search'],
    };
    const c = matrixCell(agent, server(), ['mcp:docs:search']);
    expect(c).toEqual({ requested: 2, effective: 1, stale: 1, offered: 2 });
    expect(cellText(c)).toBe('2 granted, 1 effective, 1 no longer offered');
    expect(matrixCell(agent, server({ status: 'failed' }), ['mcp:docs:search']).effective).toBe(0);
    expect(matrixCell(agent, server(), []).effective).toBe(0);
    expect(cellText(matrixCell({ allowedTools: [] }, server(), []))).toBe('No tools');
  });

  it('shows a revoked server only while someone still holds a grant to it', () => {
    const revoked = server({ alias: 'old', status: 'revoked' });
    const http = { provider: 'http' as const, alias: 'orders', status: 'active' as const };
    expect(serverColumns([server(), revoked, http], [{ allowedTools: [] }])).toHaveLength(1);
    expect(serverColumns([server(), revoked], [{ allowedTools: ['mcp:old:x'] }])).toHaveLength(2);
  });
});

const tool = (over: Partial<EmployeeMcpToolAccess>): EmployeeMcpToolAccess => ({
  name: 'search',
  toolId: 'mcp:docs:search',
  description: 'Search',
  requested: false,
  discovered: true,
  policyPermitted: true,
  effective: false,
  risk: 'read',
  approvalRequired: false,
  reason: 'not_requested',
  ...over,
});

describe('reviewing a grant draft', () => {
  it('lists additions and removals and who loses effective access', () => {
    const tools = [
      tool({}),
      tool({
        name: 'create_ticket',
        requested: true,
        effective: true,
        risk: 'high',
        approvalRequired: true,
        reason: 'effective',
      }),
      tool({ name: 'admin', policyPermitted: false, reason: 'policy_denies' }),
      tool({ name: 'gone', requested: true, discovered: false, reason: 'not_discovered' }),
    ];
    expect(grantChanges(tools, ['create_ticket', 'gone'])).toEqual([]);
    expect(grantChanges(tools, ['search', 'admin'])).toEqual([
      expect.objectContaining({
        name: 'search',
        change: 'add',
        effectiveAfter: true,
        blockedBy: null,
      }),
      expect.objectContaining({ name: 'create_ticket', change: 'remove', losesAccess: true }),
      expect.objectContaining({
        name: 'admin',
        change: 'add',
        effectiveAfter: false,
        blockedBy: 'the company execution policy does not allow it',
      }),
      expect.objectContaining({ name: 'gone', change: 'remove', losesAccess: false }),
    ]);
    expect(accessText(tools[1]!)).toBe('Effective: each call needs approval');
    expect(accessText(tools[3]!)).toBe('Granted, but the server no longer offers it');
  });
});
