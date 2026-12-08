'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { Minus, Plus } from 'lucide-react';
import {
  APP_TEXT_SIZES,
  APPEARANCE_ZOOMS,
  CHAT_TEXT_SIZES,
  DEFAULT_TYPOGRAPHY,
  MONO_TEXT_SIZES,
  TYPOGRAPHY_KEYS,
  TypographyChoices,
  type AppearanceZoom,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  APPEARANCE_EVENT,
  applyAppearance,
  browserStorage,
  localStorageOrNull,
  parsePreference,
  pick,
  rawPreference,
  resetPreference,
  sameChoices,
  savePreference,
  type ReadResult,
  type WriteResult,
} from '@/components/appearance';

type Notice =
  | { tone: 'ok'; text: string; undo?: Partial<TypographyChoices> }
  | { tone: 'error'; text: string; retry?: boolean };

/** Re-read when another tab writes, or this tab saves, resets or retries. */
const subscribeStorage = (onChange: () => void) => {
  window.addEventListener('storage', onChange);
  window.addEventListener(APPEARANCE_EVENT, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(APPEARANCE_EVENT, onChange);
  };
};
/** Server render and hydration: still loading, so the defaults show and controls wait. */
const LOADING = '\u0000loading';

const STORAGE_FAILED =
  'Couldn’t save on this device: browser storage is blocked or full. These sizes show on this page only until you leave it. Allow site data for this app, then try again.';
const STORAGE_BLOCKED =
  'This browser is not keeping settings (storage is blocked or full), so the defaults apply. Allow site data for this app, then try again.';

const px = (n: number) => `${n} px`;
const sizeOptions = <T extends number>(values: readonly T[], fallback: T) =>
  values.map((v) => ({ value: v, label: v === fallback ? `${px(v)} (default)` : px(v) }));

const SIZES = [
  {
    key: 'appText',
    label: 'App text',
    help: 'Lists, forms and pages.',
    options: sizeOptions(APP_TEXT_SIZES, DEFAULT_TYPOGRAPHY.appText),
  },
  {
    key: 'chatText',
    label: 'Chat messages',
    help: 'Messages in conversations.',
    options: sizeOptions(CHAT_TEXT_SIZES, DEFAULT_TYPOGRAPHY.chatText),
  },
  {
    key: 'monoText',
    label: 'Code and ids',
    help: 'Geist Mono: code, model ids and record ids.',
    options: sizeOptions(MONO_TEXT_SIZES, DEFAULT_TYPOGRAPHY.monoText),
  },
] as const;

const MIN_ZOOM = APPEARANCE_ZOOMS[0];
const MAX_ZOOM = APPEARANCE_ZOOMS[6];
const stepZoom = (zoom: AppearanceZoom, by: number): AppearanceZoom =>
  APPEARANCE_ZOOMS[APPEARANCE_ZOOMS.indexOf(zoom) + by] ?? zoom;

/**
 * Zoom and text size editor (Cowork slice 24b): zoom buttons and range with its value shown,
 * three native size selectors, a live preview of the unsaved choices on a neutral sample, Save,
 * and a confirmed Reset with Undo. It merges only these four choices into the person's record,
 * against the revision it read, so it never overwrites the Appearance page's colour mode,
 * density or sidebar. The page itself changes only on save; nothing is sent to the API.
 */
export function TypographyEditor({ personKey }: { personKey: string }) {
  const raw = useSyncExternalStore(
    subscribeStorage,
    () => rawPreference(localStorageOrNull(), personKey),
    () => LOADING,
  );
  const loaded = raw !== LOADING;
  const saved: ReadResult = useMemo(() => parsePreference(loaded ? raw : null), [raw, loaded]);
  const savedType = pick(saved.choices, TYPOGRAPHY_KEYS);
  const [edited, setEdited] = useState<{ choices: TypographyChoices; base: number } | null>(null);
  const draft = edited?.choices ?? savedType;
  const base = edited?.base ?? saved.revision;
  const setDraft = (patch: Partial<TypographyChoices>) =>
    setEdited({
      choices: TypographyChoices.parse({ ...draft, ...patch }),
      base: edited?.base ?? saved.revision,
    });
  /** Applied for this tab only after storage refused a save; cleared by any later read. */
  const [temporary, setTemporary] = useState<TypographyChoices | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirming, setConfirming] = useState(false);
  const noticeRef = useRef<HTMLDivElement>(null);
  const resetRef = useRef<HTMLButtonElement>(null);
  const reread = () => window.dispatchEvent(new Event(APPEARANCE_EVENT));
  // Leaving the page drops sizes applied after a refused save: the stored ones apply again.
  // (Re-applying on every unmount is harmless when nothing temporary was shown.)
  useEffect(() => () => void window.dispatchEvent(new Event(APPEARANCE_EVENT)), []);

  // Errors take focus so the remedy is read; confirmations are announced politely in place.
  // Focus after commit: the notice element only exists once React renders it.
  useEffect(() => {
    if (notice?.tone === 'error') noticeRef.current?.focus();
  }, [notice]);
  const announce = (n: Notice) => {
    setNotice(n);
  };

  const settle = (result: WriteResult, okText: string) => {
    if (result.status === 'unavailable') {
      // Visibly temporary: the choices show in this tab and the notice says they are not kept.
      applyAppearance(document.documentElement, { ...saved.choices, ...draft });
      setTemporary(draft);
      announce({ tone: 'error', text: STORAGE_FAILED, retry: true });
      return;
    }
    setEdited(null);
    setTemporary(null);
    reread();
    if (result.status === 'conflict') {
      announce({
        tone: 'error',
        text: 'These settings changed in another tab. The latest are loaded; review them and save again.',
      });
      return;
    }
    announce(
      result.status === 'reset' && result.previous
        ? { tone: 'ok', text: okText, undo: result.previous }
        : { tone: 'ok', text: okText },
    );
  };

  const save = () =>
    settle(savePreference(browserStorage(), personKey, draft, base), 'Saved on this device.');
  const reset = () =>
    settle(
      resetPreference(browserStorage(), personKey, base, TYPOGRAPHY_KEYS),
      'Zoom and text sizes are back to their defaults on this device.',
    );
  const undo = (previous: Partial<TypographyChoices>) =>
    settle(
      savePreference(browserStorage(), personKey, previous, saved.revision),
      'Restored your previous zoom and text sizes.',
    );
  const retry = () => {
    setTemporary(null);
    reread();
    if (browserStorage() === null) announce({ tone: 'error', text: STORAGE_BLOCKED, retry: true });
    else setNotice({ tone: 'ok', text: 'This browser can keep settings again.' });
  };

  const dirty = !sameChoices(draft, savedType);
  // The page already shows the applied zoom, so the preview scales by the difference only.
  const appliedZoom = temporary?.zoom ?? savedType.zoom;
  const shownNotice: Notice | null =
    notice ??
    (saved.status === 'unavailable'
      ? { tone: 'error', text: STORAGE_BLOCKED, retry: true }
      : saved.status === 'rejected'
        ? {
            tone: 'error',
            text: 'Saved appearance settings on this device could not be read, so the defaults apply. Save to replace them.',
          }
        : null);
  const undoTo = shownNotice?.tone === 'ok' ? shownNotice.undo : undefined;
  const atDefaults = sameChoices(savedType, DEFAULT_TYPOGRAPHY);

  return (
    <div className="appearance">
      <form
        className="appearance-form"
        aria-label="Zoom and text size on this device"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <fieldset className="appearance-group" disabled={!loaded}>
          <legend id="typography-zoom-label">Zoom</legend>
          <div className="typography-zoom">
            <Button
              type="button"
              variant="outline"
              size="icon-lg"
              aria-label="Zoom out"
              disabled={draft.zoom === MIN_ZOOM}
              onClick={() => setDraft({ zoom: stepZoom(draft.zoom, -1) })}
            >
              <Minus aria-hidden="true" />
            </Button>
            <input
              id="typography-zoom"
              type="range"
              min={MIN_ZOOM}
              max={MAX_ZOOM}
              step={10}
              value={draft.zoom}
              aria-labelledby="typography-zoom-label"
              aria-describedby="typography-zoom-help"
              aria-valuetext={`${draft.zoom}%`}
              onChange={(e) => {
                const zoom = TypographyChoices.shape.zoom.safeParse(Number(e.target.value));
                if (zoom.success) setDraft({ zoom: zoom.data });
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="icon-lg"
              aria-label="Zoom in"
              disabled={draft.zoom === MAX_ZOOM}
              onClick={() => setDraft({ zoom: stepZoom(draft.zoom, 1) })}
            >
              <Plus aria-hidden="true" />
            </Button>
            <output htmlFor="typography-zoom" className="typography-zoom-value" aria-live="off">
              {draft.zoom}%
            </output>
          </div>
          <p id="typography-zoom-help" className="typography-help">
            {MIN_ZOOM}% to {MAX_ZOOM}% in steps of 10. Browser zoom still works on top of this.
          </p>
        </fieldset>

        <fieldset className="appearance-group typography-sizes" disabled={!loaded}>
          <legend>Text size</legend>
          {SIZES.map((s) => {
            const id = `typography-${s.key}`;
            return (
              <div key={s.key} className="field">
                <label htmlFor={id}>{s.label}</label>
                <select
                  id={id}
                  value={String(draft[s.key])}
                  aria-describedby={`${id}-help`}
                  onChange={(e) => {
                    const value = TypographyChoices.shape[s.key].safeParse(Number(e.target.value));
                    if (value.success) setDraft({ [s.key]: value.data });
                  }}
                >
                  {s.options.map((o) => (
                    <option key={o.value} value={String(o.value)}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <span className="help" id={`${id}-help`}>
                  {s.help}
                </span>
              </div>
            );
          })}
        </fieldset>

        <div className="appearance-actions">
          <Button type="submit" size="lg" disabled={!loaded || !dirty}>
            Save preferences
          </Button>
          <Button
            ref={resetRef}
            type="button"
            size="lg"
            variant="outline"
            disabled={!loaded || atDefaults}
            onClick={() => setConfirming(true)}
          >
            Reset to defaults
          </Button>
          {dirty && loaded && <span className="appearance-dirty">Unsaved changes</span>}
        </div>
        {/* Both live regions stay mounted so each message is announced when it appears. */}
        <div role="status" className="empty:absolute">
          {shownNotice?.tone === 'ok' && (
            <p className="notice ok appearance-notice">
              <span>{shownNotice.text}</span>
              {undoTo && (
                <Button type="button" size="sm" variant="outline" onClick={() => undo(undoTo)}>
                  Undo
                </Button>
              )}
            </p>
          )}
        </div>
        <div ref={noticeRef} role="alert" tabIndex={-1} className="outline-none empty:absolute">
          {shownNotice?.tone === 'error' && (
            <p className="notice error appearance-notice">
              <span>{shownNotice.text}</span>
              {shownNotice.retry && (
                <Button type="button" size="sm" variant="outline" onClick={retry}>
                  Try again
                </Button>
              )}
            </p>
          )}
        </div>
      </form>

      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (open) return;
          setConfirming(false);
          // The dialog has no trigger of its own: return focus to the button that asked.
          setTimeout(() => resetRef.current?.focus(), 50);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset zoom and text size?</AlertDialogTitle>
            <AlertDialogDescription>
              Zoom returns to 100% and text sizes to their defaults, for you on this device only.
              Color mode, density and sidebar stay as they are. You can undo right after.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false);
                reset();
                setTimeout(() => resetRef.current?.focus(), 50);
              }}
            >
              Reset
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <section className="appearance-preview-wrap" aria-labelledby="typography-preview-title">
        <h2 id="typography-preview-title" className="appearance-preview-title">
          Preview
          <span className="appearance-preview-note">
            {' '}
            · {draft.zoom}%, app {px(draft.appText)}, chat {px(draft.chatText)}, code{' '}
            {px(draft.monoText)}
            {dirty ? ' (not saved)' : ''}
          </span>
        </h2>
        <div
          className="appearance-type-preview"
          data-text={draft.appText}
          data-chat={draft.chatText}
          data-mono={draft.monoText}
          style={{ '--preview-scale': draft.zoom / appliedZoom } as CSSProperties}
        >
          <p className="typography-preview-meta">Sample text · not your data</p>
          <p className="typography-preview-title">Publish the weekly orders summary</p>
          <dl className="typography-preview-terms">
            <dt>Decision</dt>
            <dd>Approve publishing to the shared channel</dd>
            <dt>Cost</dt>
            <dd>Up to $12.40 in model usage</dd>
          </dl>
          <p className="typography-preview-chat">
            The summary is ready. It covers 42 orders and waits for your review.
          </p>
          <p className="typography-preview-mono">run_7f3a9c21 · policy version 4</p>
          <span className="typography-preview-focus" aria-hidden="true">
            Focused button
          </span>
        </div>
        <p className="typography-help">
          Review terms, costs, focus rings and the organization name stay visible at every size.
        </p>
      </section>
    </div>
  );
}
