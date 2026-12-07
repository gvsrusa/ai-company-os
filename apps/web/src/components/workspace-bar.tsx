'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useDeferredValue, useEffect, useRef, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { PanelLeft, Search } from 'lucide-react';
import type {
  RunStopCause,
  RunTestResult,
  SearchKind,
  SearchRun,
  SearchSignal,
} from '@aicos/contracts';
import {
  findFileWrites,
  findPullRequests,
  findReviewQuestions,
  findRuns,
  findSignals,
  paletteItems,
  searchPlanDrafts,
  searchRecords,
  type PaletteItem,
  type PaletteRecord,
} from '@/app/palette-actions';
import { Button } from '@/components/ui/button';
import { RAIL_EVENT } from './appearance';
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
  plan_draft: 'Plan drafts',
  signal: 'Signals',
  // ADR-0193: GitHub issues linked to tasks, by issue URL or reference.
  issue: 'Tracked issues',
};

/**
 * ADR-0146: what the palette searches: everything (places and the mixed record search), the run
 * finder (every project, by task title and/or recorded state) or plan drafts.
 */
type Mode = 'all' | 'runs' | 'prs' | 'drafts' | 'signals' | 'files' | 'questions';
const MODES: { value: Mode; text: string }[] = [
  { value: 'all', text: 'Everything' },
  { value: 'runs', text: 'Runs' },
  // ADR-0154: tracked pull requests by reference or by the title of the task each delivers.
  { value: 'prs', text: 'Pull requests' },
  { value: 'drafts', text: 'Plan drafts' },
  // ADR-0149: signal occurrences (incidents, alerts…) by exact id or reported title.
  { value: 'signals', text: 'Signals' },
  // ADR-0157: runs by a file path they wrote.
  { value: 'files', text: 'Files written' },
  // ADR-0178: stored review question and answer text, opening the exact question.
  { value: 'questions', text: 'Review questions and answers' },
];

/** ADR-0178: the review question finder's status choices (the task page's words). */
const QUESTION_STATUSES: { value: 'open' | 'answered' | 'withdrawn' | 'ended'; text: string }[] = [
  { value: 'answered', text: 'Answered' },
  { value: 'open', text: 'Open' },
  { value: 'withdrawn', text: 'Withdrawn' },
  { value: 'ended', text: 'Ended with the review' },
];

/** ADR-0149: the signal finder's status and severity choices (recorded words). */
const SIGNAL_STATUSES: { value: SearchSignal['status']; text: string }[] = [
  { value: 'open', text: 'Open' },
  { value: 'closed', text: 'Closed' },
];
const SIGNAL_SEVERITIES: { value: SearchSignal['severity']; text: string }[] = [
  { value: 'critical', text: 'Critical' },
  { value: 'high', text: 'High' },
  { value: 'medium', text: 'Medium' },
  { value: 'low', text: 'Low' },
  { value: 'info', text: 'Info' },
];

interface Group {
  value: string;
  items: PaletteItem[];
}

type Records =
  | { state: 'idle' }
  | { state: 'searching' }
  | { state: 'done'; items: PaletteRecord[]; next?: string | null }
  | { state: 'failed'; message: string };

/** ADR-0140: run states a project search can keep to (recorded state words). */
const RUN_STATES: { value: SearchRun['state']; text: string }[] = [
  { value: 'failed', text: 'Failed runs' },
  { value: 'succeeded', text: 'Succeeded runs' },
  { value: 'cancelled', text: 'Cancelled runs' },
  { value: 'running', text: 'Running runs' },
  { value: 'queued', text: 'Queued runs' },
];

/** ADR-0162: why a failed run stopped, as its terminal event records it. */
const STOP_CAUSES: { value: RunStopCause; text: string }[] = [
  { value: 'repeatedRefusal', text: 'Repeated tool refusal' },
  { value: 'incompleteAnswer', text: 'Incomplete model answer' },
  { value: 'tokenLimit', text: 'Token limit reached' },
  { value: 'jobTooLarge', text: 'Step too large for the private worker' },
  { value: 'repeatedRead', text: 'Repeated workspace read' },
  // ADR-0184
  { value: 'repositoryChangeMissing', text: 'Required repository change missing' },
  { value: 'publicationWithheld', text: 'Final tests withheld publication' },
  { value: 'unavailable', text: 'Cause unavailable' },
];

/** ADR-0168: a run's final pre-publication test result, independent of its state. */
const TEST_RESULTS: { value: RunTestResult; text: string }[] = [
  { value: 'passed', text: 'Passed' },
  { value: 'failed', text: 'Failed' },
  { value: 'no_tests', text: 'No tests found' },
  { value: 'all_skipped', text: 'All tests skipped' },
  { value: 'missing_dependencies', text: 'Missing dependencies' },
  { value: 'timed_out', text: 'Timed out' },
  { value: 'unreadable_report', text: 'Unreadable report' },
  { value: 'unsupported_runner', text: 'Runner not offered' },
  { value: 'none', text: 'No recorded verification' },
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
  const byGroup = new Map<string, PaletteItem[]>();
  for (const r of records.items) {
    const g = r.group ?? KIND_LABEL[r.kind];
    byGroup.set(g, [...(byGroup.get(g) ?? []), r]);
  }
  for (const [value, list] of byGroup) groups.push({ value, items: list });
  return groups;
}

/**
 * The strip at the top of the content: the sidebar toggle (1024 px and wider; remembered in a
 * cookie so the server renders the same state) and "Search or jump to…", a command palette
 * opened with ⌘K / Ctrl+K.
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
  /** ADR-0146: the palette mode, and the run finder's state and project ('' = any). */
  const [mode, setMode] = useState<Mode>('all');
  const [finderState, setFinderState] = useState<SearchRun['state'] | ''>('');
  const [finderProject, setFinderProject] = useState('');
  /** ADR-0162: the run finder's "Stopped because" cause ('' = any). */
  const [finderCause, setFinderCause] = useState<RunStopCause | ''>('');
  /** ADR-0168: the run finder's "Final test result" ('' = any). */
  const [finderTest, setFinderTest] = useState<RunTestResult | ''>('');
  /** ADR-0154: the pull request finder's project ('' = every project). */
  const [prProject, setPrProject] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  /** ADR-0149: the signal finder's company, status and severity ('' = any). */
  const [sigCompany, setSigCompany] = useState('');
  const [sigStatus, setSigStatus] = useState<SearchSignal['status'] | ''>('');
  const [sigSeverity, setSigSeverity] = useState<SearchSignal['severity'] | ''>('');
  const sigFiltered = sigCompany !== '' || sigStatus !== '' || sigSeverity !== '';
  /**
   * ADR-0157: the Files written finder's project or repository ('' = any; one at a time), and
   * the repositories its answers named so far (the repository choices).
   */
  const [fileProject, setFileProject] = useState('');
  const [fileRepo, setFileRepo] = useState('');
  /** ADR-0173: what the run left at the path: '' any, written last (present) or deleted last. */
  const [fileLast, setFileLast] = useState<'' | 'written' | 'deleted'>('');
  const [seenRepos, setSeenRepos] = useState<Map<string, string>>(new Map());
  const fileAsk = useCallback(
    (q: string, cursor?: string) =>
      findFileWrites(tenantId, {
        q,
        ...(fileRepo ? { repositoryId: fileRepo } : fileProject ? { projectId: fileProject } : {}),
        ...(fileLast ? { last: fileLast } : {}),
        ...(cursor ? { cursor } : {}),
      }).then((r) => {
        if (r.ok) {
          const named = r.items.flatMap((i) => (i.repository ? [i.repository] : []));
          if (named.length)
            setSeenRepos((m) => {
              if (named.every((x) => m.has(x.id))) return m;
              const next = new Map(m);
              for (const x of named) next.set(x.id, x.name);
              return next;
            });
        }
        return r;
      }),
    [tenantId, fileProject, fileRepo, fileLast],
  );
  /** ADR-0178: the review question finder's project and status ('' = any). */
  const [qProject, setQProject] = useState('');
  const [qStatus, setQStatus] = useState<(typeof QUESTION_STATUSES)[number]['value'] | ''>('');
  const questionAsk = useCallback(
    (q: string, cursor?: string) =>
      findReviewQuestions(tenantId, {
        q,
        ...(qProject ? { projectId: qProject } : {}),
        ...(qStatus ? { status: qStatus } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    [tenantId, qProject, qStatus],
  );
  const signalAsk = useCallback(
    (q: string, cursor?: string) =>
      findSignals(tenantId, {
        q,
        ...(sigCompany ? { companyId: sigCompany } : {}),
        ...(sigStatus ? { status: sigStatus } : {}),
        ...(sigSeverity ? { severity: sigSeverity } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    [tenantId, sigCompany, sigStatus, sigSeverity],
  );
  /** What one answer was asked for: the mode, project scope and run state. */
  const scopeKey =
    mode === 'runs'
      ? `runs:${finderState}:${finderCause}:${finderTest}:${finderProject}`
      : mode === 'prs'
        ? `prs:${prProject}`
        : mode === 'signals'
          ? `signals:${sigCompany}:${sigStatus}:${sigSeverity}`
          : mode === 'files'
            ? `files:${fileProject}:${fileRepo}:${fileLast}`
            : mode === 'questions'
              ? `questions:${qProject}:${qStatus}`
              : mode === 'drafts'
                ? 'drafts'
                : scopeId
                  ? `${scopeId}:${stateIn}`
                  : null;
  const [railHidden, setRailHidden] = useState(collapsed);
  // A saved device appearance (Cowork slice 24) can show or hide the sidebar too.
  useEffect(() => {
    const sync = (e: Event) => setRailHidden((e as CustomEvent<boolean>).detail);
    window.addEventListener(RAIL_EVENT, sync);
    return () => window.removeEventListener(RAIL_EVENT, sync);
  }, []);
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
  // The run finder searches by a state alone; text needs two characters everywhere.
  const ready =
    trimmed.length >= 2 ||
    (mode === 'runs' &&
      trimmed.length === 0 &&
      (finderState !== '' || finderCause !== '' || finderTest !== '')) ||
    (mode === 'signals' && trimmed.length === 0 && sigFiltered);
  const records: Records = !ready
    ? { state: 'idle' }
    : answer?.q === trimmed && answer.scope === scopeKey
      ? answer.records
      : { state: 'searching' };
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const projectName =
    (projectId && items?.find((i) => i.href === `/t/${tenantId}/p/${projectId}`)?.label) || null;
  /** The run finder's project choices: every project the palette lists, with its company. */
  const projectChoices = (items ?? []).flatMap((i) => {
    const id = i.href.match(/^\/t\/[^/]+\/p\/([0-9a-f-]{36})$/i)?.[1];
    return id && i.hint.startsWith('Project · ')
      ? [{ id, text: `${i.label} · ${i.hint.slice('Project · '.length)}` }]
      : [];
  });
  /** ADR-0149: the signal finder's company choices: every company the palette lists. */
  const companyChoices = (items ?? []).flatMap((i) => {
    const id = i.href.match(/^\/t\/[^/]+\/c\/([0-9a-f-]{36})$/i)?.[1];
    return id && i.hint === 'Company' ? [{ id, text: i.label }] : [];
  });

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
    if (!open || !ready) return;
    let current = true;
    const timer = setTimeout(() => {
      const ask =
        mode === 'runs'
          ? findRuns(tenantId, {
              q,
              ...(finderState ? { state: finderState } : {}),
              ...(finderCause ? { cause: finderCause } : {}),
              ...(finderTest ? { testResult: finderTest } : {}),
              ...(finderProject ? { projectId: finderProject } : {}),
            })
          : mode === 'prs'
            ? findPullRequests(tenantId, { q, ...(prProject ? { projectId: prProject } : {}) })
            : mode === 'signals'
              ? signalAsk(q)
              : mode === 'files'
                ? fileAsk(q)
                : mode === 'questions'
                  ? questionAsk(q)
                  : mode === 'drafts'
                    ? searchPlanDrafts(tenantId, q)
                    : searchRecords(tenantId, q, scopeId ?? undefined, stateIn || undefined);
      ask.then(
        (r) => {
          if (current)
            setAnswer({
              q,
              scope: scopeKey,
              records: r.ok
                ? {
                    state: 'done',
                    items: r.items,
                    next: 'nextCursor' in r ? (r.nextCursor as string | null) : null,
                  }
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
  }, [
    open,
    query,
    ready,
    mode,
    finderState,
    finderCause,
    finderTest,
    finderProject,
    prProject,
    tenantId,
    scopeId,
    stateIn,
    scopeKey,
    signalAsk,
    fileAsk,
    questionAsk,
  ]);

  const groups = items ? groupsOf(items, trimmed, records, scopeId !== null || mode !== 'all') : [];
  const resultCount = groups.reduce((n, g) => n + g.items.length, 0);
  /** What the palette's live region says; empty while closed so it mounts empty on open. */
  const statusText = !open
    ? ''
    : failed
      ? 'Search is unavailable. Close search and try again.'
      : !items
        ? 'Loading…'
        : records.state === 'searching'
          ? 'Searching records…'
          : records.state === 'failed'
            ? `Couldn’t search records: ${records.message}`
            : records.state === 'done' || trimmed.length > 0
              ? resultCount === 0
                ? 'No matches.'
                : `${resultCount}${records.state === 'done' && records.next ? ' or more' : ''} ${resultCount === 1 ? 'result' : 'results'}`
              : '';
  // Lags one render behind statusText: on open the region first commits empty, then fills, so
  // the first message is announced too.
  const announced = useDeferredValue(statusText);
  /** ADR-0146: the next page of the same run finder search, appended. */
  const moreRuns = async () => {
    if (records.state !== 'done' || !records.next || !answer) return;
    setLoadingMore(true);
    const asked = answer;
    const r = await (
      mode === 'signals'
        ? signalAsk(asked.q, records.next)
        : mode === 'files'
          ? fileAsk(asked.q, records.next)
          : mode === 'questions'
            ? questionAsk(asked.q, records.next)
            : mode === 'prs'
              ? findPullRequests(tenantId, {
                  q: asked.q,
                  ...(prProject ? { projectId: prProject } : {}),
                  cursor: records.next,
                })
              : findRuns(tenantId, {
                  q: asked.q,
                  ...(finderState ? { state: finderState } : {}),
                  ...(finderCause ? { cause: finderCause } : {}),
                  ...(finderTest ? { testResult: finderTest } : {}),
                  ...(finderProject ? { projectId: finderProject } : {}),
                  cursor: records.next,
                })
    ).catch(() => null);
    setLoadingMore(false);
    setAnswer((now) =>
      now !== asked
        ? now
        : {
            ...now,
            records: r?.ok
              ? { state: 'done', items: [...records.items, ...r.items], next: r.nextCursor }
              : { state: 'failed', message: r ? r.message : 'Record search is unavailable.' },
          },
    );
  };
  const chooseMode = (m: Mode) => {
    setMode(m);
    inputRef.current?.focus();
  };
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
    setMode('all');
    setFinderState('');
    setFinderProject('');
    setPrProject('');
    setSigCompany('');
    setSigStatus('');
    setSigSeverity('');
    setFileProject('');
    setFileRepo('');
    setQProject('');
    setQStatus('');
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
            <div className="flex items-center gap-2 border-b pr-14 pl-3 focus-within:ring-2 focus-within:ring-ring focus-within:ring-inset">
              <Search aria-hidden="true" className="size-4 text-muted-foreground" />
              <Combobox.Input
                ref={inputRef}
                data-slot="palette-input"
                aria-label={
                  mode === 'runs'
                    ? 'Find runs by task title'
                    : mode === 'prs'
                      ? 'Find pull requests by task title or reference'
                      : mode === 'signals'
                        ? 'Find signals by title or id'
                        : mode === 'files'
                          ? 'Find runs by a file path they wrote'
                          : mode === 'questions'
                            ? 'Find review questions and answers by their text'
                            : mode === 'drafts'
                              ? 'Find plan drafts'
                              : scopeId
                                ? `Search ${projectName ?? 'this project'}`
                                : 'Search or jump to…'
                }
                placeholder={
                  mode === 'runs'
                    ? 'Task title, or leave empty and choose a filter'
                    : mode === 'prs'
                      ? 'Task title, owner/repo#n, #n or a GitHub pull request URL'
                      : mode === 'signals'
                        ? 'Reported title or signal id, or leave empty and choose a filter'
                        : mode === 'files'
                          ? 'File path or name, such as src/billing/rounding.ts'
                          : mode === 'questions'
                            ? 'A phrase from a review question or its answer'
                            : mode === 'drafts'
                              ? 'Objective or proposed task title, or paste a draft id'
                              : scopeId
                                ? stateIn
                                  ? 'Find a run in this project by its task’s title'
                                  : 'Find a task, run, requirement, pull request or knowledge in this project'
                                : 'Find a task, project, application, approval… or paste an id, commit, digest or pull request'
                }
                className="h-12 w-full bg-transparent outline-none placeholder:text-muted-foreground"
              />
            </div>
            <div
              role="group"
              aria-label="Search for"
              className="flex flex-wrap items-center gap-1 border-b px-3 py-1.5 text-xs text-muted-foreground"
            >
              {MODES.map((m) => (
                <Button
                  key={m.value}
                  type="button"
                  size="xs"
                  variant={mode === m.value ? 'secondary' : 'ghost'}
                  aria-pressed={mode === m.value}
                  onClick={() => chooseMode(m.value)}
                >
                  {m.text}
                </Button>
              ))}
            </div>
            {mode === 'runs' ? (
              <div
                role="group"
                aria-label="Run filters"
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs text-muted-foreground"
              >
                <label className="flex items-center gap-1.5">
                  State
                  <select
                    value={finderState}
                    onChange={(e) => {
                      setFinderState(e.target.value as SearchRun['state'] | '');
                      inputRef.current?.focus();
                    }}
                    className="h-6 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Any state</option>
                    {RUN_STATES.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.text.replace(' runs', '')}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 items-center gap-1.5">
                  <span className="whitespace-nowrap">Stopped because</span>
                  <select
                    value={finderCause}
                    onChange={(e) => {
                      setFinderCause(e.target.value as RunStopCause | '');
                      inputRef.current?.focus();
                    }}
                    className="h-6 max-w-[14rem] min-w-0 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Any cause</option>
                    {STOP_CAUSES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.text}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 items-center gap-1.5">
                  <span className="whitespace-nowrap">Final test result</span>
                  <select
                    value={finderTest}
                    onChange={(e) => {
                      setFinderTest(e.target.value as RunTestResult | '');
                      inputRef.current?.focus();
                    }}
                    className="h-6 max-w-[14rem] min-w-0 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Any result</option>
                    {TEST_RESULTS.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.text}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 items-center gap-1.5">
                  Project
                  <select
                    value={finderProject}
                    onChange={(e) => {
                      setFinderProject(e.target.value);
                      inputRef.current?.focus();
                    }}
                    className="h-6 max-w-[14rem] min-w-0 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Every project</option>
                    {projectChoices.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.text}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
            {mode === 'prs' ? (
              <div
                role="group"
                aria-label="Pull request filters"
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs text-muted-foreground"
              >
                <label className="flex min-w-0 items-center gap-1.5">
                  Project
                  <select
                    value={prProject}
                    onChange={(e) => {
                      setPrProject(e.target.value);
                      inputRef.current?.focus();
                    }}
                    className="h-6 max-w-[14rem] min-w-0 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Every project</option>
                    {projectChoices.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.text}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
            {mode === 'signals' ? (
              <div
                role="group"
                aria-label="Signal filters"
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs text-muted-foreground"
              >
                <label className="flex min-w-0 items-center gap-1.5">
                  Company
                  <select
                    value={sigCompany}
                    onChange={(e) => {
                      setSigCompany(e.target.value);
                      inputRef.current?.focus();
                    }}
                    className="h-6 max-w-[12rem] min-w-0 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Every company</option>
                    {companyChoices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.text}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  Status
                  <select
                    value={sigStatus}
                    onChange={(e) => {
                      setSigStatus(e.target.value as SearchSignal['status'] | '');
                      inputRef.current?.focus();
                    }}
                    className="h-6 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Any status</option>
                    {SIGNAL_STATUSES.map((x) => (
                      <option key={x.value} value={x.value}>
                        {x.text}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  Severity
                  <select
                    value={sigSeverity}
                    onChange={(e) => {
                      setSigSeverity(e.target.value as SearchSignal['severity'] | '');
                      inputRef.current?.focus();
                    }}
                    className="h-6 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Any severity</option>
                    {SIGNAL_SEVERITIES.map((x) => (
                      <option key={x.value} value={x.value}>
                        {x.text}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
            {mode === 'files' ? (
              <div
                role="group"
                aria-label="File write filters"
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs text-muted-foreground"
              >
                <label className="flex min-w-0 items-center gap-1.5">
                  Project
                  <select
                    value={fileProject}
                    onChange={(e) => {
                      setFileProject(e.target.value);
                      if (e.target.value) setFileRepo('');
                      inputRef.current?.focus();
                    }}
                    className="h-6 max-w-[12rem] min-w-0 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Every project</option>
                    {projectChoices.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.text}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 items-center gap-1.5">
                  Repository
                  <select
                    value={fileRepo}
                    disabled={seenRepos.size === 0}
                    onChange={(e) => {
                      setFileRepo(e.target.value);
                      if (e.target.value) setFileProject('');
                      inputRef.current?.focus();
                    }}
                    className="h-6 max-w-[12rem] min-w-0 rounded-md border bg-background px-1.5 text-xs text-foreground disabled:opacity-60"
                  >
                    <option value="">
                      {seenRepos.size === 0 ? 'Any (search to choose)' : 'Every repository'}
                    </option>
                    {[...seenRepos].map(([id, name]) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-1.5 whitespace-nowrap">
                  Last operation
                  <select
                    value={fileLast}
                    onChange={(e) => {
                      const v = e.target.value;
                      setFileLast(v === 'written' || v === 'deleted' ? v : '');
                      inputRef.current?.focus();
                    }}
                    className="h-6 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Any last operation</option>
                    <option value="written">Written last</option>
                    <option value="deleted">Deleted last</option>
                  </select>
                </label>
              </div>
            ) : null}
            {mode === 'questions' ? (
              <div
                role="group"
                aria-label="Review question filters"
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs text-muted-foreground"
              >
                <label className="flex min-w-0 items-center gap-1.5">
                  Project
                  <select
                    value={qProject}
                    onChange={(e) => {
                      setQProject(e.target.value);
                      inputRef.current?.focus();
                    }}
                    className="h-6 max-w-[14rem] min-w-0 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Every project</option>
                    {projectChoices.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.text}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  Status
                  <select
                    value={qStatus}
                    onChange={(e) => {
                      const v = QUESTION_STATUSES.find((x) => x.value === e.target.value);
                      setQStatus(v ? v.value : '');
                      inputRef.current?.focus();
                    }}
                    className="h-6 rounded-md border bg-background px-1.5 text-xs text-foreground"
                  >
                    <option value="">Any status</option>
                    {QUESTION_STATUSES.map((x) => (
                      <option key={x.value} value={x.value}>
                        {x.text}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
            {projectId && mode === 'all' ? (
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
                <p className="m-0 px-3 py-6 text-center text-muted-foreground">
                  Search is unavailable. Close search and try again.
                </p>
              ) : !items ? (
                <p className="m-0 px-3 py-6 text-center text-muted-foreground">Loading…</p>
              ) : (
                <>
                  <Combobox.Empty className="px-3 py-6 text-center text-muted-foreground empty:hidden">
                    {records.state === 'searching'
                      ? null
                      : mode === 'runs'
                        ? !ready
                          ? 'Choose a state, a cause or a final test result, or type at least two characters of a task title, to find runs in every project.'
                          : 'No runs match.'
                        : mode === 'prs'
                          ? !ready
                            ? 'Type at least two characters of the task’s title, or paste a pull request reference, to find tracked pull requests.'
                            : 'No tracked pull requests match.'
                          : mode === 'signals'
                            ? !ready
                              ? 'Type at least two characters of a reported title, paste a signal id, or choose a filter, to find signals in every company.'
                              : 'No signals match.'
                            : mode === 'files'
                              ? !ready
                                ? 'Type a file path, a file name or the end of a path to find the runs that wrote it.'
                                : fileLast === 'deleted'
                                  ? 'No run left a matching path deleted.'
                                  : 'No run recorded a write of a matching path.'
                              : mode === 'questions'
                                ? !ready
                                  ? 'Type at least two characters of a review question or its answer.'
                                  : 'No review questions or answers match.'
                                : mode === 'drafts'
                                  ? !ready
                                    ? 'Type at least two characters of an objective or proposed task title, or paste a draft id.'
                                    : 'No plan drafts match.'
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
                    <p className="m-0 px-3 py-3 text-center text-muted-foreground">
                      Searching records…
                    </p>
                  ) : records.state === 'failed' ? (
                    <p className="m-0 px-3 py-3 text-center text-muted-foreground">
                      Couldn’t search records: {records.message}
                    </p>
                  ) : null}
                  {(mode === 'runs' ||
                    mode === 'signals' ||
                    mode === 'prs' ||
                    mode === 'files' ||
                    mode === 'questions') &&
                  records.state === 'done' &&
                  records.next ? (
                    <p className="m-0 flex justify-center px-3 py-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={loadingMore}
                        onClick={moreRuns}
                      >
                        {loadingMore
                          ? 'Loading…'
                          : mode === 'signals'
                            ? 'Show more signals'
                            : mode === 'files'
                              ? 'Show more files'
                              : mode === 'questions'
                                ? 'Show more questions'
                                : mode === 'prs'
                                  ? 'Show more pull requests'
                                  : 'Show more runs'}
                      </Button>
                    </p>
                  ) : null}
                  {scopeId && mode === 'all' && records.state === 'done' ? (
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
            {/* The one live region for the palette: mounted empty with the dialog, then filled,
                so every change of what the list shows is announced (the visible copies above
                carry no role of their own). */}
            <p className="sr-only" role="status">
              {announced}
            </p>
          </Combobox.Root>
        </DialogContent>
      </Dialog>
    </div>
  );
}
