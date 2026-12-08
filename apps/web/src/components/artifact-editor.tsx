'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ARTIFACT_EDIT_CONTENT_BYTES_MAX } from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import {
  compareEditAction,
  openEditAction,
  readRevisionAction,
  saveEditAction,
  type EditAddress,
  type EditComparison,
  type EditContent,
  type EditDocument,
} from '@/app/artifact-edit-actions';

/** One file the editor may open: a piece of the criterion's evidence. */
export interface EditableFile {
  /** The evidence ID: one exact source revision. */
  id: string;
  label: string;
  selection: Record<string, string>;
}

/** What the editor holds for one open file; switching files keeps every entry as it is. */
interface FileState {
  status: 'loading' | 'ready' | 'error';
  message?: string;
  doc?: EditDocument;
  /** The revision the buffer was opened from: the "Reviewing revision" and the save's If-Match. */
  base?: EditContent | null;
  buffer: string;
  /** A revision shown read-only from the history. */
  viewing?: EditContent | null;
  comparison?: EditComparison | null;
  compareFrom?: number;
  compareTo?: number;
  /** Set after a stale save: the newer head, kept beside the person's unsaved buffer. */
  conflict?: { head: EditContent | null; message: string } | null;
  notice?: string;
  error?: string;
  /** The idempotency key of the last save attempt of exactly this base and buffer. */
  attempt?: { key: string; base: number; content: string } | null;
  busy?: boolean;
}

const KIND: Record<string, string> = {
  text: 'Plain text',
  code: 'Code',
  markdown: 'Markdown (edited as source)',
  html: 'HTML (edited as source, never rendered)',
};
const INACCESSIBLE: [string, string] = [
  'You cannot open this file.',
  'No evidence bytes are recorded for it, they no longer match their recorded digest, or you may no longer read them.',
];
const STATE: Record<string, [string, string] | undefined> = {
  unsupported: [
    'Not editable text.',
    'Only UTF-8 text, code, Markdown and HTML can be edited as a successor. Images, binary files and links outside the platform cannot.',
  ],
  oversized: [
    'Too large to edit here.',
    `Files larger than ${(ARTIFACT_EDIT_CONTENT_BYTES_MAX / 1024).toLocaleString('en')} KiB are not opened for editing.`,
  ],
  stale: [
    'The task changed.',
    'The task moved to a newer version since this page was loaded. Reload the task to edit its evidence.',
  ],
  inaccessible: INACCESSIBLE,
};

const MARK = { add: '+', remove: '−', context: ' ' } as const;
const SR = { add: 'Added', remove: 'Removed', context: 'Unchanged' } as const;
const ROW = { add: 'bg-success/10', remove: 'bg-destructive/10', context: '' } as const;

const short = (sha: string) => sha.replace(/^sha256:/, '').slice(0, 12);
const revisionName = (n: number) => (n === 0 ? 'Revision 0 (reviewed source)' : `Revision ${n}`);
const fileName = (f: EditableFile, s?: FileState) => {
  const src = s?.doc?.source;
  if (!s?.doc || !src) return f.label;
  const name = s.doc.name ?? 'Stored artifact';
  return src.seq !== null ? `${name} (write ${src.seq})` : name;
};
const newKey = () => `edit-${crypto.randomUUID()}`;

function Status({ title, detail }: { title: string; detail: string }) {
  return (
    <div role="status" className="border-l-2 border-border-strong py-1 pl-4">
      <p className="m-0 font-medium">{title}</p>
      <p className="m-0 mt-1 text-muted-foreground">{detail}</p>
    </div>
  );
}

export function DiffView({
  c,
  label,
}: {
  c: Pick<EditComparison, 'identical' | 'diff'>;
  label: string;
}) {
  if (c.identical || !c.diff || c.diff.hunks.length === 0)
    return <p className="m-0 text-muted-foreground">No change: both revisions are identical.</p>;
  return (
    <div className="grid gap-1">
      <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
        {c.diff.added.toLocaleString('en')} added, {c.diff.removed.toLocaleString('en')} removed
        {c.diff.truncated ? '; showing the first lines only' : ''}
      </p>
      <div
        className="max-h-[24rem] overflow-auto border border-border"
        tabIndex={0}
        role="region"
        aria-label={`${label}, scrollable`}
      >
        <table className="w-full border-collapse font-mono text-[13px] leading-5">
          <caption className="sr-only">{label}</caption>
          {c.diff.hunks.map((h) => (
            <tbody key={`${h.oldStart}:${h.newStart}`}>
              {h.lines.map((l, i) => (
                <tr key={i} className={ROW[l.op]}>
                  <td className="w-10 pl-2 text-right align-top text-muted-foreground tabular-nums select-none">
                    {l.oldLine ?? ''}
                  </td>
                  <td className="w-10 pl-2 text-right align-top text-muted-foreground tabular-nums select-none">
                    {l.newLine ?? ''}
                  </td>
                  <td className="w-6 pl-2 text-center align-top select-none">
                    <span aria-hidden="true">{MARK[l.op]}</span>
                    <span className="sr-only">{SR[l.op]}</span>
                  </td>
                  <td className="pr-2 align-top whitespace-pre">{l.text}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>
    </div>
  );
}

/**
 * Cowork 22c (ADR-0233): edit the criterion's text evidence as a successor revision, beside the
 * reader. Several files can be open; switching keeps each file's reviewing revision and unsaved
 * text. File text is shown only as editor text (a textarea), never rendered. Saving needs the
 * revision the edit started from to still be the newest; otherwise the edit is kept, the newer
 * revision is compared with it, and the person decides. Accept and rework stay on the review.
 */
export function ArtifactEditor({
  tenantId,
  taskId,
  files,
  initial,
}: {
  tenantId: string;
  taskId: string;
  files: EditableFile[];
  /** The evidence the reader shows: opened first. */
  initial: string;
}) {
  const [active, setActive] = useState(initial);
  const [open, setOpen] = useState<Record<string, FileState>>({});
  const opening = useRef(new Set<string>());
  const textRef = useRef<HTMLTextAreaElement>(null);

  const address = useCallback(
    (id: string): EditAddress | null => {
      const f = files.find((x) => x.id === id);
      return f ? { tenantId, taskId, selection: f.selection } : null;
    },
    [files, tenantId, taskId],
  );
  const patch = (id: string, p: Partial<FileState>) =>
    setOpen((o) => ({ ...o, [id]: { ...(o[id] ?? { status: 'loading', buffer: '' }), ...p } }));

  const load = useCallback(
    async (id: string) => {
      const a = address(id);
      if (!a || opening.current.has(id)) return;
      opening.current.add(id);
      setOpen((o) => ({ ...o, [id]: { status: 'loading', buffer: '' } }));
      const r = await openEditAction(a);
      opening.current.delete(id);
      setOpen((o) => ({
        ...o,
        [id]: r.ok
          ? {
              status: 'ready',
              doc: r.doc,
              base: r.head,
              buffer: r.head?.text ?? '',
              compareFrom: 0,
              compareTo: r.doc.head?.revision ?? 0,
            }
          : { status: 'error', message: r.message, buffer: '' },
      }));
    },
    [address],
  );

  // The reader's evidence becomes the active file when it changes; open files keep their state.
  const [shown, setShown] = useState(initial);
  if (shown !== initial) {
    setShown(initial);
    setActive(initial);
  }
  useEffect(() => {
    if (!open[active] && files.some((f) => f.id === active)) void load(active);
  }, [active, open, files, load]);

  const s = open[active];
  const a = address(active);

  async function save() {
    if (!s?.doc?.source || !s.base || !a) return;
    const base = s.base.revision.revision;
    const same = s.attempt && s.attempt.base === base && s.attempt.content === s.buffer;
    const key = same && s.attempt ? s.attempt.key : newKey();
    const id = active;
    patch(id, { busy: true, error: '', notice: '', attempt: { key, base, content: s.buffer } });
    const r = await saveEditAction(a, {
      head: base,
      sourceSha256: s.doc.source.sha256,
      content: s.buffer,
      key,
    });
    if (r.ok) {
      const saved: EditContent = {
        documentId: r.doc?.documentId ?? null,
        editableKind: s.base.editableKind,
        revision: r.revision,
        text: s.buffer,
      };
      patch(id, {
        busy: false,
        doc: r.doc ?? s.doc,
        base: saved,
        attempt: null,
        conflict: null,
        comparison: null,
        compareFrom: base,
        compareTo: r.revision.revision,
        notice: `Saved as revision ${r.revision.revision}. The reviewed file and the criterion's evidence are unchanged.`,
      });
      return;
    }
    if (r.stale) {
      const headN = r.doc.head?.revision ?? 0;
      const c = await compareEditAction(a, base, headN);
      patch(id, {
        busy: false,
        doc: r.doc,
        conflict: { head: r.head, message: r.message },
        comparison: c.ok ? c.comparison : null,
        compareFrom: base,
        compareTo: headN,
      });
      return;
    }
    patch(id, { busy: false, error: r.message });
  }

  async function runCompare() {
    if (!s || !a || s.compareFrom === undefined || s.compareTo === undefined) return;
    const id = active;
    patch(id, { busy: true, error: '' });
    const c = await compareEditAction(a, s.compareFrom, s.compareTo);
    patch(id, c.ok ? { busy: false, comparison: c.comparison } : { busy: false, error: c.message });
  }

  async function view(n: number | null) {
    if (!a) return;
    const id = active;
    if (n === null) return patch(id, { viewing: null });
    const r = await readRevisionAction(a, n);
    patch(id, r.ok ? { viewing: r.content } : { error: r.message });
  }

  async function openNewer() {
    if (!s?.doc?.head || !a) return;
    const id = active;
    const r = await readRevisionAction(a, s.doc.head.revision);
    if (r.ok)
      patch(id, {
        base: r.content,
        buffer: r.content.text,
        conflict: null,
        attempt: null,
        notice: `Editing from revision ${r.content.revision.revision}.`,
      });
    else patch(id, { error: r.message });
    textRef.current?.focus();
  }

  function keepMine() {
    if (!s?.conflict?.head) return;
    // The person chose to put their edit on top of the newer revision: it becomes the base.
    patch(active, {
      base: s.conflict.head,
      conflict: null,
      attempt: null,
      notice: `Your edit now follows revision ${s.conflict.head.revision.revision}. Review it, then save.`,
    });
    textRef.current?.focus();
  }

  const doc = s?.doc;
  const file = files.find((f) => f.id === active);
  /** The reviewing revision, when the file is open as readable text. */
  const base =
    s?.status === 'ready' && doc && (doc.state === 'editable' || doc.state === 'read_only')
      ? (s.base ?? null)
      : null;
  const dirty = !!(s?.base && s.buffer !== s.base.text);
  const newer = base && doc?.head && doc.head.revision > base.revision.revision ? doc.head : null;
  const refusal = (doc && STATE[doc.state]) ?? INACCESSIBLE;

  return (
    <section aria-labelledby="edit-h" className="mt-4 grid min-w-0 gap-2">
      <h4 id="edit-h" className="m-0 text-sm font-medium">
        Edit as successor
      </h4>
      <p className="m-0 text-[13px] text-muted-foreground">
        Saving adds a new revision beside the reviewed file. The reviewed bytes, this criterion’s
        evidence and the review decision do not change.
      </p>

      {files.length > 1 && (
        <div role="group" aria-label="Open files" className="flex flex-wrap gap-2">
          {files.map((f) => {
            const st = open[f.id];
            const changed = !!(st?.base && st.buffer !== st.base.text);
            return (
              <Button
                key={f.id}
                type="button"
                size="sm"
                variant={f.id === active ? 'secondary' : 'outline'}
                aria-pressed={f.id === active}
                onClick={() => setActive(f.id)}
                className="h-auto max-w-full py-1 whitespace-normal"
              >
                {fileName(f, st)}
                {changed && <span className="text-muted-foreground"> · unsaved</span>}
              </Button>
            );
          })}
        </div>
      )}

      <div aria-live="polite" className="grid min-w-0 gap-2">
        {!s || s.status === 'loading' ? (
          <p role="status" className="m-0 text-muted-foreground">
            Opening the file…
          </p>
        ) : s.status === 'error' || !doc ? (
          <Status title="The file could not be opened." detail={s.message ?? 'Reload the task.'} />
        ) : !base ? (
          <Status title={refusal[0]} detail={refusal[1]} />
        ) : (
          <>
            <dl className="kv">
              <dt>File</dt>
              <dd className="min-w-0 break-words">
                {file ? fileName(file, s) : 'File'} ·{' '}
                {KIND[doc.editableKind ?? ''] ?? doc.editableKind}
              </dd>
              <dt>Reviewing revision</dt>
              <dd className="min-w-0 break-words">
                {revisionName(base.revision.revision)}{' '}
                <span className="digest">{short(base.revision.sha256)}</span>
              </dd>
              {newer && (
                <>
                  <dt>Newer revision</dt>
                  <dd className="min-w-0 break-words">
                    Revision {newer.revision}
                    {newer.savedAt
                      ? `, saved ${new Date(newer.savedAt).toLocaleString('en')}`
                      : ''}{' '}
                    {!s.conflict && (
                      <Button type="button" size="sm" variant="outline" onClick={openNewer}>
                        Edit from revision {newer.revision}
                      </Button>
                    )}
                  </dd>
                </>
              )}
            </dl>

            {s.conflict && (
              <div role="alert" className="grid gap-2 border-l-2 border-destructive py-1 pl-4">
                <p className="m-0 font-medium">Someone saved a newer revision.</p>
                <p className="m-0 text-muted-foreground">
                  {s.conflict.message} Below is what changed from revision {base.revision.revision}{' '}
                  to revision {doc.head?.revision}.
                </p>
                {s.comparison && (
                  <DiffView
                    c={s.comparison}
                    label={`Changes from revision ${s.comparison.base.revision} to ${s.comparison.head.revision}`}
                  />
                )}
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" onClick={keepMine} disabled={!s.conflict.head}>
                    Put my edit on top of revision {doc.head?.revision}
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={openNewer}>
                    Discard my edit and open revision {doc.head?.revision}
                  </Button>
                </div>
              </div>
            )}

            <label htmlFor="edit-text" className="text-[13px] font-medium">
              {doc.canSave ? 'Text' : 'Text (read-only: you may read but not change this task)'}
            </label>
            <textarea
              id="edit-text"
              ref={textRef}
              value={s.buffer}
              readOnly={!doc.canSave}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              rows={16}
              onChange={(e) => patch(active, { buffer: e.target.value, notice: '' })}
              className="w-full min-w-0 resize-y border border-border bg-background p-2 font-mono text-[13px] leading-5"
            />
            <div className="flex flex-wrap items-center gap-2">
              {doc.canSave && (
                <Button
                  type="button"
                  onClick={save}
                  disabled={!dirty || !!s.busy || !!s.conflict}
                  aria-disabled={!dirty || !!s.busy || !!s.conflict}
                >
                  {s.busy ? 'Saving…' : 'Save successor'}
                </Button>
              )}
              {dirty && <span className="text-[13px] text-muted-foreground">Unsaved changes</span>}
            </div>
            <p role="status" className="m-0 text-[13px] text-muted-foreground">
              {s.notice ?? ''}
            </p>
            {s.error && (
              <p role="alert" className="m-0 text-[13px] text-destructive">
                {s.error}
              </p>
            )}

            <fieldset className="grid gap-2 border-0 p-0">
              <legend className="text-[13px] font-medium">Compare</legend>
              <div className="flex flex-wrap items-end gap-2">
                {(['compareFrom', 'compareTo'] as const).map((k) => (
                  <label key={k} className="grid gap-1 text-[13px]">
                    {k === 'compareFrom' ? 'From' : 'To'}
                    <select
                      value={s[k] ?? 0}
                      onChange={(e) => patch(active, { [k]: Number(e.target.value) })}
                    >
                      {doc.revisions.map((r) => (
                        <option key={r.revision} value={r.revision}>
                          {revisionName(r.revision)}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
                <Button type="button" size="sm" variant="outline" onClick={runCompare}>
                  Compare
                </Button>
              </div>
              {s.comparison && !s.conflict && (
                <DiffView
                  c={s.comparison}
                  label={`Changes from revision ${s.comparison.base.revision} to ${s.comparison.head.revision}`}
                />
              )}
            </fieldset>

            <details>
              <summary className="text-[13px]">History ({doc.revisions.length} revisions)</summary>
              <ul className="m-0 mt-2 grid list-none gap-1 p-0 text-[13px]">
                {doc.revisions.map((r) => (
                  <li key={r.revision} className="flex flex-wrap items-baseline gap-x-2">
                    <span>{revisionName(r.revision)}</span>
                    <span className="digest">{short(r.sha256)}</span>
                    {r.savedAt && (
                      <span className="text-muted-foreground">
                        saved {new Date(r.savedAt).toLocaleString('en')}
                      </span>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => view(r.revision)}
                    >
                      Show
                    </Button>
                  </li>
                ))}
              </ul>
              {s.viewing && (
                <div className="mt-2 grid gap-1">
                  <div className="flex items-baseline gap-2 text-[13px]">
                    <span className="font-medium">{revisionName(s.viewing.revision.revision)}</span>
                    <Button type="button" size="xs" variant="ghost" onClick={() => view(null)}>
                      Hide
                    </Button>
                  </div>
                  <pre className="m-0 max-h-[24rem] overflow-auto border border-border p-3 text-[13px] whitespace-pre-wrap break-words">
                    {s.viewing.text}
                  </pre>
                </div>
              )}
            </details>
          </>
        )}
      </div>
    </section>
  );
}
