import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SKILL_RUNTIME,
  SKILL_SCHEMA,
  SkillImport,
  SkillInstall,
  SkillManifest,
  SkillPackage,
  SkillRevocationCreate,
  canonicalSkillJson,
} from './skill-versions.js';

const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;
const instructions = 'Write one note per criterion.';
const manifest = (over: Record<string, unknown> = {}) => ({
  schema: SKILL_SCHEMA,
  key: 'criteria-notes',
  name: 'Criteria notes',
  version: '1.0.0',
  description: 'One note per criterion.',
  publisher: { kind: 'company', name: 'Acme' },
  source: { kind: 'company', ref: null },
  requiredTools: ['task_details', 'mcp:docs:search', 'http:orders'],
  inputs: [{ name: 'task', description: 'The task' }],
  outputs: [{ name: 'notes', description: 'Notes' }],
  compatibility: { runtime: SKILL_RUNTIME },
  files: [
    {
      path: 'SKILL.md',
      kind: 'instructions',
      digest: sha(instructions),
      bytes: instructions.length,
    },
  ],
  ...over,
});

describe('skill manifest (ADR-0223)', () => {
  it('accepts one bounded package per source with matching publisher', () => {
    expect(SkillManifest.safeParse(manifest()).success).toBe(true);
    expect(
      SkillManifest.safeParse(
        manifest({
          publisher: { kind: 'thirdParty', name: 'Labs' },
          source: { kind: 'thirdParty', ref: 'https://example.test/s' },
        }),
      ).success,
    ).toBe(true);
    const pkg = { manifest: manifest(), files: [{ path: 'SKILL.md', content: instructions }] };
    expect(SkillPackage.safeParse(pkg).success).toBe(true);
    expect(SkillImport.safeParse({ source: 'company', package: pkg }).success).toBe(true);
    expect(SkillImport.safeParse({ source: 'builtin', key: 'criteria-check' }).success).toBe(true);
    expect(
      SkillInstall.safeParse({
        source: 'builtin',
        key: 'criteria-check',
        packageDigest: sha('x'),
        priorRevision: 0,
      }).success,
    ).toBe(true);
  });

  it('refuses executable entries, unknown keys, publisher claims and path escapes', () => {
    const bad = (over: Record<string, unknown>) => SkillManifest.safeParse(manifest(over)).success;
    expect(bad({ extra: 1 })).toBe(false);
    expect(bad({ version: '1.0' })).toBe(false);
    expect(bad({ publisher: { kind: 'platform', name: 'AI Company OS' } })).toBe(false);
    expect(
      bad({
        publisher: { kind: 'thirdParty', name: 'x' },
        source: { kind: 'thirdParty', ref: null },
      }),
    ).toBe(false);
    expect(
      bad({
        files: [{ path: 'run.sh', kind: 'executable', digest: sha('x'), bytes: 1 }],
      }),
    ).toBe(false);
    expect(
      bad({
        files: [{ path: '../SKILL.md', kind: 'instructions', digest: sha('x'), bytes: 1 }],
      }),
    ).toBe(false);
    expect(bad({ requiredTools: ['rm -rf'] })).toBe(false);
    expect(bad({ compatibility: { runtime: 'other/2' } })).toBe(false);
    expect(SkillImport.safeParse({ source: 'builtin', key: 'x', package: {} }).success).toBe(false);
    expect(
      SkillRevocationCreate.safeParse({
        versionId: '00000000-0000-4000-8000-000000000000',
        priorRevision: 0,
        reason: 'x',
      }).success,
    ).toBe(false);
  });

  it('canonical JSON sorts keys and drops whitespace, as the API digests it', () => {
    expect(canonicalSkillJson({ b: 1, a: [{ y: 'é', x: null }] })).toBe(
      '{"a":[{"x":null,"y":"é"}],"b":1}',
    );
    expect(canonicalSkillJson(manifest())).toBe(
      canonicalSkillJson(JSON.parse(JSON.stringify(manifest()))),
    );
  });
});
