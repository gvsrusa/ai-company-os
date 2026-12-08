import { describe, expect, it } from 'vitest';
import {
  importable,
  observationLine,
  provenanceRemedy,
  readRegistryQuery,
  registryHref,
  registryProblem,
  reputationLine,
} from './registry-model';

const D = `sha256:${'a'.repeat(64)}`;
const version = (over: object = {}) => ({
  version: '1.0.0',
  upstreamDigest: D,
  bytes: 10,
  tooLarge: false,
  publishedAt: null,
  yanked: false,
  localObservation: null,
  ...over,
});

describe('Cowork 25 registry model', () => {
  it('reads only well-formed registry query parameters', () => {
    expect(readRegistryQuery({ rq: ' pdf forms ', rpkg: 'pdf-forms' })).toEqual({
      rq: 'pdf forms',
      rpkg: 'pdf-forms',
    });
    expect(readRegistryQuery({ rq: 'x', rpkg: '../etc' })).toEqual({
      rq: undefined,
      rpkg: undefined,
    });
    expect(readRegistryQuery({ rq: ['a', 'b'], rpkg: 'a..b' })).toEqual({
      rq: undefined,
      rpkg: undefined,
    });
    expect(readRegistryQuery({ rq: 'pdf\nforms' }).rq).toBeUndefined();
  });

  it('links back to the registry section', () => {
    expect(registryHref('t', 'c', { rq: 'pdf forms', rpkg: 'pdf' })).toBe(
      '/t/t/c/c/agents/skills?rq=pdf+forms&rpkg=pdf#registry',
    );
  });

  it('names the source of a reputation, or says there is none', () => {
    expect(reputationLine({ state: 'unavailable' })).toMatch(/unavailable/);
    expect(
      reputationLine({
        state: 'available',
        value: 4.5,
        source: 'Stars',
        observedAt: '2026-12-01T00:00:00.000Z',
      }),
    ).toBe('4.5 from Stars, observed 2026-12-01. A claim, not an approval.');
  });

  it('blocks withdrawn and oversized versions', () => {
    expect(importable(version())).toEqual({ ok: true });
    expect(importable(version({ yanked: true }))).toMatchObject({ ok: false });
    expect(importable(version({ tooLarge: true }))).toMatchObject({ ok: false });
  });

  it('distinguishes changed upstream bytes, expired intakes and the unavailable registry', () => {
    expect(observationLine(version())).toBe('Not imported here yet.');
    expect(
      observationLine(version({ localObservation: { downloadDigest: D, upstreamChanged: true } })),
    ).toMatch(/Changed upstream/);
    expect(provenanceRemedy({ latestDigest: D, changed: true }, false)?.kind).toBe('changed');
    expect(provenanceRemedy({ latestDigest: D, changed: false }, true)?.kind).toBe('expired');
    expect(provenanceRemedy({ latestDigest: D, changed: false }, false)).toBeNull();
    expect(registryProblem('skill_registry_unavailable', 'x')).toMatch(/upload the package/);
    expect(registryProblem('conflict', 'Detail.')).toBe('Detail.');
  });
});
