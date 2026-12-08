import type { FileBatchProposedOperation } from '@aicos/contracts';

/**
 * ADR-0226: a proposed batch typed one operation per line —
 * `move docs/a.md -> archive/a.md`, `merge a.md, b.md -> all.md`, `delete docs/old.txt`.
 * ponytail: ` -> ` and `, ` are separators, so a path containing them cannot be typed here;
 * a structured editor can replace this when someone needs those names.
 */
export function parseBatchLines(
  input: string,
): { operations: FileBatchProposedOperation[] } | { error: string } {
  const operations: FileBatchProposedOperation[] = [];
  const lines = input
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const [n, line] of lines.entries()) {
    const [, verb, rest] = /^(move|merge|delete)\s+(.+)$/i.exec(line) ?? [];
    const where = `Line ${n + 1}`;
    if (!verb || !rest) return { error: `${where}: start with move, merge or delete.` };
    const kind = verb.toLowerCase() as FileBatchProposedOperation['kind'];
    const [from = '', to, ...extra] = rest.split(' -> ').map((s) => s.trim());
    if (extra.length) return { error: `${where}: use “->” once.` };
    const sources = from.split(', ').map((s) => s.trim());
    if (kind === 'delete') {
      if (to !== undefined || sources.length !== 1)
        return { error: `${where}: delete names one file and no destination.` };
      operations.push({ kind, sources });
    } else {
      if (!to) return { error: `${where}: name the destination after “->”.` };
      if (kind === 'move' && sources.length !== 1)
        return { error: `${where}: move names one source; use merge for several.` };
      operations.push({ kind, sources, destination: to });
    }
  }
  if (!operations.length) return { error: 'Add at least one operation.' };
  return { operations };
}
