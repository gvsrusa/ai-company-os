'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { PanelLeft, Search } from 'lucide-react';
import type { SearchKind, SearchRun } from '@aicos/contracts';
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
  capability_request: 'Capability requests',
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

/** ADR-0140: run states a project search can keep to (recorded state words). */
const RUN_STATES: { value: SearchRun['state']; text: string }[] = [
  { value: 'failed', text: 'Failed runs' },
  { value: 'succeeded', text: 'Succeeded runs' },
  { value: 'cancelled', text: 'Cancelled runs' },
  { value: 'running', text: 'Running runs' },
  { value: 'queued', text: 'Queued runs' },
];

const matches = (i: PaletteItem, q: string) => i.label.toLowerCase().includes(q.toLowerCase());

/** The project a page belongs to, from its path (`/t/<tenant>/p/<project>`), if any. */
function projectOf(path: string | null, tenantId: string): string | null {
  const [, tenant, project] = path?.match(/^\/t\/([^/]+)\/p\/([0-9a-f-]{36})(?:\/|$)/i) ?? [];
  return tenant && project && decodeURIComponent(tenant) === tenantId ? project : null;
}

/**
 * Static places that match, then records grouped by kind in the order the search ranked them.
 * Kept to one project (ADR-0120), only that project's records are listed, not places.
 */
function groupsOf(items: PaletteItem[], q: string, records: Records, scoped: boolean): Group[] {
  // A record the search found is listed once, under its kind.
  const found = new Set(records.state === 'done' ? records.items.map((r) => r.href) : []);
  const places = scoped
    ? []
    : (q ? items.filter((i) => matches(i, q)) : items).filter((i) => !found.has(i.href));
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
  const projectId = projectOf(usePathname(), tenantId);
  /** ADR-0120: on a project page, records can be kept to that project; off by default. */
  const [inProject, setInProject] = useState(false);
  const scopeId = inProject && projectId ? projectId : null;
  /** ADR-0140: in a project, keep to that project's runs in one recorded state; '' = any. */
  const [runState, setRunState] = useState<SearchRun['state'] | ''>('');
  const stateIn = scopeId ? runState : '';
  /** What one answer was asked for: the project scope and run state. */
  const scopeKey = scopeId ? `${scopeId}:${stateIn}` : null;
  const [railHidden, setRailHidden] = useState(collapsed);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PaletteItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  /** The latest record-search answer and the text and scope it answers. */
  const [answer, setAnswer] = useState<{
    q: string;
    scope: string | null;
    records: Records;
  } | null>(null);
  const trimmed = query.trim();
  const records: Records =
    trimmed.length < 2
      ? { state: 'idle' }
      : answer?.q === trimmed && answer.scope === scopeKey
        ? answer.records
        : { state: 'searching' };
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const projectName =
    (projectId && items?.find((i) => i.href === `/t/${tenantId}/p/${projectId}`)?.label) || null;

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
      searchRecords(tenantId, q, scopeId ?? undefined, stateIn || undefined).then(
        (r) => {
          if (current)
            setAnswer({
              q,
              scope: scopeKey,
              records: r.ok
                ? { state: 'done', items: r.items }
                : { state: 'failed', message: r.message },
            });
        },
        () => {
          if (current)
            setAnswer({
              q,
              scope: scopeKey,
              records: { state: 'failed', message: 'Record search is unavailable.' },
            });
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open, query, tenantId, scopeId, stateIn, scopeKey]);

  const groups = items ? groupsOf(items, trimmed, records, scopeId !== null) : [];
  const scopeTo = (project: boolean) => {
    setInProject(project);
    inputRef.current?.focus();
  };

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
    setInProject(false);
    setRunState('');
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
                ref={inputRef}
                data-slot="palette-input"
                aria-label={
                  scopeId ? `Search ${projectName ?? 'this project'}` : 'Search or jump to…'
                }
                placeholder={
                  scopeId
                    ? stateIn
                      ? 'Find a run in this project by its task’s title'
                      : 'Find a task, run, requirement, pull request or knowledge in this project'
                    : 'Find a task, project, application, approval… or paste an id, commit, digest or pull request'
                }
                className="h-12 w-full bg-transparent outline-none placeholder:text-muted-foreground"
              />
            </div>
            {projectId ? (
              <div
                role="group"
                aria-label="Search scope"
                className="flex flex-wrap items-center gap-1 border-b px-3 py-1.5 text-xs text-muted-foreground"
              >
                <span className="mr-1 max-sm:hidden">Search in</span>
                <Button
                  type="button"
                  size="xs"
                  variant={scopeId ? 'secondary' : 'ghost'}
                  aria-pressed={scopeId !== null}
                  onClick={() => scopeTo(true)}
                >
                  This project{projectName ? ` · ${projectName}` : ''}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={scopeId ? 'ghost' : 'secondary'}
                  aria-pressed={scopeId === null}
                  onClick={() => scopeTo(false)}
                >
                  Whole workspace
                </Button>
                {scopeId ? (
                  <>
                    <label htmlFor="palette-run-state" className="ml-auto max-sm:sr-only">
                      Runs
                    </label>
                    <select
                      id="palette-run-state"
                      value={runState}
                      onChange={(e) => {
                        setRunState(e.target.value as SearchRun['state'] | '');
                        inputRef.current?.focus();
                      }}
                      className="h-6 rounded-md border bg-background px-1.5 text-xs text-foreground"
                    >
                      <option value="">Any record</option>
                      {RUN_STATES.map((s) => (
                        <option key={s.value} value={s.value}>
                          {s.text}
                        </option>
                      ))}
                    </select>
                  </>
                ) : null}
              </div>
            ) : null}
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
                    {records.state === 'searching'
                      ? null
                      : scopeId
                        ? trimmed.length < 2
                          ? 'Type at least two characters to search this project’s tasks, runs, requirements, pull requests and knowledge.'
                          : stateIn
                            ? `No ${RUN_STATES.find((s) => s.value === stateIn)?.text.toLowerCase() ?? 'runs'} in this project match.`
                            : 'No matches in this project.'
                        : 'No matches.'}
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
                              {i.excerpt && (
                                <span className="basis-full text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                  {i.excerpt}
                                </span>
                              )}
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
                  {scopeId && records.state === 'done' ? (
                    <p className="m-0 flex flex-wrap items-center justify-center gap-x-2 px-3 py-2 text-xs text-muted-foreground">
                      Only {projectName ?? 'this project'}.
                      <Button
                        type="button"
                        size="xs"
                        variant="link"
                        className="h-auto px-0"
                        onClick={() => scopeTo(false)}
                      >
                        Search the whole workspace
                      </Button>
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
