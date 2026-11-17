import { describe, expect, it } from 'vitest';
import { approvalPolicyWeakenings, executionPolicyWeakenings } from './blueprints.js';

const approval = { requiredApprovals: 1, approverRole: 'admin', expiresAfterHours: 72 };
const exec = {
  allowedTools: ['catalog_search', 'task_details'],
  allowedModelRoutes: ['ollama:qwen3:4b'],
  maxSteps: 8,
  maxToolCalls: 10,
  maxTotalTokens: 60_000,
  maxDurationSeconds: 600,
  maxCostMicros: 1_000_000,
};

describe('policy weakening (ORG-006)', () => {
  it('equal or stricter approval policies weaken nothing', () => {
    expect(approvalPolicyWeakenings(approval, approval)).toEqual([]);
    expect(
      approvalPolicyWeakenings(approval, {
        requiredApprovals: 2,
        approverRole: 'owner',
        expiresAfterHours: 24,
      }),
    ).toEqual([]);
  });
  it('names each weaker approval value', () => {
    expect(
      approvalPolicyWeakenings(approval, {
        requiredApprovals: 1,
        approverRole: 'member',
        expiresAfterHours: 200,
      }),
    ).toEqual(['approverRole admin → member', 'expiresAfterHours 72 → 200']);
    expect(
      approvalPolicyWeakenings(
        { ...approval, gatedEnvironments: ['staging', 'production'] },
        { ...approval, gatedEnvironments: ['production'] },
      ),
    ).toEqual(['gatedEnvironments no longer gate staging']);
  });
  it('more tools, routes or higher limits weaken the execution policy', () => {
    expect(
      executionPolicyWeakenings(exec, { ...exec, maxSteps: 4, allowedTools: ['catalog_search'] }),
    ).toEqual([]);
    expect(
      executionPolicyWeakenings(exec, {
        ...exec,
        allowedTools: [...exec.allowedTools, 'workspace_write'],
        allowedModelRoutes: ['ollama:qwen3:8b'],
        maxCostMicros: 2_000_000,
      }),
    ).toEqual([
      'allowedTools adds workspace_write',
      'allowedModelRoutes adds ollama:qwen3:8b',
      'maxCostMicros 1000000 → 2000000',
    ]);
  });
});
