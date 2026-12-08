import type {
  SkillActivationItem,
  SkillAssignment,
  SkillDiff,
  SkillSource,
} from '@aicos/contracts';
import type { z } from 'zod';

/**
 * Cowork 06 (ADR-0223): pure helpers for the skills catalog, the task's skill toggles and the
 * run's skill receipt. No I/O; the pages read, the actions write, these shape what is shown.
 */
type Source = z.infer<typeof SkillSource>;
type Assignment = z.infer<typeof SkillAssignment>;
type Diff = z.infer<typeof SkillDiff>;
type Item = z.infer<typeof SkillActivationItem>;

const KEY = /^[a-z][a-z0-9-]{1,62}$/;
const SOURCES: readonly Source[] = ['builtin', 'company', 'thirdParty'];

/** `?skill=` (the open skill), `?source=` (the filter). Anything else is ignored. */
export function readQuery(sp: Record<string, string | string[] | undefined>) {
  const skill = typeof sp.skill === 'string' && KEY.test(sp.skill) ? sp.skill : undefined;
  const source = SOURCES.find((s) => s === sp.source);
  return { skill, source };
}

export function skillsHref(
  tenantId: string,
  companyId: string,
  q: { skill?: string | undefined; source?: Source | undefined } = {},
  hash?: string,
) {
  const p = new URLSearchParams();
  if (q.source) p.set('source', q.source);
  if (q.skill) p.set('skill', q.skill);
  const s = p.toString();
  return `/t/${tenantId}/c/${companyId}/agents/skills${s ? `?${s}` : ''}${hash ? `#${hash}` : ''}`;
}

export const SOURCE_LABELS: Record<Source, string> = {
  builtin: 'Built-in',
  company: 'Company',
  thirdParty: 'Third-party',
};

/** Tool names as people read them; unknown names (connector tools) are shown as written. */
const TOOL_LABELS: Record<string, string> = {
  task_details: 'Read its task',
  workspace_read: 'Read repository files',
  workspace_write: 'Change repository files',
};
export const toolLabel = (t: string) => TOOL_LABELS[t] ?? t;
export const toolList = (ts: readonly string[]) =>
  ts.length === 0 ? 'none' : ts.map(toolLabel).join(', ');

/** One line per employee: whether it could use the version with the tools it has now. */
export function assignmentLine(a: Assignment) {
  if (a.agentStatus === 'retired') return 'Retired';
  if (a.canUse) return a.state === 'assigned' ? 'Assigned · can use it' : 'Has the tools it needs';
  return `Missing ${toolList(a.missingTools)}`;
}

/** Summary of an update's tool change, for the review dialog. */
export function diffSummary(d: Diff) {
  const parts = [];
  if (d.toolsAdded.length) parts.push(`adds ${toolList(d.toolsAdded)}`);
  if (d.toolsRemoved.length) parts.push(`drops ${toolList(d.toolsRemoved)}`);
  const files = d.filesAdded.length + d.filesRemoved.length + d.filesChanged.length;
  parts.push(files === 0 ? 'no file changes' : `${files} file${files === 1 ? '' : 's'} changed`);
  return `${d.versionFrom} → ${d.versionTo}: ${parts.join('; ')}`;
}

const REASONS: Record<NonNullable<Item['reason']>, string> = {
  excludedForTask: 'Excluded for this task',
  missingTools: 'Missing tools',
  revoked: 'Revoked',
};
/** Why a skill is (not) given to a run, in words. */
export function activationLine(i: Pick<Item, 'state' | 'reason' | 'missingTools'>) {
  if (i.state === 'active') return 'Given to the run';
  const why = i.reason ? REASONS[i.reason] : 'Not given';
  return i.reason === 'missingTools' ? `${why}: ${toolList(i.missingTools)}` : why;
}

/** Parse a pasted package: JSON with `manifest` and `files`, or an error sentence. */
export function parsePackage(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!raw.trim()) return { ok: false, error: 'Paste the package JSON.' };
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return { ok: false, error: 'The package must be a JSON object with manifest and files.' };
    return { ok: true, value };
  } catch {
    return { ok: false, error: 'That is not valid JSON.' };
  }
}
