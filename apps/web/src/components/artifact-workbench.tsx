'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { ARTIFACT_WORKBENCH_TABS_MAX, tabLabel } from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { DiffView } from '@/components/artifact-editor';
import { WorkbenchViewers } from '@/components/workbench-viewers';
import { readRevisionAction, saveEditAction, type EditAddress } from '@/app/artifact-edit-actions';
import {
  compareSnapshotAction,
  createSnapshotAction,
  discardDraftAction,
  listSnapshotsAction,
  loadWorkbenchAction,
  restoreSnapshotAction,
  storeDraftAction,
  updateWorkbenchAction,
  type Snapshot,
  type SnapshotComparison,
  type Workbench,
  type WorkbenchTab,
  type WorkbenchUpdate,
} from '@/app/artifact-workbench-actions';

type Pane = 'primary' | 'secondary';
type Sel = WorkbenchTab['selection'];

/** The text a tab holds in this page: what it was opened from and what the person typed. */
interface Buffer {
  status: 'loading' | 'ready' | 'error';
  /** The edit revision the text was opened from (the save's If-Match). */
  base: number;
  baseText: string;
  text: string;
  message?: string;
  notice?: string;
  error?: string;
  busy?: boolean;
  /** Set after a stale save: the person's text is kept, the newer head named. */
  conflict?: string | undefined;
  /** The idempotency key of the last save attempt of exactly this base and text. */
  attempt?: { key: string; base: number; text: string } | null;
}

const DRAFT_DELAY_MS = 1_000;
const newKey = (p: string) => `${p}-${crypto.randomUUID()}`;
const query = (s: Sel): Record<string, string> => {
  const q: Record<string, string> = { position: String(s.position), criterion: s.criterion };
  if (s.taskVersion != null) q.taskVersion = String(s.taskVersion);
  if (s.transitionId != null) q.transitionId = s.transitionId;
  if (s.evidenceId != null) q.evidenceId = s.evidenceId;
  return q;
};
const sameSel = (a: Sel, b: Sel) => JSON.stringify(query(a)) === JSON.stringify(query(b));
const revisionName = (n: number) => (n === 0 ? 'Revision 0 (reviewed source)' : `Revision ${n}`);
const short = (sha: string) => sha.replace(/^sha256:/, '').slice(0, 12);
const STATE: Record<string, string> = {
  unsupported: 'This evidence is not editable text.',
  oversized: 'This file is too large to edit here.',
  stale:
    'The task or its evidence changed since this tab was opened. Close it and open the evidence again.',
  inaccessible:
    'You cannot open this tab now: its evidence is gone or you may no longer read it. Any draft is kept but not shown.',
};

/** The input a layout update sends for a tab. */
const asInput = (t: WorkbenchTab, over: Partial<WorkbenchUpdate['tabs'][number]> = {}) => ({
  tabId: t.tabId,
  pane: t.pane,
  pinned: t.pinned,
  taskId: t.taskId,
  selection: t.selection,
  selectedRevision: t.selectedRevision,
  ...over,
});

function useNarrow() {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const m = window.matchMedia('(max-width: 767px)');
    const on = () => setNarrow(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
}

/**
 * Cowork 22d (ADR-0233): the person's workbench in this project, beside the criterion reader.
 * Pinned tabs and their layout survive reload; each tab keeps its own revision and a recoverable
 * draft; closing a tab with unsaved changes asks Save, Discard draft or Cancel close. A snapshot
 * names one revision; restoring it needs a fresh comparison with the current head and saves a
 * checked successor. On a phone there is one pane and a tab switcher.
 */
export function ArtifactWorkbenchPanel({
  tenantId,
  projectId,
  pin,
}: {
  tenantId: string;
  projectId: string;
  /** The evidence the reader shows, which can be pinned as a tab. */
  pin: { taskId: string; selection: Sel; label: string } | null;
}) {
  const [wb, setWb] = useState<Workbench | null>(null);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [buffers, setBuffers] = useState<Record<string, Buffer>>({});
  const [closing, setClosing] = useState<WorkbenchTab | null>(null);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const narrow = useNarrow();
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const textRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});

  const address = (t: WorkbenchTab): EditAddress => ({
    tenantId,
    taskId: t.taskId,
    selection: query(t.selection),
  });
  const patch = (id: string, p: Partial<Buffer>) =>
    setBuffers((b) => ({
      ...b,
      [id]: { ...(b[id] ?? { status: 'loading', base: 0, baseText: '', text: '' }), ...p },
    }));

  /** Open a tab's text: its kept draft, or the revision it shows. */
  const fill = useCallback(
    async (t: WorkbenchTab) => {
      if (t.state !== 'editable' && t.state !== 'read_only') return;
      const r = await readRevisionAction(
        { tenantId, taskId: t.taskId, selection: query(t.selection) },
        t.draft ? t.draft.baseRevision : t.selectedRevision,
      );
      setBuffers((b) => ({
        ...b,
        [t.tabId]: r.ok
          ? {
              status: 'ready',
              base: r.content.revision.revision,
              baseText: r.content.text,
              text: t.draft ? t.draft.text : r.content.text,
              notice: t.draft
                ? `Recovered your unsaved draft from ${new Date(t.draft.updatedAt).toLocaleString('en')}.`
                : '',
            }
          : { status: 'error', base: 0, baseText: '', text: '', message: r.message },
      }));
    },
    [tenantId],
  );

  const refreshSnapshots = useCallback(async () => {
    const r = await listSnapshotsAction(tenantId, projectId);
    if (r.ok) setSnapshots(r.items);
  }, [tenantId, projectId]);

  useEffect(() => {
    let live = true;
    void (async () => {
      const r = await loadWorkbenchAction(tenantId, projectId);
      if (!live) return;
      if (!r.ok) return setLoadError(r.message);
      setWb(r.workbench);
      await Promise.all(r.workbench.tabs.map(fill));
      await refreshSnapshots();
    })();
    return () => {
      live = false;
    };
  }, [tenantId, projectId, fill, refreshSnapshots]);

  async function update(next: Omit<WorkbenchUpdate, 'tabs'> & { tabs: WorkbenchUpdate['tabs'] }) {
    if (!wb) return false;
    const r = await updateWorkbenchAction(tenantId, projectId, wb.revision, next);
    if (r.ok) {
      setWb(r.workbench);
      setMessage('');
      return true;
    }
    if (r.kind === 'changed') {
      if (r.workbench) setWb(r.workbench);
      setMessage(`${r.message} Try again.`);
    } else if (r.kind === 'dirty') {
      const t = wb.tabs.find((x) => r.tabIds.includes(x.tabId));
      if (t) setClosing(t);
      setMessage(r.message);
    } else setMessage(r.message);
    return false;
  }

  const active = (p: Pane) => wb?.active[p] ?? null;
  const layout = (tabs: WorkbenchUpdate['tabs'], over: Partial<WorkbenchUpdate> = {}) => {
    const pick = (p: Pane) => {
      const cur = over.active?.[p] ?? active(p);
      const inPane = tabs.filter((t) => t.pane === p);
      return inPane.some((t) => t.tabId === cur) ? cur : (inPane[0]?.tabId ?? null);
    };
    return {
      split: over.split ?? wb?.split ?? 'single',
      tabs,
      active: { primary: pick('primary'), secondary: pick('secondary') },
      ...(over.discardDrafts ? { discardDrafts: over.discardDrafts } : {}),
    };
  };

  async function pinCurrent() {
    if (!wb || !pin) return;
    const existing = wb.tabs.find(
      (t) => t.taskId === pin.taskId && sameSel(t.selection, pin.selection),
    );
    if (existing) {
      await update(
        layout(
          wb.tabs.map((t) => asInput(t)),
          { active: { ...wb.active, [existing.pane]: existing.tabId } },
        ),
      );
      return;
    }
    const pane: Pane = wb.split === 'split' && !narrow ? 'secondary' : 'primary';
    const tabId = crypto.randomUUID();
    const tabs = [
      ...wb.tabs.map((t) => asInput(t)),
      {
        tabId,
        pane,
        pinned: true,
        taskId: pin.taskId,
        selection: pin.selection,
        selectedRevision: 0,
      },
    ];
    const ok = await update(layout(tabs, { active: { ...wb.active, [pane]: tabId } }));
    if (ok) {
      const r = await loadWorkbenchAction(tenantId, projectId);
      const t = r.ok ? r.workbench.tabs.find((x) => x.tabId === tabId) : undefined;
      if (t) await fill(t);
    }
  }

  function onType(t: WorkbenchTab, text: string) {
    patch(t.tabId, { text, notice: '' });
    const b = buffers[t.tabId];
    if (!b || !t.canSave) return;
    clearTimeout(timers.current[t.tabId]);
    timers.current[t.tabId] = setTimeout(() => {
      void (async () => {
        const r = await storeDraftAction(tenantId, projectId, t.tabId, {
          baseRevision: b.base,
          content: text,
        });
        patch(t.tabId, r.ok ? { notice: 'Draft kept.', error: '' } : { error: r.message });
      })();
    }, DRAFT_DELAY_MS);
  }

  /** Save a tab's text as a successor (22c), then drop its draft and show the new revision. */
  async function save(t: WorkbenchTab): Promise<boolean> {
    const b = buffers[t.tabId];
    if (!b || !t.source) return false;
    clearTimeout(timers.current[t.tabId]);
    const same = b.attempt && b.attempt.base === b.base && b.attempt.text === b.text;
    const key = same && b.attempt ? b.attempt.key : newKey('edit');
    patch(t.tabId, { busy: true, error: '', attempt: { key, base: b.base, text: b.text } });
    const r = await saveEditAction(address(t), {
      head: b.base,
      sourceSha256: t.source.sha256,
      content: b.text,
      key,
    });
    if (!r.ok) {
      patch(
        t.tabId,
        r.stale
          ? { busy: false, conflict: `${r.message} Your text is kept here and as a draft.` }
          : { busy: false, error: r.message },
      );
      return false;
    }
    await discardDraftAction(tenantId, projectId, t.tabId);
    patch(t.tabId, {
      busy: false,
      base: r.revision.revision,
      baseText: b.text,
      attempt: null,
      conflict: undefined,
      notice: `Saved as revision ${r.revision.revision}. The reviewed file and the criterion’s evidence are unchanged.`,
    });
    if (wb)
      await update(
        layout(
          wb.tabs.map((x) =>
            asInput(x, x.tabId === t.tabId ? { selectedRevision: r.revision.revision } : {}),
          ),
        ),
      );
    return true;
  }

  /**
   * Move a tab to its newest revision: keep the person's text on top of it (their explicit
   * decision after a newer save), or discard it and open the newest text.
   */
  async function rebase(t: WorkbenchTab, keepText: boolean) {
    if (!t.head || !wb) return;
    const r = await readRevisionAction(address(t), t.head.revision);
    if (!r.ok) return patch(t.tabId, { error: r.message });
    const b = buffers[t.tabId];
    patch(t.tabId, {
      base: r.content.revision.revision,
      baseText: r.content.text,
      text: keepText && b ? b.text : r.content.text,
      conflict: undefined,
      attempt: null,
      notice: keepText
        ? `Your text now follows revision ${r.content.revision.revision}. Review it, then save.`
        : `Showing revision ${r.content.revision.revision}.`,
    });
    if (!keepText) await discardDraftAction(tenantId, projectId, t.tabId);
    else if (b)
      await storeDraftAction(tenantId, projectId, t.tabId, {
        baseRevision: r.content.revision.revision,
        content: b.text,
      });
    await update(
      layout(
        wb.tabs.map((x) =>
          asInput(x, x.tabId === t.tabId ? { selectedRevision: r.content.revision.revision } : {}),
        ),
      ),
    );
    textRefs.current[t.tabId]?.focus();
  }

  /** Close a tab; a tab with unsaved text first asks Save, Discard draft or Cancel close. */
  async function close(t: WorkbenchTab, decision?: 'save' | 'discard_draft') {
    if (!wb) return;
    const b = buffers[t.tabId];
    const dirty = !!b && b.status === 'ready' && b.text !== b.baseText;
    if (!decision && (dirty || t.draft)) return setClosing(t);
    if (decision === 'save' && !(await save(t))) return setClosing(null);
    setClosing(null);
    clearTimeout(timers.current[t.tabId]);
    const left = wb.tabs.filter((x) => x.tabId !== t.tabId).map((x) => asInput(x));
    const ok = await update(
      layout(left, decision === 'discard_draft' ? { discardDrafts: [t.tabId] } : {}),
    );
    if (ok) setBuffers(({ [t.tabId]: _gone, ...rest }) => rest);
  }

  async function toggleSplit() {
    if (!wb) return;
    const split = wb.split === 'split' ? 'single' : 'split';
    // Leaving split view moves every tab into the one pane, in order.
    const tabs = wb.tabs.map((t) => asInput(t, split === 'single' ? { pane: 'primary' } : {}));
    await update(layout(tabs, { split }));
  }

  if (loadError)
    return (
      <p role="status" className="m-0 mt-4 text-muted-foreground">
        Workbench: {loadError}
      </p>
    );
  if (!wb)
    return (
      <p role="status" className="m-0 mt-4 text-muted-foreground">
        Opening your workbench…
      </p>
    );

  const panes: Pane[] = wb.split === 'split' && !narrow ? ['primary', 'secondary'] : ['primary'];
  const tabsOf = (p: Pane) => (panes.length === 1 ? wb.tabs : wb.tabs.filter((t) => t.pane === p));
  const shownIn = (p: Pane) => {
    const list = tabsOf(p);
    const want = panes.length === 1 ? (active('primary') ?? active('secondary')) : active(p);
    return list.find((t) => t.tabId === want) ?? list[0] ?? null;
  };
  const choose = (p: Pane, t: WorkbenchTab) =>
    update(
      layout(
        wb.tabs.map((x) => asInput(x)),
        { active: { ...wb.active, [panes.length === 1 ? t.pane : p]: t.tabId } },
      ),
    );
  const isDirty = (t: WorkbenchTab) => {
    const b = buffers[t.tabId];
    return (!!b && b.status === 'ready' && b.text !== b.baseText) || !!t.draft;
  };

  return (
    <section aria-labelledby="workbench-h" className="mt-6 grid min-w-0 gap-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2">
        <h4 id="workbench-h" className="m-0 text-sm font-medium">
          Workbench
        </h4>
        <p className="m-0 text-[13px] text-muted-foreground">
          Your tabs in this project, kept for you only. Drafts are kept for 30 days.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {pin && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={pinCurrent}
            disabled={wb.tabs.length >= ARTIFACT_WORKBENCH_TABS_MAX}
          >
            Pin “{pin.label}” as a tab
          </Button>
        )}
        {!narrow && wb.tabs.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-pressed={wb.split === 'split'}
            onClick={toggleSplit}
          >
            Split view
          </Button>
        )}
      </div>
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        {message}
      </p>

      {wb.tabs.length === 0 ? (
        <p className="m-0 text-muted-foreground">
          No tabs yet. Pin evidence to keep it open here across reloads.
        </p>
      ) : (
        <div
          className={
            panes.length === 2 ? 'grid min-w-0 gap-4 md:grid-cols-2' : 'grid min-w-0 gap-4'
          }
        >
          {panes.map((p) => (
            <PaneView
              key={p}
              pane={p}
              label={panes.length === 1 ? 'Tabs' : p === 'primary' ? 'Left pane' : 'Right pane'}
              tabs={tabsOf(p)}
              shown={shownIn(p)}
              narrow={narrow}
              split={panes.length === 2}
              buffers={buffers}
              isDirty={isDirty}
              viewers={(t) =>
                t.source && (
                  <WorkbenchViewers
                    key={t.tabId}
                    tenantId={tenantId}
                    projectId={projectId}
                    taskId={t.taskId}
                    selection={query(t.selection)}
                    path={t.source.path}
                    mime={t.source.mime}
                  />
                )
              }
              onChoose={(t) => void choose(p, t)}
              onClose={(t) => void close(t)}
              onPin={(t) =>
                void update(
                  layout(
                    wb.tabs.map((x) =>
                      asInput(x, x.tabId === t.tabId ? { pinned: !t.pinned } : {}),
                    ),
                  ),
                )
              }
              onMove={(t) =>
                void update(
                  layout(
                    wb.tabs.map((x) =>
                      asInput(
                        x,
                        x.tabId === t.tabId
                          ? { pane: t.pane === 'primary' ? 'secondary' : 'primary' }
                          : {},
                      ),
                    ),
                  ),
                )
              }
              onType={onType}
              onSave={(t) => void save(t)}
              onRebase={(t, keep) => void rebase(t, keep)}
              textRef={(id, el) => {
                textRefs.current[id] = el;
              }}
            />
          ))}
        </div>
      )}

      <Snapshots
        tenantId={tenantId}
        projectId={projectId}
        items={snapshots}
        tabs={wb.tabs}
        shown={shownIn('primary')}
        buffers={buffers}
        onChanged={refreshSnapshots}
        onRestored={async (t) => {
          const r = await loadWorkbenchAction(tenantId, projectId);
          if (r.ok) setWb(r.workbench);
          return t;
        }}
      />

      <AlertDialog open={closing !== null} onOpenChange={(open) => !open && setClosing(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Close a tab with unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              {closing ? tabLabel(closing) : ''} has changes that are not saved as a revision. Save
              them as a successor, discard the draft, or keep the tab open.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel close</AlertDialogCancel>
            <Button
              type="button"
              variant="outline"
              onClick={() => closing && void close(closing, 'discard_draft')}
            >
              Discard draft
            </Button>
            <Button
              type="button"
              onClick={() => closing && void close(closing, 'save')}
              disabled={!closing?.canSave}
            >
              Save
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function PaneView({
  pane,
  label,
  tabs,
  shown,
  narrow,
  split,
  buffers,
  isDirty,
  onChoose,
  onClose,
  onPin,
  onMove,
  onType,
  onSave,
  onRebase,
  textRef,
  viewers,
}: {
  pane: Pane;
  label: string;
  tabs: WorkbenchTab[];
  shown: WorkbenchTab | null;
  narrow: boolean;
  split: boolean;
  buffers: Record<string, Buffer>;
  isDirty: (t: WorkbenchTab) => boolean;
  onChoose: (t: WorkbenchTab) => void;
  onClose: (t: WorkbenchTab) => void;
  onPin: (t: WorkbenchTab) => void;
  onMove: (t: WorkbenchTab) => void;
  onType: (t: WorkbenchTab, text: string) => void;
  onSave: (t: WorkbenchTab) => void;
  onRebase: (t: WorkbenchTab, keepText: boolean) => void;
  textRef: (id: string, el: HTMLTextAreaElement | null) => void;
  /** Cowork 22e: the qualified viewers of the tab's evidence (independent of its text). */
  viewers: (t: WorkbenchTab) => ReactNode;
}) {
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const panelId = `wb-panel-${pane}`;
  const name = (t: WorkbenchTab) => `${tabLabel(t)}${isDirty(t) ? ' · unsaved' : ''}`;
  function onKey(e: KeyboardEvent<HTMLButtonElement>, i: number) {
    const n = tabs.length;
    const to =
      e.key === 'ArrowRight'
        ? (i + 1) % n
        : e.key === 'ArrowLeft'
          ? (i - 1 + n) % n
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? n - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    tabRefs.current[to]?.focus();
    const t = tabs[to];
    if (t) onChoose(t);
  }
  const b = shown ? buffers[shown.tabId] : undefined;
  const readable = shown && (shown.state === 'editable' || shown.state === 'read_only');
  const dirty = !!b && b.status === 'ready' && b.text !== b.baseText;
  const newer = shown?.head && b && shown.head.revision > b.base ? shown.head.revision : null;

  return (
    <div className="grid min-w-0 content-start gap-2">
      {narrow ? (
        <label className="grid gap-1 text-[13px]">
          Open tab
          <select
            value={shown?.tabId ?? ''}
            onChange={(e) => {
              const t = tabs.find((x) => x.tabId === e.target.value);
              if (t) onChoose(t);
            }}
          >
            {tabs.map((t) => (
              <option key={t.tabId} value={t.tabId}>
                {name(t)}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <div
          role="tablist"
          aria-label={label}
          className="flex flex-wrap gap-1 border-b border-border"
        >
          {tabs.map((t, i) => (
            <button
              key={t.tabId}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`wb-tab-${t.tabId}`}
              aria-selected={t.tabId === shown?.tabId}
              aria-controls={panelId}
              tabIndex={t.tabId === shown?.tabId ? 0 : -1}
              onClick={() => onChoose(t)}
              onKeyDown={(e) => onKey(e, i)}
              className={`max-w-full rounded-none border-x-0 border-t-0 bg-transparent px-2 py-1 text-left text-[13px] break-words ${t.tabId === shown?.tabId ? 'border-b-2 border-accent-mark font-medium text-foreground' : 'border-b-0 font-normal text-muted-foreground'}`}
            >
              {t.pinned && <span className="text-muted-foreground">Pinned · </span>}
              {name(t)}
            </button>
          ))}
        </div>
      )}

      {shown && (
        <div
          role={narrow ? 'region' : 'tabpanel'}
          id={panelId}
          aria-labelledby={narrow ? undefined : `wb-tab-${shown.tabId}`}
          aria-label={narrow ? tabLabel(shown) : undefined}
          className="grid min-w-0 gap-2"
        >
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onPin(shown)}
              aria-pressed={shown.pinned}
            >
              {shown.pinned ? 'Unpin' : 'Pin'}
            </Button>
            {split && (
              <Button type="button" size="xs" variant="ghost" onClick={() => onMove(shown)}>
                Move to the {pane === 'primary' ? 'right' : 'left'} pane
              </Button>
            )}
            <Button type="button" size="xs" variant="ghost" onClick={() => onClose(shown)}>
              Close tab
            </Button>
          </div>
          {!readable ? (
            <p
              role="status"
              className="m-0 border-l-2 border-border-strong py-1 pl-4 text-muted-foreground"
            >
              {STATE[shown.state] ?? STATE.inaccessible}
            </p>
          ) : !b || b.status === 'loading' ? (
            <p role="status" className="m-0 text-muted-foreground">
              Opening the file…
            </p>
          ) : b.status === 'error' ? (
            <p role="status" className="m-0 text-muted-foreground">
              {b.message}
            </p>
          ) : (
            <>
              <dl className="kv">
                <dt>Editing from</dt>
                <dd className="min-w-0 break-words">
                  {revisionName(b.base)}
                  {shown.source && <span className="digest"> {short(shown.source.sha256)}</span>}
                </dd>
                {newer !== null && (
                  <>
                    <dt>Newest</dt>
                    <dd className="grid gap-1">
                      <span>Revision {newer}: saved after the revision you are editing from.</span>
                      <span className="flex flex-wrap gap-2">
                        {dirty && shown.canSave && (
                          <Button type="button" size="xs" onClick={() => onRebase(shown, true)}>
                            Put my text on top of revision {newer}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => onRebase(shown, false)}
                        >
                          {dirty
                            ? `Discard my text and open revision ${newer}`
                            : `Open revision ${newer}`}
                        </Button>
                      </span>
                    </dd>
                  </>
                )}
              </dl>
              {b.conflict && (
                <p role="alert" className="m-0 border-l-2 border-destructive py-1 pl-4">
                  {b.conflict}
                </p>
              )}
              <label htmlFor={`wb-text-${shown.tabId}`} className="text-[13px] font-medium">
                {shown.canSave ? 'Text' : 'Text (read-only: you may read but not change this task)'}
              </label>
              <textarea
                id={`wb-text-${shown.tabId}`}
                ref={(el) => textRef(shown.tabId, el)}
                value={b.text}
                readOnly={!shown.canSave}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                rows={14}
                onChange={(e) => onType(shown, e.target.value)}
                className="w-full min-w-0 resize-y border border-border bg-background p-2 font-mono text-[13px] leading-5"
              />
              <div className="flex flex-wrap items-center gap-2">
                {shown.canSave && (
                  <Button type="button" onClick={() => onSave(shown)} disabled={!dirty || !!b.busy}>
                    {b.busy ? 'Saving…' : 'Save successor'}
                  </Button>
                )}
                {dirty && (
                  <span className="text-[13px] text-muted-foreground">Unsaved changes</span>
                )}
              </div>
              <p role="status" className="m-0 text-[13px] text-muted-foreground">
                {b.notice ?? ''}
              </p>
              {b.error && (
                <p role="alert" className="m-0 text-[13px] text-destructive">
                  {b.error}
                </p>
              )}
            </>
          )}
          {viewers(shown)}
        </div>
      )}
    </div>
  );
}

function Snapshots({
  tenantId,
  projectId,
  items,
  tabs,
  shown,
  buffers,
  onChanged,
  onRestored,
}: {
  tenantId: string;
  projectId: string;
  items: Snapshot[];
  tabs: WorkbenchTab[];
  shown: WorkbenchTab | null;
  buffers: Record<string, Buffer>;
  onChanged: () => Promise<void>;
  onRestored: (snapshotId: string) => Promise<string>;
}) {
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [compared, setCompared] = useState<Record<string, SnapshotComparison>>({});
  const [keys, setKeys] = useState<Record<string, string>>({});
  const compareRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const b = shown ? buffers[shown.tabId] : undefined;
  const canSnap =
    shown && (shown.state === 'editable' || shown.state === 'read_only') && b?.status === 'ready';

  async function take() {
    if (!shown || !b) return;
    setError('');
    const r = await createSnapshotAction(tenantId, projectId, {
      tabId: shown.tabId,
      revision: b.base,
      name: name.trim(),
    });
    if (!r.ok) return setError(r.message);
    setName('');
    setNote(`Snapshot “${r.snapshot.name}” names ${revisionName(r.snapshot.revision)}.`);
    await onChanged();
  }

  async function compare(s: Snapshot) {
    setError('');
    const r = await compareSnapshotAction(tenantId, projectId, s.snapshotId);
    if (!r.ok) return setError(r.message);
    setCompared((c) => ({ ...c, [s.snapshotId]: r.comparison }));
  }

  async function restore(s: Snapshot) {
    const c = compared[s.snapshotId];
    if (!c) return;
    const k = `${s.snapshotId}:${c.head.revision}`;
    const key = keys[k] ?? newKey('restore');
    setKeys((x) => ({ ...x, [k]: key }));
    const r = await restoreSnapshotAction(tenantId, projectId, {
      snapshotId: s.snapshotId,
      head: c.head.revision,
      snapshotSha256: s.sha256,
      key,
    });
    if (r.ok) {
      setCompared(({ [s.snapshotId]: _done, ...rest }) => rest);
      setNote(
        r.receipt.state === 'restored'
          ? `Restored “${s.name}” as revision ${r.receipt.successor?.revision}, on top of revision ${r.receipt.checkedHead.revision}.`
          : `Revision ${r.receipt.checkedHead.revision} already holds “${s.name}”. Nothing was saved.`,
      );
      await onRestored(s.snapshotId);
      return;
    }
    if (r.stale) {
      // The comparison is out of date: drop it and return focus to Compare. Typed text is kept.
      setCompared(({ [s.snapshotId]: _old, ...rest }) => rest);
      setError(`${r.message} Compare again before restoring.`);
      compareRefs.current[s.snapshotId]?.focus();
      return;
    }
    setError(r.message);
  }

  const tabName = (s: Snapshot) => {
    const t = tabs.find((x) => x.taskId === s.taskId && sameSel(x.selection, s.selection));
    return t ? tabLabel({ ...t, selectedRevision: s.revision }) : revisionName(s.revision);
  };

  return (
    <section aria-labelledby="snap-h" className="grid min-w-0 gap-2">
      <h5 id="snap-h" className="m-0 text-[13px] font-medium">
        Snapshots
      </h5>
      {canSnap && b && shown?.canSave && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void take();
          }}
        >
          <label className="grid gap-1 text-[13px]">
            Name a snapshot of {revisionName(b.base).toLowerCase()} in “{tabLabel(shown)}”
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              required
            />
          </label>
          <Button type="submit" size="sm" variant="outline" disabled={!name.trim()}>
            Take snapshot
          </Button>
        </form>
      )}
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        {note}
      </p>
      {error && (
        <p role="alert" className="m-0 text-[13px] text-destructive">
          {error}
        </p>
      )}
      {items.length === 0 ? (
        <p className="m-0 text-[13px] text-muted-foreground">No snapshots yet.</p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0 text-[13px]">
          {items.map((s) => {
            const c = compared[s.snapshotId];
            const readable = s.state === 'editable' || s.state === 'read_only';
            return (
              <li key={s.snapshotId} className="grid min-w-0 gap-1 border-l-2 border-border pl-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium break-words">{s.name}</span>
                  <span className="text-muted-foreground break-words">{tabName(s)}</span>
                  <span className="digest">{short(s.sha256)}</span>
                </div>
                {!readable ? (
                  <p className="m-0 text-muted-foreground">
                    {STATE[s.state] ?? STATE.inaccessible}
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      ref={(el) => {
                        compareRefs.current[s.snapshotId] = el;
                      }}
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void compare(s)}
                    >
                      Compare with the newest revision
                    </Button>
                    {s.state === 'editable' && (
                      <Button
                        type="button"
                        size="xs"
                        onClick={() => void restore(s)}
                        disabled={!c}
                        aria-disabled={!c}
                      >
                        {c
                          ? `Restore on top of revision ${c.head.revision}`
                          : 'Restore (compare first)'}
                      </Button>
                    )}
                  </div>
                )}
                {c && (
                  <DiffView
                    c={c}
                    label={`Changes from snapshot “${s.name}” to revision ${c.head.revision}`}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
