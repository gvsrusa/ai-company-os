import type {
  SkillRegistryIntake,
  SkillRegistryReputation,
  SkillRegistryVersion,
} from '@aicos/contracts';
import type { z } from 'zod';

/**
 * Cowork 25 (ADR-0234): pure helpers for the public registry search, version selection and
 * provenance review. No I/O.
 */
type Reputation = z.infer<typeof SkillRegistryReputation>;
type Version = z.infer<typeof SkillRegistryVersion>;
type Upstream = z.infer<typeof SkillRegistryIntake>['upstream'];

const PACKAGE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** `?rq=` (registry search terms) and `?rpkg=` (one registry package). Malformed is ignored. */
export function readRegistryQuery(sp: Record<string, string | string[] | undefined>) {
  const one = (k: string) => (typeof sp[k] === 'string' ? (sp[k] as string) : undefined);
  const rq = one('rq')?.trim();
  const rpkg = one('rpkg');
  return {
    rq: rq && rq.length >= 2 && rq.length <= 100 && !CONTROL.test(rq) ? rq : undefined,
    rpkg: rpkg && PACKAGE.test(rpkg) && !rpkg.includes('..') ? rpkg : undefined,
  };
}

export function registryHref(
  tenantId: string,
  companyId: string,
  q: { rq?: string | undefined; rpkg?: string | undefined },
  hash = 'registry',
) {
  const p = new URLSearchParams();
  if (q.rq) p.set('rq', q.rq);
  if (q.rpkg) p.set('rpkg', q.rpkg);
  const s = p.toString();
  return `/t/${tenantId}/c/${companyId}/agents/skills${s ? `?${s}` : ''}#${hash}`;
}

/** Reputation as a sentence that always says where it came from, or that there is none. */
export function reputationLine(r: Reputation) {
  if (r.state === 'unavailable') return 'Reputation unavailable: the registry reports none.';
  return `${r.value} from ${r.source}, observed ${r.observedAt.slice(0, 10)}. A claim, not an approval.`;
}

/** Whether a listed version can be imported for review, and if not, why. */
export function importable(v: Version): { ok: true } | { ok: false; why: string } {
  if (v.yanked) return { ok: false, why: 'Withdrawn by the registry' };
  if (v.tooLarge) return { ok: false, why: 'Larger than an import accepts' };
  return { ok: true };
}

/** What a version's local observation means for the person. */
export function observationLine(v: Version) {
  if (!v.localObservation) return 'Not imported here yet.';
  return v.localObservation.upstreamChanged
    ? 'Changed upstream: the registry now lists other bytes than were imported here. Import it again to review them.'
    : 'Imported here with these bytes.';
}

/** The remedy for a staged registry review, by state: changed upstream, expired or none. */
export function provenanceRemedy(
  upstream: Upstream,
  disposed: boolean,
): { kind: 'changed' | 'expired'; text: string } | null {
  if (upstream.changed)
    return {
      kind: 'changed',
      text: 'The registry has since served other bytes for this version. This review no longer stands and cannot be installed. Import the version again and review the new bytes.',
    };
  if (disposed)
    return {
      kind: 'expired',
      text: 'The downloaded bytes were removed after 24 hours. Import the version again from the registry to review it.',
    };
  return null;
}

/** The registry's problem codes as what the person can do next. */
export function registryProblem(code: string | undefined, detail: string) {
  switch (code) {
    case 'skill_registry_unavailable':
      return 'The public skill registry is not available here right now. Nothing was sent. Try again later, or upload the package instead.';
    case 'skill_upstream_changed':
      return `${detail} The page now shows the current listing.`;
    default:
      return detail;
  }
}
