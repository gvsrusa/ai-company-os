'use client';
import type { FileDuplicateCleanupPreview, FileDuplicateGroup } from '@aicos/contracts';
import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { confirmCleanupAction, previewCleanupAction } from './duplicate-actions';

const key = (m: { rootHandle: string; path: string }) => `${m.rootHandle}\n${m.path}`;
const short = (d: string) => d.slice(7, 19);

const REASON: Record<FileDuplicateGroup['cleanup'], string> = {
  available: '',
  cross_installation:
    'These copies are on different installations: the copy to keep cannot be protected across machines, so this group can only be inspected.',
  unsupported:
    'The installation does not prove the survivor guard and private write-back, so this group can only be inspected.',
  not_permitted:
    'This project has no stage and publish grant for these folders, or your role cannot change files.',
  unavailable: 'Write-back to private folders is not qualified on this deployment.',
};

/**
 * Cowork 10b: choose the copy to keep and the copies to remove in one group of identical files,
 * review each removal and its destination batch, then type each file name to stage the guarded
 * removals. Nothing is removed until each batch is published from its own page.
 */
export function DuplicateGroupReview({
  tenantId,
  companyId,
  scanId,
  group,
  index,
}: {
  tenantId: string;
  companyId: string;
  scanId: string;
  group: FileDuplicateGroup;
  index: number;
}) {
  const id = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  const idem = useRef(crypto.randomUUID());
  const [survivor, setSurvivor] = useState(group.members[0] ? key(group.members[0]) : '');
  const [removals, setRemovals] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<FileDuplicateCleanupPreview | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [staged, setStaged] = useState<
    { batchId: string; label: string; operationCount: number }[]
  >([]);
  // Focus moves only after React commits the element it targets: a state update made after an
  // awaited server action renders later than a microtask, so the ref would still be empty.
  const [focusTo, setFocusTo] = useState<{ el: 'message' | 'heading' } | null>(null);
  useEffect(() => {
    if (!focusTo) return;
    (focusTo.el === 'message' ? messageRef : headingRef).current?.focus();
  }, [focusTo]);
  const kept = group.members.find((m) => key(m) === survivor) ?? group.members[0];
  if (!kept) return null;
  const editable = group.cleanup === 'available' && staged.length === 0;

  const say = (message: string) => {
    setError(message);
    setBusy(false);
    setFocusTo({ el: 'message' });
  };
  const request = () => ({
    survivor: { rootHandle: kept.rootHandle, path: kept.path },
    removals: group.members
      .filter((m) => removals.has(key(m)))
      .map((m) => ({ rootHandle: m.rootHandle, path: m.path })),
  });

  async function review() {
    setBusy(true);
    setError(null);
    const r = await previewCleanupAction(tenantId, scanId, request());
    setBusy(false);
    if (!r.ok) return say(r.error);
    setPreview(r.preview);
    setNames({});
  }

  async function confirm() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    const confirmations = preview.batches.flatMap((b) =>
      b.removals.map((x) => ({
        rootHandle: b.rootHandle,
        path: x.path,
        name: names[key({ rootHandle: b.rootHandle, path: x.path })] ?? '',
      })),
    );
    const r = await confirmCleanupAction(tenantId, scanId, idem.current, {
      ...request(),
      reviewDigest: preview.reviewDigest,
      confirmations,
    });
    setBusy(false);
    if (!r.ok) {
      // A changed scan, folder or grant needs a fresh review; the selection is kept.
      if (r.code === 'file_duplicate_review_changed') setPreview(null);
      idem.current = crypto.randomUUID();
      return say(r.error);
    }
    setStaged(r.cleanup.batches);
    setPreview(null);
    // Return focus to the group, now listing its batches.
    setFocusTo({ el: 'heading' });
  }

  return (
    <section aria-labelledby={`${id}-h`} className="border-b border-border px-4 py-4">
      <h3 id={`${id}-h`} ref={headingRef} tabIndex={-1} className="m-0 text-base font-medium">
        Group {index + 1}: {group.members.length} copies of {group.sizeBytes} bytes
      </h3>
      <p className="m-0 text-muted-foreground">
        SHA-256 <span className="font-mono">{short(group.digest)}</span>
      </p>
      {group.cleanup !== 'available' && (
        <p className="m-0 mt-2 text-muted-foreground" role="note">
          {REASON[group.cleanup]}
        </p>
      )}
      <fieldset className="mt-3 border-0 p-0" disabled={!editable || busy || preview !== null}>
        <legend className="sr-only">Copy to keep and copies to remove</legend>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left">
                <th className="py-1 pr-3 font-medium">Keep</th>
                <th className="py-1 pr-3 font-medium">Remove</th>
                <th className="py-1 pr-3 font-medium">Folder</th>
                <th className="py-1 font-medium">Path</th>
              </tr>
            </thead>
            <tbody>
              {group.members.map((m) => {
                const k = key(m);
                const alias = m.fileId === kept.fileId && k !== survivor;
                return (
                  <tr key={k}>
                    <td className="py-1 pr-3 align-top">
                      <input
                        type="radio"
                        name={`${id}-keep`}
                        aria-label={`Keep ${m.path} in ${m.label}`}
                        checked={survivor === k}
                        onChange={() => {
                          setSurvivor(k);
                          setRemovals((s) => {
                            const n = new Set(s);
                            n.delete(k);
                            return n;
                          });
                        }}
                      />
                    </td>
                    <td className="py-1 pr-3 align-top">
                      <input
                        type="checkbox"
                        aria-label={`Remove ${m.path} from ${m.label}`}
                        disabled={survivor === k || !m.removable || alias}
                        checked={removals.has(k)}
                        onChange={(e) =>
                          setRemovals((s) => {
                            const n = new Set(s);
                            if (e.target.checked) n.add(k);
                            else n.delete(k);
                            return n;
                          })
                        }
                      />
                    </td>
                    <td className="max-w-48 py-1 pr-3 align-top break-words">{m.label}</td>
                    <td className="py-1 align-top [overflow-wrap:anywhere]">
                      {m.path}
                      {alias && (
                        <span className="block text-muted-foreground">
                          Another name of the copy to keep (a hard link): removing it frees nothing
                          and is refused.
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {editable && (
          <div className="mt-3">
            <Button
              type="button"
              variant="outline"
              disabled={removals.size === 0 || busy}
              onClick={review}
            >
              Review removals
            </Button>
          </div>
        )}
      </fieldset>

      {preview && (
        <div className="mt-4" aria-live="polite">
          <h4 className="m-0 text-sm font-medium">
            Keep {preview.survivor.path} in {preview.survivor.label} (generation{' '}
            {preview.survivor.generation})
          </h4>
          <p className="m-0 text-muted-foreground">
            The installation rechecks that this copy is unchanged before every removal. Each folder
            gets its own batch; nothing is removed until you publish it.
          </p>
          {preview.batches.map((b) => (
            <fieldset key={b.rootHandle} className="mt-3 border-0 p-0">
              <legend className="font-medium">
                Batch for {b.label} ({b.removals.length})
              </legend>
              {b.removals.map((x) => {
                const k = key({ rootHandle: b.rootHandle, path: x.path });
                return (
                  <div className="field mt-2" key={k}>
                    <label htmlFor={`${id}-${k}`}>
                      Remove {x.path}: type <span className="font-mono">{x.confirmName}</span>
                    </label>
                    <input
                      id={`${id}-${k}`}
                      autoComplete="off"
                      value={names[k] ?? ''}
                      onChange={(e) => setNames((n) => ({ ...n, [k]: e.target.value }))}
                    />
                  </div>
                );
              })}
            </fieldset>
          ))}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button type="button" variant="destructive" disabled={busy} onClick={confirm}>
              Stage removals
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
        <p ref={messageRef} tabIndex={-1} role="alert" className="m-0 mt-3">
          {error}
        </p>
      )}

      {staged.length > 0 && (
        <div className="mt-3" role="status">
          <p className="m-0">
            Staged {staged.length === 1 ? 'one batch' : `${staged.length} batches`}. Review and
            publish each one; every path gets its own receipt.
          </p>
          <ul className="m-0 mt-1 pl-5">
            {staged.map((b) => (
              <li key={b.batchId}>
                <Link
                  href={`/t/${tenantId}/c/${companyId}/worker-pools/folders/batches/${b.batchId}`}
                >
                  {b.label}: {b.operationCount} removal{b.operationCount === 1 ? '' : 's'}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
