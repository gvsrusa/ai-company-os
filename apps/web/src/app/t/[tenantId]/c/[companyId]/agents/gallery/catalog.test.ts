import { describe, expect, it } from 'vitest';
import {
  catalogCount,
  catalogFor,
  catalogGroups,
  catalogReason,
  catalogStatus,
  galleryHref,
  readQuery,
  type Catalog,
  type CatalogRole,
} from './model';

/** Cowork 23f: the gallery's canonical-role count and states, derived from the projection. */
const id = () => crypto.randomUUID();
const d = (c: string) => `sha256:${c.repeat(64)}`;
const blocker = (
  code: CatalogRole['qualification']['blockers'][number]['code'],
  detail: string,
) => ({
  code,
  detail,
});

const item = (over: Partial<CatalogRole> = {}): CatalogRole => ({
  id: 'excel-creator',
  name: 'Excel Creator',
  auditName: 'Excel Creator',
  family: 'spreadsheets',
  sortOrder: 30,
  upstream: {
    ruleFile: 'r.md',
    ruleDigest: d('1'),
    skills: ['officecli-xlsx'],
    agentRef: 'aionrs',
  },
  revision: null,
  local: null,
  workload: {
    id: 'w',
    task: 'Reconcile a workbook.',
    criterion: 'Totals match.',
    acceptedOutput: 'An .xlsx',
  },
  operations: [],
  qualification: {
    state: 'notQualified',
    evidence: null,
    blockers: [
      blocker('no_local_template', 'No local template revision is pinned.'),
      blocker('operation_not_qualified', 'Recalculate formulas: no evidence.'),
    ],
  },
  destination: {
    state: 'notInstallable',
    template: null,
    blockers: [blocker('no_local_template', 'No local template revision is pinned.')],
  },
  canHire: false,
  available: false,
  invalidators: [],
  ...over,
});

const catalog = (items: CatalogRole[], qualified = 0, available = 0): Catalog => ({
  companyId: id(),
  manifest: {
    id: 'cowork-roles',
    version: 1,
    recordedAt: '2026-12-08',
    owner: 'Cowork 23f',
    baseline: { product: 'AionUi', release: 'v2.2.2', commit: 'a'.repeat(40) },
    source: {
      repository: 'iOfficeAI/AionCore',
      path: 'assistants.json',
      commit: 'b'.repeat(40),
      committedAt: '2026-07-03',
      digest: d('2'),
      manifestVersion: '1.0.0',
      count: 21,
    },
    files: [],
  },
  totals: { roles: 21, qualified, available },
  canHire: true,
  items,
});

const template = (versionId: string) => ({
  blueprintId: id(),
  blueprintName: 'Office',
  versionId,
  versionNumber: 2,
  roleKey: 'agent:excel',
  existingAgentId: null,
});

describe('role gallery catalog model (23f)', () => {
  it('states the count from the projection, and unknown when the read failed', () => {
    expect(catalogCount(null, 'Acme')).toEqual({
      known: false,
      text: 'Availability unknown',
      detail: null,
    });
    const none = catalogCount(catalog([item()]), 'Acme');
    expect(none.text).toBe('0 of 21 available in Acme');
    expect(none.detail).toMatch(/None of the 21/);
    expect(catalogCount(catalog([item()], 3, 1), 'Acme').detail).toBe(
      '3 of 21 canonical roles passed their workload; 1 can be installed here now.',
    );
  });

  it('never words an unqualified role as ready, and names its precise blocker', () => {
    const r = item();
    expect(catalogStatus(r)).toEqual({ tone: 'idle', word: 'Not qualified' });
    expect(catalogReason(r)).toBe('Recalculate formulas: no evidence.');
    const only = item({
      qualification: {
        state: 'notQualified',
        evidence: null,
        blockers: [blocker('no_local_template', 'No local template revision is pinned.')],
      },
    });
    expect(catalogReason(only)).toBe('No local template revision is pinned.');
    const v = id();
    const stuck = item({
      qualification: { state: 'qualified', evidence: null, blockers: [] },
      destination: {
        state: 'notInstallable',
        template: template(v),
        blockers: [blocker('route_denied', 'No route is allowed.')],
      },
    });
    expect(catalogStatus(stuck).word).toBe('Qualified, can’t install here');
    expect(catalogReason(stuck)).toBe('No route is allowed.');
    const ready = item({
      qualification: { state: 'qualified', evidence: null, blockers: [] },
      destination: { state: 'installed', template: template(v), blockers: [] },
      available: true,
    });
    expect(catalogStatus(ready)).toEqual({ tone: 'ok', word: 'Available, hired here' });
    expect(catalogReason(ready)).toBeNull();
    expect(catalogFor(catalog([stuck, ready]), v, 'agent:excel')).toBe(stuck);
    expect(catalogFor(catalog([stuck]), id(), 'agent:excel')).toBeUndefined();
    expect(catalogFor(null, v, 'agent:excel')).toBeUndefined();
  });

  it('groups by family and searches names, ids and skills', () => {
    const c = catalog([
      item(),
      item({ id: 'beautiful-mermaid', name: 'Beautiful Mermaid', family: 'rendered artifacts' }),
    ]);
    expect(catalogGroups(c, undefined).map((g) => g.family)).toEqual([
      'spreadsheets',
      'rendered artifacts',
    ]);
    expect(catalogGroups(c, 'mermaid')[0]!.roles.map((r) => r.id)).toEqual(['beautiful-mermaid']);
    expect(catalogGroups(c, 'officecli-xlsx').flatMap((g) => g.roles)).toHaveLength(2);
    expect(catalogGroups(c, 'invoice')).toEqual([]);
  });

  it('reads and writes the catalog query', () => {
    expect(readQuery({ catalog: 'excel-creator' }).catalog).toBe('excel-creator');
    expect(readQuery({ catalog: 'Excel Creator' }).catalog).toBeUndefined();
    expect(readQuery({ catalog: ['a', 'b'] }).catalog).toBeUndefined();
    expect(galleryHref('t', 'c', { catalog: 'cowork' }, 'catalog-role')).toBe(
      '/t/t/c/c/agents/gallery?catalog=cowork#catalog-role',
    );
  });
});
