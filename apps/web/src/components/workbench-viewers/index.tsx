'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { ViewerBlock, WorkbenchViewerProfile } from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { loadViewerAction, type ViewerResult } from '@/app/workbench-viewer-actions';
import { HtmlExcerptSelector } from './html-excerpt';
import { ModelView } from './models';
import { PROFILE_NAME, profilesFor, reasonText } from './profiles';

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

/** One block: the drawn model with zoom, fit and copy source; or its source with the reason. */
function BlockView({ block, uid }: { block: ViewerBlock; uid: string }) {
  const [zoom, setZoom] = useState<number | null>(null);
  const [copied, setCopied] = useState('');
  const [showSource, setShowSource] = useState(false);
  const at = zoom === null ? -1 : ZOOMS.indexOf(zoom);
  const where = block.origin.kind === 'file' ? 'Whole file' : `Block at line ${block.origin.line}`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(block.source);
      setCopied('Source copied.');
    } catch {
      setCopied('Copying is not allowed here; select the source text instead.');
    }
  }
  return (
    <figure className="m-0 grid gap-2 border-t border-border pt-2">
      <figcaption className="flex flex-wrap items-center gap-2 text-[13px]">
        <span className="font-medium">{where}</span>
        {block.state === 'rendered' && (
          <>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label="Zoom out"
              disabled={at === 0}
              onClick={() => setZoom(ZOOMS[Math.max((at < 0 ? 2 : at) - 1, 0)] ?? 1)}
            >
              −
            </Button>
            <span aria-live="polite" className="text-muted-foreground">
              {zoom === null ? 'Fit' : `${Math.round(zoom * 100)}%`}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label="Zoom in"
              disabled={at === ZOOMS.length - 1}
              onClick={() => setZoom(ZOOMS[Math.min((at < 0 ? 2 : at) + 1, ZOOMS.length - 1)] ?? 1)}
            >
              +
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setZoom(null)}
              aria-pressed={zoom === null}
            >
              Fit
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={showSource}
              onClick={() => setShowSource((s) => !s)}
            >
              {showSource ? 'Hide source' : 'Show source'}
            </Button>
          </>
        )}
        <Button type="button" size="xs" variant="ghost" onClick={() => void copy()}>
          Copy source
        </Button>
        <span role="status" className="text-muted-foreground">
          {copied}
        </span>
      </figcaption>
      {block.state === 'rendered' && block.model && block.alt ? (
        <>
          <div
            tabIndex={0}
            role="region"
            aria-label="Rendered view"
            className="max-h-[32rem] overflow-auto border border-border bg-background p-2"
          >
            <ModelView
              model={block.model}
              alt={block.alt}
              uid={`${uid}-${block.block}`}
              scale={zoom}
            />
          </div>
          <p className="m-0 text-[13px] text-muted-foreground">{block.alt}</p>
          {block.fidelityLoss.length > 0 && (
            <p className="m-0 text-[13px] text-muted-foreground">
              Not drawn: {block.fidelityLoss.join(', ').replaceAll('_', ' ')}.
            </p>
          )}
        </>
      ) : (
        <p className="m-0 border-l-2 border-border-strong py-1 pl-4 text-[13px] text-muted-foreground">
          Shown as source. {reasonText(block.reason, block.detail)}
        </p>
      )}
      {(block.state === 'fallback' || showSource) && (
        <pre className="m-0 max-h-60 overflow-auto border border-border bg-background p-2 font-mono text-[13px] whitespace-pre-wrap break-words">
          {block.source}
        </pre>
      )}
    </figure>
  );
}

/**
 * Cowork 22e: qualified viewers of the evidence a workbench tab shows (math, Mermaid, WaveDrom),
 * and the HTML excerpt selector. Independent of the tab's text: nothing here changes the tab's
 * revision, draft or focus. Models are drawn from inert server output; see `models.tsx`.
 */
export function WorkbenchViewers({
  tenantId,
  projectId,
  taskId,
  selection,
  path,
  mime,
}: {
  tenantId: string;
  projectId: string;
  taskId: string;
  selection: Record<string, string>;
  path: string | null | undefined;
  mime: string | null | undefined;
}) {
  const profiles = profilesFor(path, mime);
  const [profile, setProfile] = useState<WorkbenchViewerProfile | null>(profiles[0] ?? null);
  /** A result is shown only for the selection and profile it was read for. */
  const [loaded, setLoaded] = useState<{ key: string; r: ViewerResult } | null>(null);
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify([taskId, selection, profile]);
  const uid = `wv-${taskId.slice(0, 8)}`;

  useEffect(() => {
    if (!profile) return;
    let live = true;
    void loadViewerAction({ tenantId, taskId, selection, profile, render: false }).then((r) => {
      if (live) setLoaded({ key, r });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` captures selection and profile.
  }, [tenantId, key]);

  async function draw(p: WorkbenchViewerProfile) {
    setBusy(true);
    const r = await loadViewerAction({ tenantId, taskId, selection, profile: p, render: true });
    setLoaded({ key, r });
    setBusy(false);
  }

  if (profiles.length === 0 || !profile) return null;
  const result = loaded?.key === key ? loaded.r : null;
  const d = result?.ok ? result.derivative : null;
  const fresh = d !== null && (d.state === 'not_requested' || d.state === 'expired');
  let content: ReactNode;
  if (result === null) {
    content = (
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        Opening the viewer…
      </p>
    );
  } else if (!result.ok) {
    content = (
      <p role="alert" className="m-0 text-[13px] text-destructive">
        {result.message}
      </p>
    );
  } else if (result.derivative.state === 'not_requested' || result.derivative.state === 'expired') {
    content = (
      <p className="m-0 text-[13px] text-muted-foreground">
        {result.derivative.state === 'expired' ? 'The earlier view expired. ' : ''}
        {profile === 'html-excerpt-v1'
          ? 'Read the visible text of this revision to select an excerpt. Reviewers can do this; auditors can read what exists.'
          : 'Not drawn yet. Drawing reads this exact revision on the server; nothing runs in your browser.'}
      </p>
    );
  } else if (result.derivative.state !== 'available') {
    content = (
      <p className="m-0 border-l-2 border-border-strong py-1 pl-4 text-[13px] text-muted-foreground">
        Nothing to show. {reasonText(result.derivative.reason)}
      </p>
    );
  } else {
    const v = result.derivative;
    content = (
      <>
        <p className="m-0 text-[13px] text-muted-foreground">
          Drawn by {v.viewer.build} from revision
          <span className="digest"> {v.source?.sha256.slice(7, 19)}</span>
          {v.truncated ? '. Only the first blocks are shown.' : '.'}
        </p>
        {profile === 'html-excerpt-v1' ? (
          <HtmlExcerptSelector
            tenantId={tenantId}
            projectId={projectId}
            taskId={taskId}
            selection={selection}
            blocks={result.html}
          />
        ) : (
          result.blocks.map((b) => <BlockView key={b.block} block={b} uid={uid} />)
        )}
      </>
    );
  }
  return (
    <section aria-label="Viewer" className="grid gap-2 border-t border-border pt-2">
      <div className="flex flex-wrap items-end gap-2">
        {profiles.length > 1 ? (
          <label className="grid gap-1 text-[13px]">
            View as
            <select
              value={profile}
              onChange={(e) => setProfile(e.target.value as WorkbenchViewerProfile)}
            >
              {profiles.map((p) => (
                <option key={p} value={p}>
                  {PROFILE_NAME[p]}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <h3 className="m-0 text-[13px] font-medium">{PROFILE_NAME[profile]}</h3>
        )}
        {fresh && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void draw(profile)}
          >
            {busy ? 'Reading…' : profile === 'html-excerpt-v1' ? 'Read visible text' : 'Draw'}
          </Button>
        )}
      </div>
      {content}
    </section>
  );
}
