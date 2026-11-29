import type { z } from 'zod';
import type { RunBriefChange, RunBriefContent } from '@aicos/contracts';
import type { RunBriefSnapshot } from '@aicos/database';

type Brief = z.infer<typeof RunBriefContent>;
type Change = z.infer<typeof RunBriefChange>;

/** The stored snapshot (or `agent_run_brief` result) as the API contract shape. */
export const toBrief = (b: RunBriefSnapshot): Brief => ({
  title: b.title,
  description: b.description,
  acceptanceCriteria: [...b.acceptanceCriteria],
  trackerText: b.trackerText,
  requirements: b.requirements.map((r) => ({
    id: r.id,
    key: r.key,
    version: r.version,
    statement: r.statement,
  })),
});

/**
 * ADR-0107: how the task brief now differs from the one a run pinned, for review. A requirement
 * of the pinned brief that is no longer among the task's agreed links is `requirement_superseded`
 * when `statusOf` says it is superseded, otherwise `requirement_removed` (unlinked, or no longer
 * visible). Order: title, description, criteria, tracker text, then requirements as pinned, then
 * newly linked ones as they are now.
 */
export function briefChanges(
  pinned: Brief,
  current: Brief,
  statusOf: (requirementId: string) => string | undefined,
): Change[] {
  const out: Change[] = [];
  const plain = (kind: Change['kind']) => out.push({ kind, requirementId: null, key: null });
  if (pinned.title !== current.title) plain('title');
  if (pinned.description !== current.description) plain('description');
  if (
    pinned.acceptanceCriteria.length !== current.acceptanceCriteria.length ||
    pinned.acceptanceCriteria.some((c, i) => c !== current.acceptanceCriteria[i])
  )
    plain('acceptance_criteria');
  if (pinned.trackerText !== current.trackerText) plain('tracker_text');
  const now = new Map(current.requirements.map((r) => [r.id, r]));
  const before = new Set(pinned.requirements.map((r) => r.id));
  for (const r of pinned.requirements) {
    const cur = now.get(r.id);
    const kind: Change['kind'] | null = cur
      ? cur.statement !== r.statement
        ? 'requirement_changed'
        : null
      : statusOf(r.id) === 'superseded'
        ? 'requirement_superseded'
        : 'requirement_removed';
    if (kind) out.push({ kind, requirementId: r.id, key: r.key });
  }
  for (const r of current.requirements)
    if (!before.has(r.id)) out.push({ kind: 'requirement_added', requirementId: r.id, key: r.key });
  return out;
}
