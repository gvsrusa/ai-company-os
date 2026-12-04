'use client';

import { useDeferredValue, useId, useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Table, TableBody } from '@/components/ui/table';
import { pageOf } from './page-of';

export type PagedRow = {
  key: string;
  /** Text the filter matches. */ text: string;
  node: ReactNode;
};

/**
 * Client-side pages and filter for a list the server sent whole (ADR-0211). The server renders
 * every row; this only chooses which to show. Lists the API pages by cursor keep `ListPages`.
 * Rows are table rows when `head` is given (a `TableHeader`), otherwise list items.
 */
export function Paged({
  rows,
  label,
  size = 20,
  head,
  className,
  empty = 'Nothing matches this filter.',
}: {
  rows: PagedRow[];
  /** Names the list for the filter and page controls ("approvals waiting for you"). */
  label: string;
  size?: number;
  head?: ReactNode;
  /** On the table, or on the `ul` when there is no head. */
  className?: string;
  empty?: string;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const deferred = useDeferredValue(query);
  const matched = useMemo(() => {
    const q = deferred.trim().toLowerCase();
    return q ? rows.filter((r) => r.text.toLowerCase().includes(q)) : rows;
  }, [rows, deferred]);
  const view = pageOf(matched, page, size);
  // Small lists need neither control.
  const filterable = rows.length > size;
  return (
    <>
      {filterable && (
        <div className="border-b px-4 py-2.5">
          <label htmlFor={`${id}-q`} className="sr-only">
            Filter {label}
          </label>
          <input
            id={`${id}-q`}
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              // A new filter starts at the first page.
              setPage(1);
            }}
            placeholder="Filter"
            className="h-9 w-full max-w-xs rounded-md border border-input bg-card px-3 text-sm max-lg:min-h-11"
          />
        </div>
      )}
      {view.items.length ? (
        head ? (
          <Table className={className}>
            {head}
            <TableBody>{view.items.map((r) => r.node)}</TableBody>
          </Table>
        ) : (
          <ul className={className}>{view.items.map((r) => r.node)}</ul>
        )
      ) : (
        <p className="m-0 px-4 py-5 text-muted-foreground">{empty}</p>
      )}
      {filterable && (
        <nav
          aria-label={`Pages of ${label}`}
          className="flex flex-wrap items-center justify-end gap-3 border-t px-4 py-2.5"
        >
          <p
            className="m-0 mr-auto text-[13px] text-muted-foreground tabular-nums"
            aria-live="polite"
          >
            {matched.length
              ? `${view.start + 1}–${view.start + view.items.length} of ${matched.length}`
              : `No matches among ${rows.length}`}
          </p>
          <Button
            variant="outline"
            size="sm"
            // aria-disabled, not disabled: the button keeps focus when it reaches the end.
            aria-disabled={view.current <= 1}
            className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
            onClick={() => {
              if (!(view.current <= 1)) setPage(view.current - 1);
            }}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            // aria-disabled, not disabled: the button keeps focus when it reaches the end.
            aria-disabled={view.current >= view.pages}
            className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
            onClick={() => {
              if (!(view.current >= view.pages)) setPage(view.current + 1);
            }}
          >
            Next
          </Button>
        </nav>
      )}
    </>
  );
}
