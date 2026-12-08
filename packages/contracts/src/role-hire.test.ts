import { describe, expect, it } from 'vitest';
import {
  RoleHireBasis,
  RoleHireCreate,
  RoleHirePreview,
  RoleHirePreviewQuery,
  RoleHireReceipt,
} from './index.js';

const id = () => crypto.randomUUID();
const at = '2026-12-07T10:00:00.000Z';
const digest = `sha256:${'a'.repeat(64)}`;
const versionId = id();
const basis = {
  versionId,
  roleKey: 'agent:reviewer',
  sourceDigest: digest,
  policyVersion: 0,
  departmentId: null,
  managerId: id(),
  token: 't.s',
};
const role = {
  key: 'agent:reviewer',
  slug: 'reviewer',
  name: 'Reviewer',
  roleTitle: 'Independent reviewer',
  instructions: 'Read the task, then write a review note.',
  allowedTools: ['task_details'],
  modelRoutes: ['ollama:qwen3:4b'],
  designRole: 'none',
  departmentKey: 'department:eng',
  reportsToKey: 'agent:lead',
};
const agent = {
  id: id(),
  companyId: id(),
  departmentId: null,
  reportsToAgentId: null,
  slug: 'reviewer',
  name: 'Reviewer',
  roleTitle: 'Independent reviewer',
  instructions: 'Read the task, then write a review note.',
  instructionsDigest: digest,
  allowedTools: ['task_details'],
  modelRoute: 'ollama:qwen3:4b',
  modelRoutes: ['ollama:qwen3:4b'],
  workerPoolId: null,
  designRole: 'none',
  status: 'active',
  version: 1,
  createdAt: at,
};

describe('Cowork 05 role hire contracts (ADR-0218)', () => {
  it('previews one role strictly', () => {
    expect(RoleHirePreviewQuery.parse({ versionId, roleKey: 'agent:reviewer' })).toBeTruthy();
    for (const bad of [
      { versionId, roleKey: 'Reviewer' },
      { versionId: 'x', roleKey: 'agent:reviewer' },
      { versionId, roleKey: 'agent:reviewer', companyId: id() },
    ])
      expect(RoleHirePreviewQuery.safeParse(bad).success).toBe(false);
    const preview = {
      companyId: id(),
      blueprintId: id(),
      blueprintName: 'Starter',
      versionId,
      versionNumber: 2,
      sourceDigest: digest,
      role,
      instructionsDigest: digest,
      dependencies: [
        {
          kind: 'department',
          key: 'department:eng',
          sourceName: 'Engineering',
          state: 'resolved',
          target: { id: id(), name: 'Engineering', matchedBy: 'slug' },
          detail: 'Resolves.',
        },
        {
          kind: 'manager',
          key: 'agent:lead',
          sourceName: 'Lead',
          state: 'omitted',
          target: null,
          detail: 'Hired without a manager.',
        },
      ],
      tools: { requested: ['task_details'], effective: ['task_details'], denied: [] },
      routes: { requested: ['ollama:qwen3:4b'], effective: [], denied: ['ollama:qwen3:4b'] },
      policy: { version: 0, isDefault: true, routing: 'ordered' },
      routeAllowed: false,
      disposition: 'ready',
      existingAgentId: null,
      conflicts: [],
      canHire: true,
      qualification: 'not_qualified',
      basis,
    };
    expect(RoleHirePreview.parse(preview)).toEqual(preview);
    // No qualification claim and no unknown field is accepted.
    expect(RoleHirePreview.safeParse({ ...preview, qualification: 'qualified' }).success).toBe(
      false,
    );
    expect(RoleHirePreview.safeParse({ ...preview, skills: [] }).success).toBe(false);
  });

  it('hires against a signed basis and defaults confirmations', () => {
    const parsed = RoleHireCreate.parse({ versionId, roleKey: 'agent:reviewer', basis });
    expect(parsed.confirmOmitted).toEqual([]);
    for (const bad of [
      { versionId, roleKey: 'agent:reviewer' },
      { versionId, roleKey: 'agent:reviewer', basis, confirmOmitted: ['budget'] },
      { versionId, roleKey: 'agent:reviewer', basis: { ...basis, token: '' } },
      { versionId, roleKey: 'agent:reviewer', basis: { ...basis, policyVersion: -1 } },
      { versionId, roleKey: 'agent:reviewer', basis: { ...basis, extra: 1 } },
      { versionId, roleKey: 'agent:reviewer', basis, name: 'Override' },
    ])
      expect(RoleHireCreate.safeParse(bad).success).toBe(false);
    expect(RoleHireBasis.safeParse({ ...basis, sourceDigest: 'sha256:x' }).success).toBe(false);
  });

  it('returns a receipt with its origin', () => {
    const receipt = {
      receiptId: id(),
      companyId: agent.companyId,
      agentId: agent.id,
      versionId,
      roleKey: 'agent:reviewer',
      sourceDigest: digest,
      disposition: 'created',
      origin: 'roleHire',
      hiredBy: id(),
      hiredAt: at,
      agent,
    };
    expect(RoleHireReceipt.parse(receipt)).toEqual(receipt);
    expect(
      RoleHireReceipt.parse({
        ...receipt,
        receiptId: null,
        hiredBy: null,
        hiredAt: null,
        disposition: 'alreadyInstalled',
        origin: 'blueprintApply',
      }).origin,
    ).toBe('blueprintApply');
    expect(RoleHireReceipt.safeParse({ ...receipt, disposition: 'replaced' }).success).toBe(false);
  });
});
