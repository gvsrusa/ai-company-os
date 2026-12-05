import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  Circle,
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  LoaderCircle,
} from 'lucide-react';

export type PaneItem = {
  id: string;
  href: string;
  title: string;
  state?: string;
  right?: ReactNode;
};
export type PaneGroup = { name: string; items: PaneItem[] };

/** A task-like state as a small glyph; the group heading carries the word. */
export function StateGlyph({ state }: { state: string }) {
  const c = 'size-3.5 shrink-0';
  if (state === 'in_review' || state === 'pending' || state === 'requested')
    return <Clock aria-hidden="true" className={`${c} text-person`} />;
  if (state === 'running' || state === 'queued')
    return <LoaderCircle aria-hidden="true" className={c} />;
  if (state === 'ready') return <CircleDot aria-hidden="true" className={c} />;
  if (state === 'blocked') return <CircleSlash aria-hidden="true" className={c} />;
  if (state === 'accepted' || state === 'done' || state === 'succeeded')
    return <CircleCheck aria-hidden="true" className={`${c} text-success`} />;
  if (state === 'failed' || state === 'rejected')
    return <CircleX aria-hidden="true" className={`${c} text-destructive`} />;
  return <Circle aria-hidden="true" className={c} />;
}

/**
 * The list beside a record (Panes, ADR-0213): the record's siblings grouped by state, the open one
 * marked, so a person moves through work without going back. Shown from 1280 px; narrower, the
 * breadcrumb leads back to the full list.
 */
export function ListPane({
  label,
  title,
  href,
  count,
  groups,
  currentId,
  foot,
}: {
  label: string;
  title: string;
  href: string;
  count?: number;
  groups: PaneGroup[];
  currentId?: string | undefined;
  foot?: ReactNode;
}) {
  return (
    <nav aria-label={label} className="list-pane">
      <div className="list-pane-head">
        <Link href={href}>{title}</Link>
        {count !== undefined && <span className="tabular-nums">{count}</span>}
      </div>
      {groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <div key={g.name} className="list-group">
            <p className="list-group-head">
              {g.name} <span className="tabular-nums">{g.items.length}</span>
            </p>
            <ul>
              {g.items.map((i) => (
                <li key={i.id}>
                  <Link
                    href={i.href}
                    className="list-row"
                    aria-current={i.id === currentId ? 'page' : undefined}
                  >
                    {i.state ? <StateGlyph state={i.state} /> : <span />}
                    <span className="list-row-title">
                      {i.title}
                      {i.state && <span className="sr-only">, {i.state.replace(/_/g, ' ')}</span>}
                    </span>
                    {i.right && <span className="list-row-right">{i.right}</span>}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      {foot && <p className="list-pane-foot">{foot}</p>}
      <p className="list-pane-foot list-pane-keys" aria-hidden="true">
        <kbd>J</kbd> <kbd>K</kbd> move, <kbd>Enter</kbd> open
      </p>
    </nav>
  );
}
