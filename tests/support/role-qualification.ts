import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Cowork 23f fixtures: the shipped role catalog (`docs/design/cowork/manifests/`) with some roles
 * bound to local templates, operations qualified and evidence recorded, written to a temporary
 * directory the API reads through `AICOS_ROLE_MANIFEST_DIR` (honoured in test only).
 */
const DIR = new URL('../../docs/design/cowork/manifests/', import.meta.url);
type Json = Record<string, unknown>;
const read = (name: string) => JSON.parse(readFileSync(new URL(name, DIR), 'utf8')) as Json;

export const shipped = () => ({
  roles: read('roles.json') as Json & {
    source: { commit: string; digest: string; count: number };
    roles: (Json & { id: string; upstream: { ruleDigest: string }; operations: string[] })[];
  },
  toolsFormats: read('tools-formats.json') as Json & { entries: Json[] },
  providers: read('providers-harnesses-channels.json') as Json & {
    entries: (Json & { id: string })[];
  },
  evidence: read('role-evidence.json') as Json & { entries: Json[] },
});

export const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;

/** JSON with keys sorted at every level and no whitespace (the API's canonical form). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Json)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

export type Binding = {
  roleKey: string;
  rules: string;
  skills?: { key: string; digest: string }[];
};

/** The role revision the API computes for a binding. */
export function revisionOf(id: string, b: Binding) {
  const { roles } = shipped();
  const role = roles.roles.find((r) => r.id === id)!;
  const skills = (b.skills ?? []).map((s) => ({ key: s.key, digest: s.digest }));
  skills.sort((x, y) => (canonical(x) < canonical(y) ? -1 : 1));
  return sha(
    canonical({
      id,
      sourceCommit: roles.source.commit,
      sourceDigest: roles.source.digest,
      ruleDigest: role.upstream.ruleDigest,
      roleKey: b.roleKey,
      rulesDigest: sha(b.rules),
      skills,
    }),
  );
}

export type EvidenceSpec = {
  id: string;
  role: string;
  /** The revision exercised; defaults to the role's bound revision. */
  revision?: string;
  outcome?: 'passed' | 'failed';
  recordedAt?: string;
  reader?: 'passed' | 'failed' | 'notRequired';
  references?: Partial<Record<'taskId' | 'runId' | 'productionJobId' | 'readerReceiptId', string>>;
};

/** Write a catalog fixture and return its directory. */
export function writeCatalog(opts: {
  bind?: Record<string, Binding>;
  /** Qualify every operation (with fixture evidence) except those listed here. */
  qualifyOperations?: boolean;
  unqualified?: string[];
  evidence?: EvidenceSpec[];
}) {
  const c = shipped();
  const bind = opts.bind ?? {};
  for (const r of c.roles.roles) {
    const b = bind[r.id];
    r.local = b
      ? {
          roleKey: b.roleKey,
          rulesDigest: sha(b.rules),
          skills: (b.skills ?? []).map((s) => ({ key: s.key, digest: s.digest })),
        }
      : null;
  }
  const ops = (m: Json & { entries: Json[] }) => ({
    ...m,
    entries: m.entries.map((e) => {
      if (opts.qualifyOperations && !(opts.unqualified ?? []).includes(e.id as string)) {
        return {
          ...e,
          status: 'qualified',
          blocker: null,
          evidence: { fixture: 'cowork-role-qualification' },
        };
      }
      if (e.status === 'qualified') {
        return {
          id: e.id,
          label: e.label,
          ownerSlice: e.ownerSlice,
          status: 'notQualified',
          blocker: e.blocker ?? 'Fixture operation is not qualified.',
          evidence: null,
        };
      }
      return e;
    }),
  });
  const evidence = {
    ...c.evidence,
    entries: (opts.evidence ?? []).map((e) => ({
      id: e.id,
      role: e.role,
      revision: e.revision ?? revisionOf(e.role, bind[e.role]!),
      outcome: e.outcome ?? 'passed',
      recordedAt: e.recordedAt ?? '2026-12-08',
      owner: 'Cowork 23f test',
      environment: 'test host, scripted model',
      outputDigest: sha(`output of ${e.id}`),
      reader: {
        name: 'Fixture reader',
        version: '1.0',
        outcome: e.reader ?? 'passed',
        observed: null,
      },
      references: {
        taskId: e.references?.taskId ?? null,
        runId: e.references?.runId ?? null,
        productionJobId: e.references?.productionJobId ?? null,
        readerReceiptId: e.references?.readerReceiptId ?? null,
      },
    })),
  };
  const dir = mkdtempSync(join(tmpdir(), 'aicos-roles-'));
  writeFileSync(join(dir, 'roles.json'), JSON.stringify(c.roles));
  writeFileSync(join(dir, 'tools-formats.json'), JSON.stringify(ops(c.toolsFormats)));
  writeFileSync(join(dir, 'providers-harnesses-channels.json'), JSON.stringify(ops(c.providers)));
  writeFileSync(join(dir, 'role-evidence.json'), JSON.stringify(evidence));
  return dir;
}
