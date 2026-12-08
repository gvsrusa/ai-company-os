import { describe, expect, it } from 'vitest';
import { RoleQualification, RoleQualificationList } from './index.js';

const id = () => crypto.randomUUID();
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const commit = 'a'.repeat(40);

const role = {
  id: 'excel-creator',
  name: 'Excel Creator',
  auditName: 'Excel Creator',
  family: 'spreadsheets',
  sortOrder: 30,
  upstream: {
    ruleFile: 'rules/excel-creator.en-US.md',
    ruleDigest: digest('1'),
    skills: ['officecli-xlsx'],
    agentRef: 'aionrs',
  },
  revision: null,
  local: null,
  workload: {
    id: 'xlsx.clean-reconcile',
    task: 'Clean a workbook.',
    criterion: 'Totals reconcile.',
    acceptedOutput: 'An editable .xlsx',
  },
  operations: [
    {
      id: 'formats:xlsx.edit-reopen',
      label: 'Write and reopen',
      ownerSlice: '23a',
      status: 'notQualified',
      blocker: 'No evidence.',
    },
  ],
  qualification: {
    state: 'notQualified',
    evidence: null,
    blockers: [{ code: 'no_local_template', detail: 'No local template.' }],
  },
  destination: {
    state: 'notInstallable',
    template: null,
    blockers: [{ code: 'no_local_template', detail: 'No local template.' }],
  },
  canHire: false,
  available: false,
  invalidators: ['A different rules digest'],
};

const list = {
  companyId: id(),
  manifest: {
    id: 'cowork-roles',
    version: 1,
    recordedAt: '2026-12-08',
    owner: 'Cowork 23f',
    baseline: { product: 'AionUi', release: 'v2.2.2', commit },
    source: {
      repository: 'iOfficeAI/AionCore',
      path: 'assistants.json',
      commit,
      committedAt: '2026-07-03',
      digest: digest('2'),
      manifestVersion: '1.0.0',
      count: 21,
    },
    files: [
      { id: 'cowork-tools-formats', version: 1, recordedAt: '2026-12-08', note: null },
      { id: 'cowork-role-evidence', version: 1, recordedAt: '2026-12-08', note: 'None yet.' },
    ],
  },
  totals: { roles: 1, qualified: 0, available: 0 },
  canHire: true,
  items: [role],
};

describe('Cowork 23f role qualification contracts', () => {
  it('accepts an unqualified, unbound role and the list', () => {
    expect(RoleQualification.parse(role)).toEqual(role);
    expect(RoleQualificationList.parse(list)).toEqual(list);
  });

  it('accepts a qualified, installed revision with scoped evidence', () => {
    const qualified = {
      ...role,
      revision: digest('3'),
      local: { roleKey: 'agent:excel', rulesDigest: digest('4'), skills: [] },
      qualification: {
        state: 'qualified',
        evidence: {
          id: 'e1',
          outcome: 'passed',
          recordedAt: '2026-12-08',
          owner: 'ops',
          environment: 'host',
          outputDigest: digest('5'),
          reader: { name: 'LibreOffice', version: '24.8', outcome: 'passed', observed: null },
          references: { taskId: id(), runId: null, productionJobId: null, readerReceiptId: null },
          referencesWithheld: true,
        },
        blockers: [],
      },
      destination: {
        state: 'installed',
        template: {
          blueprintId: id(),
          blueprintName: 'Office',
          versionId: id(),
          versionNumber: 2,
          roleKey: 'agent:excel',
          existingAgentId: id(),
        },
        blockers: [],
      },
      available: true,
    };
    expect(RoleQualification.parse(qualified)).toEqual(qualified);
  });

  it('is strict', () => {
    expect(RoleQualification.safeParse({ ...role, tenantId: id() }).success).toBe(false);
    expect(
      RoleQualification.safeParse({
        ...role,
        qualification: { ...role.qualification, state: 'ready' },
      }).success,
    ).toBe(false);
    expect(
      RoleQualification.safeParse({
        ...role,
        destination: {
          ...role.destination,
          blockers: [{ code: 'made_up', detail: 'x' }],
        },
      }).success,
    ).toBe(false);
    expect(RoleQualification.safeParse({ ...role, revision: 'r1' }).success).toBe(false);
    expect(
      RoleQualificationList.safeParse({ ...list, totals: { ...list.totals, unknown: 1 } }).success,
    ).toBe(false);
    expect(
      RoleQualificationList.safeParse({ ...list, manifest: { ...list.manifest, id: 'other' } })
        .success,
    ).toBe(false);
  });
});
