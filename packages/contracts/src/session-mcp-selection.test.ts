import { describe, expect, it } from 'vitest';
import {
  SESSION_MCP_EXCLUSIONS,
  SessionMcpCleanupRequest,
  SessionMcpSelectionUpdate,
  type SessionMcpSelectionView,
  exclusionText,
  previewEffective,
} from './session-mcp-selection.js';

const digest = `sha256:${'a'.repeat(64)}`;
const basis = { agentVersion: 2, policyVersion: 3, discoveryDigest: digest };
const uuid = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const tool = (name: string, exclusion: string | null, granted = true) => ({
  toolId: `mcp:docs:${name}`,
  name,
  description: null,
  risk: 'read' as const,
  granted,
  selected: exclusion !== 'deselected',
  effective: exclusion === null,
  exclusion,
});

describe('session MCP selection contracts (07d)', () => {
  it('accepts a narrowing selection, including an explicit empty one', () => {
    expect(
      SessionMcpSelectionUpdate.parse({ mode: 'explicit', tools: ['mcp:docs:search'], basis }),
    ).toMatchObject({ mode: 'explicit' });
    expect(SessionMcpSelectionUpdate.parse({ mode: 'explicit', tools: [], basis }).tools).toEqual(
      [],
    );
    expect(SessionMcpSelectionUpdate.parse({ mode: 'inherited', tools: [], basis }).mode).toBe(
      'inherited',
    );
  });

  it('refuses unknown keys, foreign identities, duplicates and tools under inherited', () => {
    for (const bad of [
      { mode: 'explicit', tools: [], basis, tenantId: uuid },
      { mode: 'explicit', tools: ['task_details'], basis },
      { mode: 'explicit', tools: ['mcp:docs:a', 'mcp:docs:a'], basis },
      { mode: 'inherited', tools: ['mcp:docs:a'], basis },
      { mode: 'explicit', tools: [], basis: { ...basis, discoveryDigest: 'x' } },
      { mode: 'explicit', tools: [], basis: { ...basis, extra: 1 } },
      { mode: 'explicit', tools: Array.from({ length: 31 }, (_, i) => `mcp:docs:t${i}`), basis },
    ])
      expect(SessionMcpSelectionUpdate.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(SessionMcpCleanupRequest.safeParse({ endedBy: uuid }).success).toBe(false);
  });

  it('previews the effective set the server would resolve', () => {
    const view = {
      servers: [
        {
          tools: [
            tool('search', null),
            tool('fetch', 'deselected'),
            tool('drop', 'policy_denies'),
            tool('ungranted', 'not_granted', false),
          ],
        },
      ],
    } as unknown as SessionMcpSelectionView;
    expect(previewEffective(view, 'inherited', [])).toEqual(['mcp:docs:fetch', 'mcp:docs:search']);
    expect(previewEffective(view, 'explicit', ['mcp:docs:fetch', 'mcp:docs:drop'])).toEqual([
      'mcp:docs:fetch',
    ]);
    expect(previewEffective(view, 'explicit', [])).toEqual([]);
  });

  it('explains every exclusion in one sentence', () => {
    for (const e of SESSION_MCP_EXCLUSIONS) expect(exclusionText(e)).toMatch(/\.$/);
  });
});
