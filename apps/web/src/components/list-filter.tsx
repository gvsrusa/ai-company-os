'use client';
import { useState } from 'react';

/**
 * Filters the items of a server-rendered list in place by their text (name, slug…). The list
 * stays complete without JavaScript; this only hides non-matching rows and announces the count.
 */
export function ListFilter({ listId, label }: { listId: string; label: string }) {
  const [shown, setShown] = useState<{ n: number; of: number } | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2">
      <label htmlFor={`${listId}-filter`} className="sr-only">
        {label}
      </label>
      <input
        id={`${listId}-filter`}
        type="search"
        placeholder={label}
        autoComplete="off"
        className="h-9 w-full max-w-xs rounded-md border border-input bg-background px-3 text-sm max-lg:h-11"
        onChange={(e) => {
          const q = e.currentTarget.value.trim().toLowerCase();
          const items = [...(document.getElementById(listId)?.children ?? [])] as HTMLElement[];
          let n = 0;
          for (const li of items) {
            const hit = !q || (li.textContent ?? '').toLowerCase().includes(q);
            li.hidden = !hit;
            if (hit) n++;
          }
          setShown(q ? { n, of: items.length } : null);
        }}
      />
      <span role="status" className="text-[13px] text-muted-foreground">
        {shown && `${shown.n} of ${shown.of} shown`}
      </span>
    </div>
  );
}
