'use client';
import type { GitAction, GitChangePreview, GitIndexAttempt, GitWorktree } from '@aicos/contracts';
import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { DiffView } from '@/components/artifact-editor';
import { Button } from '@/components/ui/button';
import { confirmGitAction, previewGitAction, reinspectGitAction } from './git-actions';

type Availability = GitIndexAttempt['mutationAvailability'];

const UNAVAILABLE: Record<Exclude<Availability, 'available'>, string> = {
  not_permitted:
    'This project has no publish grant for this folder, or your role cannot change files: you can inspect only.',
  unsupported: 'This folder’s installation cannot change Git indexes: you can inspect only.',
  unavailable: 'Write-back to private folders is not qualified on this deployment.',
};

const REASON: Record<string, string> = {
  binary: 'binary: no exact text diff',
  truncated: 'too large for an exact diff',
  conflicted: 'conflicted: resolve it in Git first',
  submodule: 'submodule',
  symlink: 'link',
  unsupported: 'unsupported entry',
  unreadable: 'unreadable on the installation',
};

const STATE = (s: string) =>
  s === 'absent'
    ? 'absent'
    : s.startsWith('sha256:')
      ? `bytes ${s.slice(7, 19)}`
      : `blob ${s.slice(12, 24)}`;

/**
 * Cowork 10c: select changed paths of one worktree, review the exact change (diff, before and
 * after) and confirm it. Discarding names the path, what is lost and the version it returns to;
 * removing an untracked file needs its name typed. A stale review keeps the selection for a
 * fresh inspection.
 */
export function GitWorktreeReview({
  tenantId,
  companyId,
  projectId,
  rootHandle,
  inspectionId,
  worktree,
  availability,
  initial,
  changeHref,
}: {
  tenantId: string;
  companyId: string;
  projectId: string;
  rootHandle: string;
  inspectionId: string;
  worktree: GitWorktree;
  availability: Availability;
  initial: { action: string | undefined; paths: string[] };
  changeHref: string;
}) {
  const id = useId();
  const messageRef = useRef<HTMLParagraphElement>(null);
  const reviewRef = useRef<HTMLHeadingElement>(null);
  const idem = useRef(crypto.randomUUID());
  const known = new Set(worktree.entries.map((e) => e.path));
  const [selected, setSelected] = useState<Set<string>>(
    new Set(initial.paths.filter((p) => known.has(p))),
  );
  const [preview, setPreview] = useState<GitChangePreview | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [error, setError] = useState<{ text: string; stale: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState<string | null>(null);
  // Focus moves only after React commits the element it targets: a state update made after an
  // awaited server action renders later than a microtask, so the ref would still be empty.
  const [focusTo, setFocusTo] = useState<{ el: 'message' | 'review' } | null>(null);
  useEffect(() => {
    if (!focusTo) return;
    (focusTo.el === 'message' ? messageRef : reviewRef).current?.focus();
  }, [focusTo]);
  const editable = availability === 'available' && !queued;
  const changeable = worktree.entries.filter((e) => !e.unsupported);

  const say = (text: string, stale = false) => {
    setError({ text, stale });
    setBusy(false);
    setFocusTo({ el: 'message' });
  };
  const toggle = (p: string, on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      if (on) n.add(p);
      else n.delete(p);
      return n;
    });
  const paths = () => [...selected].sort();

  async function review(action: GitAction) {
    setBusy(true);
    setError(null);
    const r = await previewGitAction(tenantId, inspectionId, {
      worktreeId: worktree.id,
      action,
      paths: paths(),
    });
    setBusy(false);
    if (!r.ok) return say(r.error, r.code === 'folder_grant_changed');
    setPreview(r.preview);
    setNames({});
    setFocusTo({ el: 'review' });
  }

  async function confirm() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    const r = await confirmGitAction(tenantId, inspectionId, idem.current, {
      worktreeId: worktree.id,
      action: preview.action,
      paths: preview.paths.map((p) => p.path),
      reviewDigest: preview.reviewDigest,
      confirmations: preview.paths
        .filter((p) => p.removesUntracked)
        .map((p) => ({ path: p.path, name: names[p.path] ?? '' })),
    });
    if (!r.ok) {
      idem.current = crypto.randomUUID();
      const stale = r.code === 'git_change_review_changed' || r.code === 'folder_grant_changed';
      if (stale) setPreview(null);
      return say(r.error, stale);
    }
    setBusy(false);
    setPreview(null);
    setQueued(r.change.id);
  }

  async function reinspect() {
    setBusy(true);
    const r = await reinspectGitAction(tenantId, companyId, projectId, rootHandle, {
      worktree: worktree.id,
      action: preview?.action ?? initial.action ?? 'stage',
      paths: paths(),
    });
    say(r.error);
  }

  if (worktree.entries.length === 0)
    return <p className="m-0 px-4 pb-4 text-muted-foreground">No changes in this worktree.</p>;

  const all = changeable.length > 0 && changeable.every((e) => selected.has(e.path));
  return (
    <div className="px-4 pb-4">
      {availability !== 'available' && (
        <p className="m-0 mb-2 text-muted-foreground" role="note">
          {UNAVAILABLE[availability]}
        </p>
      )}
      <fieldset className="border-0 p-0" disabled={!editable || busy || preview !== null}>
        <legend className="sr-only">Changed paths</legend>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left">
                <th className="py-1 pr-3 font-medium">
                  <input
                    type="checkbox"
                    aria-label="Select every listed path that can be changed"
                    checked={all}
                    onChange={(e) =>
                      setSelected(new Set(e.target.checked ? changeable.map((x) => x.path) : []))
                    }
                  />
                </th>
                <th className="py-1 pr-3 font-medium">Path</th>
                <th className="py-1 pr-3 font-medium">Staged</th>
                <th className="py-1 font-medium">Unstaged</th>
              </tr>
            </thead>
            <tbody>
              {worktree.entries.map((e) => (
                <tr key={e.path}>
                  <td className="py-1 pr-3 align-top">
                    <input
                      type="checkbox"
                      aria-label={`Select ${e.path}`}
                      disabled={!!e.unsupported}
                      checked={selected.has(e.path)}
                      onChange={(x) => toggle(e.path, x.target.checked)}
                    />
                  </td>
                  <td className="py-1 pr-3 align-top [overflow-wrap:anywhere]">
                    {e.path}
                    {e.unsupported && (
                      <span className="block text-muted-foreground">
                        Inspect only: {REASON[e.unsupported]}
                      </span>
                    )}
                  </td>
                  <td className="py-1 pr-3 align-top">{e.staged ?? '–'}</td>
                  <td className="py-1 align-top">
                    {e.unstaged === '?' ? 'new, untracked' : (e.unstaged ?? '–')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {editable && (
          <div className="mt-3 flex flex-wrap gap-2">
            {(['stage', 'unstage', 'discard'] as const).map((a) => (
              <Button
                key={a}
                type="button"
                variant="outline"
                disabled={selected.size === 0 || busy}
                onClick={() => review(a)}
              >
                Review {a} ({selected.size})
              </Button>
            ))}
          </div>
        )}
      </fieldset>

      {preview && (
        <div className="mt-4" aria-live="polite">
          <h4 ref={reviewRef} tabIndex={-1} className="m-0 text-sm font-medium">
            {preview.action === 'stage'
              ? 'Stage these working changes'
              : preview.action === 'unstage'
                ? 'Unstage these paths back to HEAD'
                : 'Discard these working changes'}{' '}
            in {preview.worktree.path || preview.rootLabel}
          </h4>
          <p className="m-0 text-muted-foreground">
            The installation rechecks HEAD, the whole index and each file before changing anything,
            and changes nothing if any of them moved. No commit, push or branch change is made.
          </p>
          {preview.paths.map((p) => (
            <div key={p.path} className="mt-3">
              <p className="m-0 font-medium [overflow-wrap:anywhere]">{p.path}</p>
              {preview.action === 'discard' && (
                <p className="m-0 text-muted-foreground">
                  {p.removesUntracked
                    ? 'Removes this untracked file from disk. Git has no copy of it, so it cannot be recovered.'
                    : `Replaces the working file with its staged version (${STATE(p.index)}). The working change shown below is lost.`}
                </p>
              )}
              <DiffView
                c={{ identical: false, diff: p.diff }}
                label={`${p.path}: ${STATE(p.before)} to ${STATE(p.after)}`}
              />
              {p.removesUntracked && (
                <div className="field mt-2">
                  <label htmlFor={`${id}-${p.path}`}>
                    Type <span className="font-mono">{p.confirmName}</span> to remove it
                  </label>
                  <input
                    id={`${id}-${p.path}`}
                    autoComplete="off"
                    value={names[p.path] ?? ''}
                    onChange={(e) => setNames((n) => ({ ...n, [p.path]: e.target.value }))}
                  />
                </div>
              )}
            </div>
          ))}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              variant={preview.action === 'discard' ? 'destructive' : 'default'}
              disabled={busy}
              onClick={confirm}
            >
              {preview.action === 'stage'
                ? 'Stage'
                : preview.action === 'unstage'
                  ? 'Unstage'
                  : 'Discard'}{' '}
              {preview.paths.length} path{preview.paths.length === 1 ? '' : 's'}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setPreview(null)}
            >
              Change selection
            </Button>
          </div>
        </div>
      )}

      {error && (
        <div className="mt-3">
          <p ref={messageRef} tabIndex={-1} role="alert" className="m-0">
            {error.text}
          </p>
          {error.stale && (
            <Button
              type="button"
              variant="outline"
              className="mt-2"
              disabled={busy}
              onClick={reinspect}
            >
              Inspect again, keeping this selection
            </Button>
          )}
        </div>
      )}

      {queued && (
        <p className="m-0 mt-3" role="status">
          Sent to the installation.{' '}
          <Link href={`${changeHref}${queued}#git-h`}>See each path’s outcome</Link>
        </p>
      )}
    </div>
  );
}
