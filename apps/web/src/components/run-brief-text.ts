import type { z } from 'zod';
import type { RunBriefChange } from '@aicos/contracts';

type Change = z.infer<typeof RunBriefChange>;

/**
 * ADR-0107: the differences between a run's pinned brief and the task now, as one phrase list
 * ("the acceptance criteria were edited; REQ-3 was superseded"). Empty when nothing changed.
 */
export function briefChangeText(changes: readonly Change[]): string {
  const req = (c: Change) => c.key ?? 'a requirement';
  return changes
    .map((c) => {
      switch (c.kind) {
        case 'title':
          return 'the title was edited';
        case 'description':
          return 'the description was edited';
        case 'acceptance_criteria':
          return 'the acceptance criteria were edited';
        case 'tracker_text':
          return 'where the title and description came from changed';
        case 'requirement_added':
          return `${req(c)} was linked`;
        case 'requirement_removed':
          return `${req(c)} is no longer linked as agreed`;
        case 'requirement_superseded':
          return `${req(c)} was superseded`;
        case 'requirement_changed':
          return `${req(c)} changed`;
      }
    })
    .join('; ');
}
