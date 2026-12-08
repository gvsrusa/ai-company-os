import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { SkillIntake } from './skill-intake.js';

/**
 * Cowork 25 — import a digest-pinned public skill through local review (ADR-0234). Search and
 * version listings come from an operator-approved, read-only registry; an import downloads one
 * listed version, verifies its bytes against the digest the registry lists (an upstream claim)
 * and the digest the person reviewed, computes the digest locally, and stages it as a 06b intake.
 * Installation is 06b's selection of the local normalized package digest. A registry publisher
 * name or reputation value is a claim with its source; it supplies no local approval. Until a
 * live registry is qualified, only a local stand-in is reachable.
 */
export const SKILL_REGISTRY_LIMITS = {
  /** Largest archive downloaded (the 06b intake input ceiling). */
  archiveBytes: 512 * 1024,
  results: 25,
  versions: 100,
} as const;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const SkillRegistryPackageName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/)
  .refine((s) => !s.includes('..'), 'No ".." in a package name');
export const SkillRegistryVersionName = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/);

/** The registry: identity, approved origin and qualification (`standIn` until qualified). */
export const SkillRegistryIdentity = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
    origin: z.string(),
    qualification: z.literal('standIn'),
  })
  .strict()
  .meta({ id: 'SkillRegistryIdentity' });

/** Reputation as the registry reports it, with its source and observation time, or explicitly
 *  unavailable. Never an approval. */
export const SkillRegistryReputation = z
  .discriminatedUnion('state', [
    z
      .object({
        state: z.literal('available'),
        value: z.number().min(0),
        source: z.string().min(1).max(120),
        observedAt: Timestamp,
      })
      .strict(),
    z.object({ state: z.literal('unavailable') }).strict(),
  ])
  .meta({ id: 'SkillRegistryReputation' });

export const SkillRegistrySearchQuery = z
  .object({
    q: z
      .string()
      .min(2)
      .max(100)
      // eslint-disable-next-line no-control-regex
      .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), 'No control characters'),
  })
  .strict();

export const SkillRegistrySearch = z
  .object({
    companyId: Uuid,
    registry: SkillRegistryIdentity,
    /** Exactly the terms that were sent. */
    query: z.string(),
    results: z.array(
      z
        .object({
          package: SkillRegistryPackageName,
          name: z.string(),
          description: z.string(),
          /** What the registry says about who published it (unverified). */
          publisherClaim: z.string(),
          latestVersion: SkillRegistryVersionName,
        })
        .strict(),
    ),
    /** Listings that were not well-formed skill packages (other kinds, malformed) or past the limit. */
    omitted: z.number().int().min(0),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SkillRegistrySearch' });

export const SkillRegistryVersionsQuery = z.object({ package: SkillRegistryPackageName }).strict();

export const SkillRegistryVersion = z
  .object({
    version: SkillRegistryVersionName,
    /** The digest the registry lists for the archive: an upstream claim, verified on import. */
    upstreamDigest: Digest,
    bytes: z.number().int().positive(),
    /** Larger than an intake accepts; it cannot be imported. */
    tooLarge: z.boolean(),
    publishedAt: Timestamp.nullable(),
    /** Withdrawn by the registry; it cannot be imported. */
    yanked: z.boolean(),
    /** The bytes most recently downloaded here for this version (computed locally), and whether
     *  the registry now lists other bytes. Null when never imported here. */
    localObservation: z
      .object({ downloadDigest: Digest, upstreamChanged: z.boolean() })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'SkillRegistryVersion' });

const Actor = z.object({ id: Uuid, you: z.boolean() }).strict();

export const SkillRegistryPackage = z
  .object({
    companyId: Uuid,
    registry: SkillRegistryIdentity,
    package: SkillRegistryPackageName,
    name: z.string(),
    description: z.string(),
    publisherClaim: z.string(),
    reputation: SkillRegistryReputation,
    versions: z.array(SkillRegistryVersion),
    omittedVersions: z.number().int().min(0),
    observedAt: Timestamp,
    /** Earlier imports of this package the reader may see (theirs, or all for owners/admins). */
    imports: z.array(
      z
        .object({
          intakeId: Uuid,
          itemId: Uuid,
          version: z.string(),
          downloadDigest: Digest,
          packageDigest: Digest.nullable(),
          observedAt: Timestamp,
          createdBy: Actor,
          discardAfter: Timestamp,
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'SkillRegistryPackage' });

export const SkillRegistryIntakeCreate = z
  .object({
    package: SkillRegistryPackageName,
    version: SkillRegistryVersionName,
    /** The upstream digest the person reviewed in the version listing. */
    downloadDigest: Digest,
  })
  .strict()
  .meta({ id: 'SkillRegistryIntakeCreate' });

/** Immutable registry provenance of one intake item. */
export const SkillRegistryProvenance = z
  .object({
    intakeId: Uuid,
    itemId: Uuid,
    registry: z.object({ id: z.string(), origin: z.string() }).strict(),
    package: z.string(),
    version: z.string(),
    publisherClaim: z.string(),
    /** What the registry listed (claim). */
    upstreamDigest: Digest,
    /** What was computed here over the downloaded bytes (equal to the claim, or nothing staged). */
    downloadDigest: Digest,
    downloadBytes: z.number().int().positive(),
    /** The local normalized package digest a selection names (null when rejected). */
    packageDigest: Digest.nullable(),
    publishedAt: Timestamp.nullable(),
    reputation: SkillRegistryReputation,
    observedAt: Timestamp,
    createdBy: Actor,
  })
  .strict()
  .meta({ id: 'SkillRegistryProvenance' });

export const SkillRegistryIntake = z
  .object({
    provenance: SkillRegistryProvenance,
    /** The bytes most recently observed for the version here; `changed` means this review no
     *  longer stands and installing it is refused. */
    upstream: z.object({ latestDigest: Digest.nullable(), changed: z.boolean() }).strict(),
    intake: SkillIntake,
  })
  .strict()
  .meta({ id: 'SkillRegistryIntake' });
