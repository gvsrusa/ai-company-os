'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { PanelLeft, Search } from 'lucide-react';
import type { SearchKind } from '@aicos/contracts';
import {
  paletteItems,
  searchRecords,
  type PaletteItem,
  type PaletteRecord,
} from '@/app/palette-actions';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';

const COOKIE = 'aicos_rail';
/** Wait this long after the last keystroke before searching records. */
const DEBOUNCE_MS = 200;

const KIND_LABEL: Record<SearchKind, string> = {
  company: 'Companies',
  project: 'Projects',
  objective: 'Objectives',
  task: 'Tasks',
  application: 'Applications',
  interface: 'Interfaces',
  approval: 'Approvals',
  deployment: 'Deployments',
  run: 'Runs',
  build: 'Builds',
  knowledge: 'Knowledge',
  requirement: 'Requirements',
  pull_request: 'Pull requests',
};

interface Group {
  value: string;
  items: PaletteItem[];
}

type Records =
  | { state: 'idle' }
  | { state: 'searching' }
  | { state: 'done'; items: PaletteRecord[] }
  | { state: 'failed'; message: string };

const matches = (i: PaletteItem, q: string) => i.label.toLowerCase().includes(q.toLowerCase());

/** Static places that match, then records grouped by kind in the order the search ranked them. */
function groupsOf(items: PaletteItem[], q: string, records: Records): Group[] {
  // A record the search found is listed once, under its kind.
  const found = new Set(records.state === 'done' ? records.items.map((r) => r.href) : []);
  const places = (q ? items.filter((i) => matches(i, q)) : items).filter((i) => !found.has(i.href));
  const groups: Group[] = places.length ? [{ value: 'Go to', items: places }] : [];
  if (records.state !== 'done') return groups;
  const byKind = new Map<SearchKind, PaletteItem[]>();
  for (const r of records.items) byKind.set(r.kind, [...(byKind.get(r.kind) ?? []), r]);
  for (const [kind, list] of byKind) groups.push({ value: KIND_LABEL[kind], items: list });
  return groups;
}

/**
 * The strip at the top of the content: the sidebar toggle (1024 px and wider; remembered in a
 * cookie so the server renders the same state) and "Search or jump to…", a command palette
 * opened with ⌘K / Ctrl+K (docs/design/enterprise-ui.md, Ledger mockups).
 */
export function WorkspaceBar({ tenantId, collapsed }: { tenantId: string; collapsed: boolean }) {
  const router = useRouter();
  const [railHidden, setRailHidden] = useState(collapsed);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PaletteItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  /** The latest record-search answer and the text it answers. */
  const [answer, setAnswer] = useState<{ q: string; records: Records } | null>(null);
  const trimmed = query.trim();
  const records: Records =
    trimmed.length < 2
      ? { state: 'idle' }
      : answer?.q === trimmed
        ? answer.records
        : { state: 'searching' };
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    let current = true;
    paletteItems(tenantId).then(
      (result) => {
        if (current) setItems(result);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [open, tenantId]);

  // Record search: debounced, and a newer keystroke discards an older answer.
  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) return;
    let current = true;
    const timer = setTimeout(() => {
      searchRecords(tenantId, q).then(
        (r) => {
          if (current)
            setAnswer({
              q,
              records: r.ok
                ? { state: 'done', items: r.items }
                : { state: 'failed', message: r.message },
            });
        },
        () => {
          if (current)
            setAnswer({
              q,
              records: { state: 'failed', message: 'Record search is unavailable.' },
            });
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open, query, tenantId]);

  const groups = items ? groupsOf(items, trimmed, records) : [];

  const toggleRail = () => {
    const next = !railHidden;
    setRailHidden(next);
    document.querySelector('.workbench')?.toggleAttribute('data-rail-collapsed', next);
    document.cookie = `${COOKIE}=${next ? 'collapsed' : 'open'}; path=/; max-age=31536000; samesite=lax`;
  };

  const openPalette = () => {
    setItems(null);
    setFailed(false);
    setQuery('');
    setAnswer(null);
    setOpen(true);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (!open && !e.repeat) openPalette();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <div className="workspace-bar">
      <Button
        variant="ghost"
        size="icon"
        className="rail-switch hidden lg:inline-flex"
        aria-label={railHidden ? 'Show sidebar' : 'Hide sidebar'}
        aria-expanded={!railHidden}
        aria-controls="workspace-navigation"
        onClick={toggleRail}
      >
        <PanelLeft aria-hidden="true" />
      </Button>
      <Button
        variant="outline"
        ref={buttonRef}
        className="palette-open"
        aria-keyshortcuts="Meta+K Control+K"
        onClick={openPalette}
      >
        <Search aria-hidden="true" />
        <span className="palette-label">Search or jump to…</span>
        <kbd className="palette-kbd" aria-hidden="true" />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="gap-0 p-0 sm:max-w-lg" finalFocus={buttonRef}>
          <DialogTitle className="sr-only">Search or jump to</DialogTitle>
          <Combobox.Root
            items={groups}
            filteredItems={groups}
            inputValue={query}
            onInputValueChange={setQuery}
            inline
            open={open}
            onOpenChange={setOpen}
            autoHighlight
            itemToStringLabel={(i: PaletteItem) => i.label}
            onValueChange={(i: PaletteItem | null) => {
              if (!i) return;
              setOpen(false);
              router.push(i.href);
            }}
          >
            <div className="flex items-center gap-2 border-b pr-14 pl-3">
              <Search aria-hidden="true" className="size-4 text-muted-foreground" />
              <Combobox.Input
                data-slot="palette-input"
                aria-label="Search or jump to…"
                placeholder="Find a task, project, application, approval… or paste an id, commit, digest or pull request"
                className="h-12 w-full bg-transparent outline-none placeholder:text-muted-foreground"
              />
            </div>
            <div className="max-h-[min(60dvh,24rem)] overflow-y-auto p-1">
              {failed ? (
                <p className="m-0 px-3 py-6 text-center text-muted-foreground" role="alert">
                  Search is unavailable. Close search and try again.
                </p>
              ) : !items ? (
                <p className="m-0 px-3 py-6 text-center text-muted-foreground" role="status">
                  Loading…
                </p>
              ) : (
                <>
                  <Combobox.Empty className="px-3 py-6 text-center text-muted-foreground empty:hidden">
                    {records.state === 'searching' ? null : 'No matches.'}
                  </Combobox.Empty>
                  <Combobox.List>
                    {(g: Group) => (
                      <Combobox.Group key={g.value} items={g.items} className="py-1">
                        <Combobox.GroupLabel className="px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                          {g.value}
                        </Combobox.GroupLabel>
                        <Combobox.Collection>
                          {(i: PaletteItem) => (
                            <Combobox.Item
                              key={i.href}
                              value={i}
                              className="flex min-h-10 cursor-pointer flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded-md px-3 py-2 data-highlighted:bg-muted"
                            >
                              {/* Labels are never cut: a long one wraps and its hint moves under
                                  it, so two builds of one commit stay distinguishable (ADR-0095). */}
                              <span className="min-w-0 [overflow-wrap:anywhere]">{i.label}</span>
                              <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                {i.hint}
                              </span>
                            </Combobox.Item>
                          )}
                        </Combobox.Collection>
                      </Combobox.Group>
                    )}
                  </Combobox.List>
                  {records.state === 'searching' ? (
                    <p className="m-0 px-3 py-3 text-center text-muted-foreground" role="status">
                      Searching records…
                    </p>
                  ) : records.state === 'failed' ? (
                    <p className="m-0 px-3 py-3 text-center text-muted-foreground" role="alert">
                      Couldn’t search records: {records.message}
                    </p>
                  ) : null}
                </>
              )}
            </div>
          </Combobox.Root>
        </DialogContent>
      </Dialog>
    </div>
  );
}
