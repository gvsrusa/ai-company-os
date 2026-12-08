'use client';

import type { FolderReadResult } from '@aicos/contracts';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { Mono } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { loadFolderReadAction, pinFolderSourceAction, requestFolderReadAction } from './actions';

export const bytes = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1048576).toFixed(1)} MB`;

type Folder = { rootHandle: string; label: string; online: boolean };
type Read = FolderReadResult;

/** What each finished or waiting read means to the person, in one sentence. */
const SAY: Record<Read['disposition'], string> = {
  pending: 'Waiting for the worker to answer…',
  offline:
    'The worker that holds this folder is offline. The request waits up to five minutes for it.',
  ready: '',
  truncated: '',
  empty: 'This folder is empty.',
  changed: 'The file changed after it was listed. List the folder again.',
  unsupported: 'This file cannot be previewed (binary, not UTF-8 text or over 16 MB).',
  refused: 'The worker refused: links and special files are not followed.',
  missing: 'The worker no longer finds it. List the folder again.',
  expired: 'The request expired before the worker answered. Try again.',
  revoked: 'The grant, folder or worker changed after you asked; nothing it returned is shown.',
};
const WAITING = new Set(['pending', 'offline']);

/**
 * ADR-0219: Choose folder → preview one file → pin that revision. Each step is one bounded read
 * answered by the folder's own installation; the page polls the read until it finishes.
 */
export function FolderSourcePicker({
  tenantId,
  taskId,
  projectId,
  folders,
}: {
  tenantId: string;
  taskId: string;
  projectId: string;
  folders: Folder[];
}) {
  const router = useRouter();
  const id = useId();
  const [folder, setFolder] = useState(folders[0]?.rootHandle ?? '');
  const [listing, setListing] = useState<Read | null>(null);
  const [preview, setPreview] = useState<Read | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pinned, setPinned] = useState<string | null>(null);
  const pinKey = useRef<string>('');
  const status = useRef<HTMLParagraphElement>(null);

  // Poll whichever read is still waiting, every 1.5 s, until it finishes.
  const waiting = [listing, preview].find((r) => r && WAITING.has(r.disposition));
  useEffect(() => {
    if (!waiting) return;
    const t = setTimeout(async () => {
      const r = await loadFolderReadAction(tenantId, waiting.id).catch(() => null);
      if (!r) return setError('The request could not be checked. Try again.');
      if (!r.ok) return setError(r.error);
      (waiting.kind === 'manifest' ? setListing : setPreview)(r.data);
    }, 1500);
    return () => clearTimeout(t);
  }, [waiting, tenantId]);

  const ask = async (body: Parameters<typeof requestFolderReadAction>[3]) => {
    setBusy(true);
    setError(null);
    setPinned(null);
    const r = await requestFolderReadAction(tenantId, projectId, folder, body).catch(() => null);
    setBusy(false);
    if (!r) return setError('The request could not be sent. Try again.');
    if (!r.ok) return setError(r.error);
    if (body.kind === 'manifest') {
      setListing(r.data);
      setPreview(null);
    } else {
      setPreview(r.data);
      pinKey.current = crypto.randomUUID();
    }
    status.current?.focus();
  };

  const pin = async () => {
    const p = preview?.preview;
    if (!preview || !p?.entryId) return;
    setBusy(true);
    setError(null);
    const r = await pinFolderSourceAction(tenantId, taskId, pinKey.current, {
      readId: preview.id,
      entryId: p.entryId,
      digest: p.digest,
    }).catch(() => null);
    setBusy(false);
    if (!r) return setError('The pin could not be saved. Try again.');
    if (!r.ok) return setError(r.error);
    setPinned(`Pinned ${r.data.name} to this task.`);
    router.refresh();
  };

  const manifest = listing?.manifest;
  const dir = manifest?.directory ?? '';
  const chosen = folders.find((f) => f.rootHandle === folder);
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="field m-0 grid gap-1">
          <label htmlFor={`${id}-folder`}>Folder</label>
          <select
            id={`${id}-folder`}
            value={folder}
            onChange={(e) => {
              setFolder(e.target.value);
              setListing(null);
              setPreview(null);
            }}
          >
            {folders.map((f) => (
              <option key={f.rootHandle} value={f.rootHandle}>
                {f.label}
                {f.online ? '' : ' (worker offline)'}
              </option>
            ))}
          </select>
        </div>
        <Button
          type="button"
          variant="outline"
          disabled={busy || !folder}
          onClick={() => ask({ kind: 'manifest' })}
        >
          {listing ? 'List again' : 'List folder'}
        </Button>
      </div>
      {chosen && !chosen.online && !listing && (
        <p className="m-0 text-muted-foreground">
          The worker that holds this folder is offline; a request waits for it up to five minutes.
        </p>
      )}

      <p ref={status} tabIndex={-1} role="status" className="m-0 outline-none">
        {listing && SAY[listing.disposition]}
      </p>
      {error && (
        <p className="m-0" role="alert">
          {error}
        </p>
      )}

      {manifest &&
        listing &&
        !WAITING.has(listing.disposition) &&
        listing.disposition !== 'revoked' && (
          <div className="grid gap-1">
            <p className="m-0 font-medium break-all">
              {dir ? <Mono>{dir}/</Mono> : 'Top of the folder'}
            </p>
            <ul className="m-0 grid max-h-80 list-none gap-0.5 overflow-y-auto p-0">
              {dir && (
                <li>
                  {/* Listings are opened by entry, so going back starts again from the top. */}
                  <Button
                    type="button"
                    variant="link"
                    disabled={busy}
                    onClick={() => ask({ kind: 'manifest' })}
                  >
                    Back to the top
                  </Button>
                </li>
              )}
              {manifest.entries.map((e) => {
                const name = e.name.slice(dir ? dir.length + 1 : 0);
                return (
                  <li key={e.id} className="flex flex-wrap items-center gap-2 break-all">
                    <Button
                      type="button"
                      variant="link"
                      disabled={busy}
                      aria-label={e.kind === 'directory' ? `Open ${name}` : `Preview ${name}`}
                      onClick={() =>
                        ask({
                          kind: e.kind === 'directory' ? 'manifest' : 'preview',
                          manifestId: manifest.id,
                          entryId: e.id,
                        })
                      }
                    >
                      {e.kind === 'directory' ? `${name}/` : name}
                    </Button>
                    {e.sizeBytes !== null && (
                      <span className="text-muted-foreground tabular-nums">
                        {bytes(e.sizeBytes)}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
            {manifest.truncated && (
              <p className="m-0 text-muted-foreground">Only the first 100 entries are listed.</p>
            )}
          </div>
        )}

      {preview && (
        <div className="grid gap-2 border-t pt-3" aria-live="polite">
          <p className="m-0">{SAY[preview.disposition]}</p>
          {preview.preview && (
            <>
              <p className="m-0 break-all">
                <span className="font-medium">{preview.preview.name}</span>{' '}
                <span className="text-muted-foreground">
                  {bytes(preview.preview.sizeBytes)}
                  {preview.preview.truncated && ', first 64 KB shown'}
                </span>
              </p>
              <Mono>{preview.preview.digest}</Mono>
              {preview.preview.text !== null ? (
                <pre
                  tabIndex={0}
                  aria-label={`Preview of ${preview.preview.name}`}
                  className="m-0 max-h-96 overflow-auto rounded-md border p-3 text-xs whitespace-pre-wrap break-words"
                >
                  {preview.preview.text}
                </pre>
              ) : (
                <p className="m-0 text-muted-foreground">
                  The preview text is no longer held (it is kept for five minutes). Preview the file
                  again to read it; you can still pin the revision you reviewed.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" disabled={busy || !!pinned} onClick={pin}>
                  Pin this revision
                </Button>
                {pinned && <span role="status">{pinned}</span>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
