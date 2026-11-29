import type { BlueprintPlanItem } from '@aicos/contracts';
import type { z } from 'zod';

type Item = z.infer<typeof BlueprintPlanItem>;
/** What the confirmation form carries of the previewed plan: kind, key, action, detail. */
export type PreviewedItem = [Item['kind'], string, Item['action'], string | null];

export const PLAN_KIND: Record<Item['kind'], string> = {
  department: 'Department',
  agent: 'AI employee',
  execution_policy: 'Execution policy',
  approval_policy: 'Approval policy',
  project: 'Project',
  requirement: 'Requirement',
  task: 'Task',
};
const ACTION_WORD: Record<Item['action'], string> = {
  create: 'Create',
  present: 'Present',
  kept: 'Kept',
  weakens: 'Weakens (left out)',
  conflict: 'Conflict',
};

/** The previewed plan, compact, for the apply form (ADR-0154). */
export const previewedOf = (items: Item[]): string =>
  JSON.stringify(items.map((i): PreviewedItem => [i.kind, i.key, i.action, i.detail]));

/** The previewed items the form sent back, or null when they cannot be read. */
export function parsePreviewed(raw: string): PreviewedItem[] | null {
  try {
    const v: unknown = JSON.parse(raw);
    if (
      Array.isArray(v) &&
      v.every(
        (x) =>
          Array.isArray(x) &&
          x.length === 4 &&
          typeof x[0] === 'string' &&
          x[0] in PLAN_KIND &&
          typeof x[1] === 'string' &&
          typeof x[2] === 'string' &&
          x[2] in ACTION_WORD &&
          (x[3] === null || typeof x[3] === 'string'),
      )
    )
      return v as PreviewedItem[];
  } catch {
    // Not JSON: compared as unknown below.
  }
  return null;
}

const say = (action: Item['action'], detail: string | null) =>
  detail ? `${ACTION_WORD[action]}: ${detail}` : ACTION_WORD[action];

/**
 * ADR-0154: how the refreshed plan differs from the one the founder previewed, one row per
 * changed item (labelled by kind and template key), in the refreshed plan's order and then the
 * items that left it. Values are plain text.
 */
export function planChanges(
  previewed: PreviewedItem[] | null,
  fresh: Item[],
): { label: string; value: string }[] {
  if (!previewed)
    return [{ label: 'Plan', value: 'The previewed plan could not be compared; review it below.' }];
  const before = new Map(previewed.map((p) => [`${p[0]}:${p[1]}`, p]));
  const rows: { label: string; value: string }[] = [];
  const seen = new Set<string>();
  for (const i of fresh) {
    const id = `${i.kind}:${i.key}`;
    seen.add(id);
    const was = before.get(id);
    const label = `${PLAN_KIND[i.kind]} ${i.key}`;
    if (!was) rows.push({ label, value: `New in the plan: ${say(i.action, i.detail)}` });
    else if (was[2] !== i.action || was[3] !== i.detail)
      rows.push({
        label,
        value: `Was ${say(was[2], was[3])}; now ${say(i.action, i.detail)}`,
      });
  }
  for (const [id, p] of before)
    if (!seen.has(id))
      rows.push({ label: `${PLAN_KIND[p[0]]} ${p[1]}`, value: 'No longer in the plan' });
  return rows.length
    ? rows
    : [
        {
          label: 'Plan',
          value:
            'The items are the same, but the confirmation was for another company, version or policy choice; confirm the plan below.',
        },
      ];
}
