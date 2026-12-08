import { describe, expect, it } from 'vitest';
import {
  McpConfigReport,
  McpIntakeApply,
  McpIntakeCandidate,
  McpIntakePreviewRequest,
  McpOAuthCallback,
  McpOAuthStart,
  McpCredentialRef,
} from './mcp-intake.js';

const id = '6f1d6c1e-7a51-4c4b-9a43-6a8ab0c0d0e1';

describe('MCP intake contracts (ADR-0224)', () => {
  it('accepts a bounded JSON or an installation source, nothing else', () => {
    expect(McpIntakePreviewRequest.safeParse({ source: 'json', document: '{}' }).success).toBe(
      true,
    );
    expect(
      McpIntakePreviewRequest.safeParse({ source: 'json', document: 'x'.repeat(65_537) }).success,
    ).toBe(false);
    expect(McpIntakePreviewRequest.safeParse({ source: 'json', document: '  ' }).success).toBe(
      false,
    );
    expect(
      McpIntakePreviewRequest.safeParse({ source: 'installation', poolId: id, installationId: id })
        .success,
    ).toBe(true);
    expect(
      McpIntakePreviewRequest.safeParse({ source: 'path', document: '/home/me/.claude.json' })
        .success,
    ).toBe(false);
    expect(
      McpIntakePreviewRequest.safeParse({ source: 'json', document: '{}', extra: 1 }).success,
    ).toBe(false);
  });

  it('keeps a candidate consistent and free of token-bearing URLs', () => {
    const base = {
      key: 'e1',
      name: 'docs',
      alias: 'docs',
      transport: 'streamable_http',
      endpoint: 'https://mcp.example.com/mcp',
      requiresPrivateNetwork: false,
      disposition: 'importable',
      reason: null,
      detail: 'Valid.',
    } as const;
    expect(McpIntakeCandidate.safeParse(base).success).toBe(true);
    for (const endpoint of [
      'https://mcp.example.com/mcp?token=abc',
      'https://user:pw@mcp.example.com/mcp',
      'https://mcp.example.com/mcp#frag',
    ]) {
      expect(McpIntakeCandidate.safeParse({ ...base, endpoint }).success, endpoint).toBe(false);
    }
    expect(McpIntakeCandidate.safeParse({ ...base, disposition: 'skipped' }).success).toBe(false);
    expect(
      McpIntakeCandidate.safeParse({
        ...base,
        alias: null,
        endpoint: null,
        disposition: 'skipped',
        reason: 'command_entry',
      }).success,
    ).toBe(true);
  });

  it('requires a digest and distinct candidate keys to apply', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(McpIntakeApply.safeParse({ digest, keys: ['e1', 'e2'] }).success).toBe(true);
    expect(McpIntakeApply.safeParse({ digest, keys: ['e1', 'e1'] }).success).toBe(false);
    expect(McpIntakeApply.safeParse({ digest, keys: [] }).success).toBe(false);
    expect(McpIntakeApply.safeParse({ digest: 'abc', keys: ['e1'] }).success).toBe(false);
  });

  it('binds OAuth inputs to strict shapes', () => {
    expect(
      McpOAuthStart.safeParse({
        clientId: 'aicos-test',
        redirectUri: 'http://localhost:3000/t/x/c/y/integrations/mcp/intake/oauth/callback',
      }).success,
    ).toBe(true);
    expect(McpOAuthStart.safeParse({ clientId: 'a b', redirectUri: 'x' }).success).toBe(false);
    const state = 'A'.repeat(43);
    expect(McpOAuthCallback.safeParse({ state, code: 'c' }).success).toBe(true);
    expect(McpOAuthCallback.safeParse({ state, error: 'access_denied' }).success).toBe(true);
    expect(McpOAuthCallback.safeParse({ state }).success).toBe(false);
    expect(McpOAuthCallback.safeParse({ state, code: 'c', error: 'e' }).success).toBe(false);
    expect(McpCredentialRef.safeParse(`vault:MCP_OAUTH_${'A'.repeat(32)}`).success).toBe(true);
    expect(McpCredentialRef.safeParse('env:SHARED_TOKEN').success).toBe(false);
  });

  it('reduces detected configuration to metadata', () => {
    const entry = {
      source: 'claude_code_user',
      name: 'docs',
      transport: 'stdio',
      endpoint: null,
      hasCommand: true,
      hasEnv: true,
      hasHeaders: false,
    } as const;
    const report = {
      reportId: id,
      sequence: 1,
      observedAt: '2026-12-07T10:00:00.000Z',
      expiresInSeconds: 600,
      entries: [entry],
    };
    expect(McpConfigReport.safeParse(report).success).toBe(true);
    expect(
      McpConfigReport.safeParse({ ...report, entries: [{ ...entry, command: 'npx x' }] }).success,
    ).toBe(false);
    expect(
      McpConfigReport.safeParse({
        ...report,
        entries: [{ ...entry, source: '/Users/me/.claude.json' }],
      }).success,
    ).toBe(false);
  });
});
