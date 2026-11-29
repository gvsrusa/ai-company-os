import type { z } from 'zod';
import type { BuildIdentity, RollbackTarget } from '@aicos/contracts';
import { shortDigest } from '@/components/catalog-bits';
import { sourceText } from '@/components/releases';

const utcMinute = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');

/**
 * Which recorded build an artifact came from (ADR-0087), as one line: two builds of one revision
 * can carry the same or different digests, so the build is named beside the digest.
 */
export const buildText = (b: z.infer<typeof BuildIdentity>) =>
  `${b.name ?? sourceText(b.source)}${b.runAttempt ? `, attempt ${b.runAttempt}` : ''}, build ${b.buildId.slice(0, 8)}`;

/** A rollback choice: revision, digest, build, and whether it is the live revision rebuilt. */
export const rollbackTargetText = (t: z.infer<typeof RollbackTarget>) =>
  `${t.revision.slice(0, 12)}${t.sameRevision ? ' (same revision, other artifact)' : ''}, ${shortDigest(t.artifactDigest)}, ${buildText(t.build)}, live from ${utcMinute(new Date(t.finishedAt))} UTC`;
