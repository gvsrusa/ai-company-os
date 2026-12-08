import { describe, expect, it } from 'vitest';
import {
  SkillRegistryIntakeCreate,
  SkillRegistryPackageName,
  SkillRegistryReputation,
  SkillRegistrySearchQuery,
  SkillRegistryVersion,
} from './skill-registry.js';

const D = `sha256:${'a'.repeat(64)}`;

describe('Cowork 25 skill registry contracts', () => {
  it('accepts only bounded package locators', () => {
    expect(SkillRegistryPackageName.safeParse('pdf-tools').success).toBe(true);
    expect(SkillRegistryPackageName.safeParse('../etc').success).toBe(false);
    expect(SkillRegistryPackageName.safeParse('a..b').success).toBe(false);
    expect(SkillRegistryPackageName.safeParse('Scope/name').success).toBe(false);
  });

  it('binds an import to the reviewed digest, strictly', () => {
    expect(
      SkillRegistryIntakeCreate.safeParse({ package: 'pdf', version: '1.0.0', downloadDigest: D })
        .success,
    ).toBe(true);
    expect(
      SkillRegistryIntakeCreate.safeParse({ package: 'pdf', version: '1.0.0', downloadDigest: 'x' })
        .success,
    ).toBe(false);
    expect(
      SkillRegistryIntakeCreate.safeParse({
        package: 'pdf',
        version: '1.0.0',
        downloadDigest: D,
        tenantId: 'x',
      }).success,
    ).toBe(false);
  });

  it('shows unavailable reputation explicitly and requires a source when available', () => {
    expect(SkillRegistryReputation.parse({ state: 'unavailable' })).toEqual({
      state: 'unavailable',
    });
    expect(
      SkillRegistryReputation.safeParse({ state: 'available', value: 4, source: 'Stars' }).success,
    ).toBe(false);
    expect(
      SkillRegistryReputation.safeParse({
        state: 'available',
        value: 4,
        source: 'Stars',
        observedAt: '2026-12-01T00:00:00.000Z',
      }).success,
    ).toBe(true);
  });

  it('distinguishes the upstream claim from the local observation', () => {
    const v = SkillRegistryVersion.parse({
      version: '1.0.0',
      upstreamDigest: D,
      bytes: 10,
      tooLarge: false,
      publishedAt: null,
      yanked: false,
      localObservation: { downloadDigest: `sha256:${'b'.repeat(64)}`, upstreamChanged: true },
    });
    expect(v.localObservation?.upstreamChanged).toBe(true);
  });

  it('refuses control characters in search terms', () => {
    expect(SkillRegistrySearchQuery.safeParse({ q: 'pdf forms' }).success).toBe(true);
    expect(SkillRegistrySearchQuery.safeParse({ q: 'pdf\nforms' }).success).toBe(false);
    expect(SkillRegistrySearchQuery.safeParse({ q: 'p' }).success).toBe(false);
  });
});
