import type { SkillIntakeIssue, SkillIntakeItem } from '@aicos/contracts';
import type { z } from 'zod';

/**
 * Cowork 06b (ADR-0223 addendum): pure helpers for package intake, the inert file browser and
 * the batch-revoke review. No I/O.
 */
type Item = z.infer<typeof SkillIntakeItem>;
type Issue = z.infer<typeof SkillIntakeIssue>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PATH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,599}$/;

/** `?intake=` (an intake), `?item=` (its open candidate), `?revoke=` (ids, comma separated),
 *  `?version=` + `?path=` (one exact file). Anything malformed is ignored. */
export function readIntakeQuery(sp: Record<string, string | string[] | undefined>) {
  const one = (k: string) => (typeof sp[k] === 'string' ? (sp[k] as string) : undefined);
  const uuid = (k: string) => {
    const v = one(k)?.toLowerCase();
    return v && UUID.test(v) ? v : undefined;
  };
  const revokeRaw = sp.revoke;
  const revoke = [
    ...new Set(
      (Array.isArray(revokeRaw) ? revokeRaw : revokeRaw ? revokeRaw.split(',') : [])
        .map((v) => v.toLowerCase())
        .filter((v) => UUID.test(v)),
    ),
  ].slice(0, 50);
  const path = one('path');
  return {
    intake: uuid('intake'),
    item: uuid('item'),
    revoke,
    version: uuid('version'),
    path: path && PATH.test(path) && !path.split('/').includes('..') ? path : undefined,
  };
}

export function intakeHref(
  tenantId: string,
  companyId: string,
  q: { intake?: string; item?: string; revoke?: string[]; version?: string; path?: string },
  hash?: string,
) {
  const p = new URLSearchParams();
  if (q.intake) p.set('intake', q.intake);
  if (q.item) p.set('item', q.item);
  if (q.revoke?.length) p.set('revoke', q.revoke.join(','));
  if (q.version) p.set('version', q.version);
  if (q.path) p.set('path', q.path);
  const s = p.toString();
  return `/t/${tenantId}/c/${companyId}/agents/skills${s ? `?${s}` : ''}${hash ? `#${hash}` : ''}`;
}

/** What a person can upload (the dialog's choices). */
export const SOURCE_KIND_LABELS = {
  folder: 'One package folder',
  parent: 'A folder of several packages',
  zip: 'A ZIP archive',
  skillMd: 'One SKILL.md file',
} as const;
/** Every intake source as shown on an intake, including Cowork 25 registry imports. */
export const INTAKE_SOURCE_LABELS = {
  ...SOURCE_KIND_LABELS,
  registry: 'Public registry import',
} as const;

const ISSUE_LABELS: Record<Issue['code'], string> = {
  traversal: 'Leaves its folder',
  link: 'Link',
  specialFile: 'Special file',
  executable: 'Program or executable',
  duplicatePath: 'Duplicate path',
  notText: 'Not text',
  invalidPath: 'Path not allowed',
  fileTooLarge: 'File too large',
  tooManyFiles: 'Too many files',
  packageTooLarge: 'Package too large',
  missingInstructions: 'No SKILL.md',
  metadata: 'Front matter',
  verification: 'Verification failed',
};
/** One issue as a sentence: what, where and why. */
export function issueLine(i: Issue) {
  return `${ISSUE_LABELS[i.code]}${i.path ? ` — ${i.path}` : ''}: ${i.message}`;
}

/** The candidate's name for people: its folder, or the upload itself. */
export const itemLabel = (i: Pick<Item, 'root' | 'name' | 'key'>) =>
  i.name ?? (i.root ? i.root : (i.key ?? 'The upload'));

/** Whether a candidate can still be selected, and if not, why. */
export function selectable(i: Item): { ok: true } | { ok: false; why: string } {
  if (i.disposition === 'rejected') return { ok: false, why: 'Rejected at intake' };
  if (i.selection) return { ok: false, why: 'Already installed from this upload' };
  if (i.disposed) return { ok: false, why: 'Its staged bytes were removed after 24 hours' };
  if (i.existingVersion?.revoked) return { ok: false, why: 'This version was revoked' };
  if (i.existingVersion && !i.existingVersion.sameBytes)
    return { ok: false, why: 'This version number is taken by other bytes' };
  return { ok: true };
}

export const bytesLabel = (n: number) =>
  n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KiB`;
