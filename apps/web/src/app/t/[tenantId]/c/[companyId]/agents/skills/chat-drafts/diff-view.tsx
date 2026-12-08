import { lineDiff } from './model';

const MARK = { add: '+', remove: '−', context: ' ' } as const;
const SR = { add: 'Added', remove: 'Removed', context: 'Unchanged' } as const;
const ROW = { add: 'bg-success/10', remove: 'bg-destructive/10', context: '' } as const;

/**
 * Installed versus proposed text of one skill file. File text is untrusted: rendered as React
 * text, never markup. Colour is never the only signal: each changed line has a +/− mark and a
 * screen-reader word.
 */
export function FileDiff({
  path,
  before,
  after,
}: {
  path: string;
  before: string | null;
  after: string | null;
}) {
  const d = lineDiff(before ?? '', after ?? '');
  const added = d.lines.filter((l) => l.op === 'add').length;
  const removed = d.lines.filter((l) => l.op === 'remove').length;
  if (added === 0 && removed === 0)
    return <p className="m-0 text-muted-foreground">No change to {path}.</p>;
  return (
    <div className="grid gap-2">
      <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
        {added.toLocaleString('en')} added, {removed.toLocaleString('en')} removed
        {!d.minimal && ' (too long to align line by line: shown removed, then added)'}
      </p>
      {/* Keyboard users scroll long lines too (WCAG 2.1.1). */}
      <div
        className="overflow-x-auto rounded-md border"
        tabIndex={0}
        role="region"
        aria-label={`Changes to ${path}, scrollable`}
      >
        <table className="w-full border-collapse font-mono text-[13px] leading-5">
          <caption className="sr-only">
            Line changes to {path}, installed version to proposed
          </caption>
          <thead className="sr-only">
            <tr>
              <th scope="col">Installed line</th>
              <th scope="col">Proposed line</th>
              <th scope="col">Change</th>
              <th scope="col">Text</th>
            </tr>
          </thead>
          <tbody>
            {d.lines.map((l, i) => (
              <tr key={i} className={ROW[l.op]}>
                <td className="w-12 pl-3 text-right align-top text-muted-foreground tabular-nums select-none">
                  {l.oldLine ?? ''}
                </td>
                <td className="w-12 pl-2 text-right align-top text-muted-foreground tabular-nums select-none">
                  {l.newLine ?? ''}
                </td>
                <td className="w-6 pl-2 align-top select-none">
                  <span aria-hidden="true">{MARK[l.op]}</span>
                  <span className="sr-only">{SR[l.op]}</span>
                </td>
                <td className="pr-3 align-top whitespace-pre">{l.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
