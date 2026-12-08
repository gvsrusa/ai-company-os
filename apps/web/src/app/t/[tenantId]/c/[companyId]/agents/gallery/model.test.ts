import { describe, expect, it } from 'vitest';
import { RoleHirePreview } from '@aicos/contracts';
import {
  changes,
  confirmedOmissions,
  filterRoles,
  galleryHref,
  policyDenials,
  previewStatus,
  readQuery,
  roleLine,
  type RoleRow,
} from './model';

const id = () => crypto.randomUUID();
const digest = `sha256:${'b'.repeat(64)}`;
const role = (over: Partial<RoleRow['role']> = {}): RoleRow['role'] => ({
  key: 'agent:reviewer',
  slug: 'reviewer',
  name: 'Reviewer',
  roleTitle: 'Independent reviewer',
  instructions: 'Read the task.',
  allowedTools: ['task_details'],
  modelRoutes: ['ollama:qwen3:4b'],
  designRole: 'none',
  departmentKey: null,
  reportsToKey: null,
  ...over,
});
const row = (blueprintName: string, r = role()): RoleRow => ({
  blueprintId: blueprintName === 'Review team' ? 'b1' : 'b2',
  blueprintName,
  versionId: id(),
  versionNumber: 1,
  role: r,
});
const preview = (over: Record<string, unknown> = {}) =>
  RoleHirePreview.parse({
    companyId: id(),
    blueprintId: id(),
    blueprintName: 'Review team',
    versionId: id(),
    versionNumber: 2,
    sourceDigest: digest,
    role: role({ modelRoutes: ['test:scripted'], allowedTools: ['task_details', 'run_tests'] }),
    instructionsDigest: digest,
    dependencies: [
      {
        kind: 'manager',
        key: 'agent:lead',
        sourceName: 'Lead',
        state: 'omitted',
        target: null,
        detail: 'Hired without a manager.',
      },
    ],
    tools: {
      requested: ['task_details', 'run_tests'],
      effective: ['task_details'],
      denied: ['run_tests'],
    },
    routes: { requested: ['test:scripted'], effective: [], denied: ['test:scripted'] },
    policy: { version: 0, isDefault: true, routing: 'ordered' },
    routeAllowed: false,
    disposition: 'ready',
    existingAgentId: null,
    conflicts: [],
    canHire: true,
    qualification: 'not_qualified',
    basis: null,
    ...over,
  });

describe('role gallery model', () => {
  it('reads only well-formed query values', () => {
    const v = id();
    expect(readQuery({ q: '  review ', v, role: 'agent:reviewer', source: 'x' })).toEqual({
      q: 'review',
      version: v,
      role: 'agent:reviewer',
      source: undefined,
    });
    expect(readQuery({ q: ['a', 'b'], v: 'nope', role: 'Reviewer' })).toEqual({
      q: undefined,
      version: undefined,
      role: undefined,
      source: undefined,
    });
    expect(galleryHref('t', 'c', { q: 'a b', version: v, role: 'agent:x' }, 'role')).toBe(
      `/t/t/c/c/agents/gallery?q=a+b&v=${v}&role=agent%3Ax#role`,
    );
    expect(galleryHref('t', 'c')).toBe('/t/t/c/c/agents/gallery');
  });

  it('searches by name, tool label, route and source; filters by source', () => {
    const rows = [
      row('Review team'),
      row(
        'Delivery',
        role({
          key: 'agent:eng',
          slug: 'eng',
          name: 'Engineer',
          roleTitle: 'Engineer',
          allowedTools: ['run_tests'],
        }),
      ),
    ];
    expect(filterRoles(rows, undefined, undefined)).toHaveLength(2);
    expect(filterRoles(rows, 'isolated sandbox', undefined).map((r) => r.role.name)).toEqual([
      'Engineer',
    ]);
    expect(filterRoles(rows, 'review', undefined).map((r) => r.role.name)).toEqual(['Reviewer']);
    expect(filterRoles(rows, 'qwen3', 'b2').map((r) => r.role.name)).toEqual(['Engineer']);
    expect(filterRoles(rows, 'invoice', undefined)).toEqual([]);
    expect(roleLine(role({ allowedTools: [] }))).toBe('Independent reviewer, no tools');
  });

  it('describes the verdict and what hiring changes', () => {
    expect(previewStatus(preview())).toEqual({ tone: 'idle', word: 'Can be hired' });
    expect(previewStatus(preview({ disposition: 'blocked' })).tone).toBe('fail');
    expect(previewStatus(preview({ disposition: 'alreadyInstalled' })).word).toBe(
      'Already hired here',
    );
    const rows = changes(preview(), 'Acme');
    expect(rows.find((r) => r.label === 'Employees')!.value).toBe('Adds 1 from revision 2');
    expect(rows.find((r) => r.label === 'Relationships')!.value).toBe('Without its manager (Lead)');
    for (const label of ['Budget', 'Connectors', 'Approvals', 'Execution policy'])
      expect(rows.find((r) => r.label === label)!.value).toMatch(/^No change/);
    expect(policyDenials(preview())).toEqual([
      'Its first model route, test:scripted, is not allowed by the execution policy (ordered routing), so it cannot plan or run until the policy or its routes change.',
      'Run tests in the isolated sandbox: requested, but not allowed by the execution policy.',
    ]);
    expect(
      policyDenials(
        preview({ routeAllowed: true, tools: { requested: [], effective: [], denied: [] } }),
      ),
    ).toEqual([]);
  });

  it('collects only the confirmed omissions', () => {
    const fd = new FormData();
    fd.set('omit-manager', 'true');
    fd.set('omit-budget', 'true');
    expect(confirmedOmissions(fd)).toEqual(['manager']);
  });
});
