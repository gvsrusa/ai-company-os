'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Building2 } from 'lucide-react';
import {
  DEFAULT_LAYOUT,
  LAYOUT_KEYS,
  type AppearanceChoices,
  type LayoutChoices,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { initials } from '@/components/rail';
import {
  APPEARANCE_EVENT,
  applyRail,
  browserStorage,
  effectiveMode,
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

type Sample = {
  organization: string;
  role: string;
  person: string;
  companies: { id: string; name: string }[];
};

type Notice =
  | { tone: 'ok'; text: string; undo?: Partial<AppearanceChoices> }
  | { tone: 'error'; text: string; retry?: boolean };

const OPTIONS: {
  [K in keyof LayoutChoices]: {
    legend: string;
    choices: { value: LayoutChoices[K]; label: string; help: string }[];
  };
} = {
  mode: {
    legend: 'Color mode',
    choices: [
      {
        value: 'system',
        label: 'System',
        help: 'Follows your operating system’s light or dark setting.',
      },
      { value: 'light', label: 'Light', help: 'Light surfaces whatever the system uses.' },
      { value: 'dark', label: 'Dark', help: 'Dark surfaces whatever the system uses.' },
    ],
  },
  density: {
    legend: 'Density',
    choices: [
      { value: 'comfortable', label: 'Comfortable', help: 'Standard Panes spacing.' },
      {
        value: 'compact',
        label: 'Compact',
        help: 'Tighter list rows with a mouse on wide screens. Touch targets keep their size.',
      },
    ],
  },
  rail: {
    legend: 'Sidebar',
    choices: [
      { value: 'expanded', label: 'Shown', help: 'Workspace links beside the page.' },
      {
        value: 'collapsed',
        label: 'Hidden',
        help: 'More room for the page. Show it with the sidebar button at the top.',
      },
    ],
  },
};

const STORAGE_FAILED =
  'This browser is not keeping settings (storage is blocked or full), so the defaults apply. Allow site data for this app, then try again.';

/**
 * Appearance editor: radio groups (native arrow-key behaviour), a live preview of the
 * unsaved choices on this person's real organization and companies, Save and Reset with Undo.
 * The page itself changes only on save; nothing is sent to the API.
 */
/** Re-read when another tab writes, or this tab saves, resets or retries. */
const subscribeStorage = (onChange: () => void) => {
  window.addEventListener('storage', onChange);
  window.addEventListener(APPEARANCE_EVENT, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(APPEARANCE_EVENT, onChange);
  };
};
const DARK_QUERY = '(prefers-color-scheme: dark)';
const subscribeSystem = (onChange: () => void) => {
  const mq = window.matchMedia(DARK_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
};
/** Server render and hydration: still loading, so the safe defaults show and controls wait. */
const LOADING = '\u0000loading';

export function AppearanceEditor({ personKey, sample }: { personKey: string; sample: Sample }) {
  const raw = useSyncExternalStore(
    subscribeStorage,
    () => rawPreference(localStorageOrNull(), personKey),
    () => LOADING,
  );
  const loaded = raw !== LOADING;
  const saved: ReadResult = useMemo(() => parsePreference(loaded ? raw : null), [raw, loaded]);
  // "System" previews whatever the operating system shows now, and follows it if it changes.
  const systemDark = useSyncExternalStore(
    subscribeSystem,
    () => window.matchMedia(DARK_QUERY).matches,
    () => false,
  );
  /**
   * Unsaved choices and the revision they started from; null shows the saved ones (which follow
   * other tabs live). A save from an older revision is a conflict, never a silent overwrite.
   */
  const [edited, setEdited] = useState<{ choices: LayoutChoices; base: number } | null>(null);
  const savedLayout = pick(saved.choices, LAYOUT_KEYS);
  const draft = edited?.choices ?? savedLayout;
  const base = edited?.base ?? saved.revision;
  const setDraft = (choices: LayoutChoices) =>
    setEdited({ choices, base: edited?.base ?? saved.revision });
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const reread = () => window.dispatchEvent(new Event(APPEARANCE_EVENT));

  // Errors take focus so the remedy is read; confirmations are announced politely in place.
  // Focus after commit: the notice element only exists once React renders it.
  useEffect(() => {
    if (notice?.tone === 'error') noticeRef.current?.focus();
  }, [notice]);
  const announce = (n: Notice) => {
    setNotice(n);
  };

  /** After a write: re-apply in this tab and move the sidebar only if its choice changed. */
  const settle = (result: WriteResult, before: AppearanceChoices, okText: string) => {
    if (result.status === 'unavailable') {
      announce({ tone: 'error', text: STORAGE_FAILED, retry: true });
      return;
    }
    setEdited(null);
    reread();
    if (result.status === 'conflict') {
      announce({
        tone: 'error',
        text: 'These settings changed in another tab. The latest are loaded; review them and save again.',
      });
      return;
    }
    const now = result.status === 'saved' ? result.choices : DEFAULT_LAYOUT;
    if (now.rail !== before.rail) applyRail(now.rail === 'collapsed');
    announce(
      result.status === 'reset' && result.previous
        ? { tone: 'ok', text: okText, undo: result.previous }
        : { tone: 'ok', text: okText },
    );
  };

  const save = () =>
    settle(
      savePreference(browserStorage(), personKey, draft, base),
      saved.choices,
      'Saved on this device.',
    );
  const reset = () =>
    settle(
      resetPreference(browserStorage(), personKey, base, LAYOUT_KEYS),
      saved.choices,
      'Reset to defaults on this device.',
    );
  const undo = (previous: Partial<AppearanceChoices>) =>
    settle(
      savePreference(browserStorage(), personKey, previous, saved.revision),
      saved.choices,
      'Restored your previous settings.',
    );
  const retry = () => {
    reread();
    if (browserStorage() === null) announce({ tone: 'error', text: STORAGE_FAILED, retry: true });
    else setNotice({ tone: 'ok', text: 'This browser can keep settings again.' });
  };

  const dirty = !sameChoices(draft, savedLayout);
  const shown = effectiveMode(draft.mode, systemDark);
  // Storage problems found while loading show until an action replaces them.
  const shownNotice: Notice | null =
    notice ??
    (saved.status === 'unavailable'
      ? { tone: 'error', text: STORAGE_FAILED, retry: true }
      : saved.status === 'rejected'
        ? {
            tone: 'error',
            text: 'Saved appearance settings on this device could not be read, so the defaults apply. Save to replace them.',
          }
        : null);
  const undoTo = shownNotice?.tone === 'ok' ? shownNotice.undo : undefined;

  return (
    <div className="appearance">
      <form
        className="appearance-form"
        aria-label="Appearance on this device"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Group
          name="mode"
          value={draft.mode}
          disabled={!loaded}
          onChange={(mode) => setDraft({ ...draft, mode })}
        >
          {draft.mode === 'system' && (
            <p className="appearance-now">
              Your system is using {systemDark ? 'dark' : 'light'} now.
            </p>
          )}
        </Group>
        <Group
          name="density"
          value={draft.density}
          disabled={!loaded}
          onChange={(density) => setDraft({ ...draft, density })}
        />
        <Group
          name="rail"
          value={draft.rail}
          disabled={!loaded}
          onChange={(rail) => setDraft({ ...draft, rail })}
        />
        <div className="appearance-actions">
          <Button type="submit" size="lg" disabled={!loaded || !dirty}>
            Save preferences
          </Button>
          <Button
            type="button"
            size="lg"
            variant="outline"
            disabled={!loaded || sameChoices(savedLayout, DEFAULT_LAYOUT)}
            onClick={reset}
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

      <section className="appearance-preview-wrap" aria-labelledby="appearance-preview-title">
        <h2 id="appearance-preview-title" className="appearance-preview-title">
          Preview
          <span className="appearance-preview-note">
            {' '}
            · {shown === 'dark' ? 'Dark' : 'Light'}, {draft.density}, sidebar{' '}
            {draft.rail === 'collapsed' ? 'hidden' : 'shown'}
            {dirty ? ' (not saved)' : ''}
          </span>
        </h2>
        <div
          className="appearance-scope appearance-preview"
          data-mode={draft.mode}
          data-density={draft.density}
          data-rail={draft.rail}
        >
          <div
            className="appearance-preview-side"
            aria-hidden={draft.rail === 'collapsed' || undefined}
          >
            <p className="appearance-preview-org">
              <span className="appearance-preview-logo" aria-hidden="true">
                {initials(sample.organization)}
              </span>
              <span className="appearance-preview-ellipsis">{sample.organization}</span>
            </p>
            <ul className="appearance-preview-list" aria-label="Companies">
              {sample.companies.length === 0 ? (
                <li className="appearance-preview-empty">No companies yet.</li>
              ) : (
                sample.companies.map((c, i) => (
                  <li key={c.id} className="list-row" data-open={i === 0 || undefined}>
                    <Building2 aria-hidden="true" className="size-4" />
                    <span className="list-row-title">{c.name}</span>
                  </li>
                ))
              )}
            </ul>
          </div>
          <div className="appearance-preview-body">
            <p className="appearance-preview-person">
              <span className="appearance-preview-avatar" aria-hidden="true">
                {initials(sample.person)}
              </span>
              <span className="appearance-preview-ellipsis">{sample.person}</span>
            </p>
            <p className="appearance-preview-head">{sample.organization}</p>
            <dl className="appearance-preview-strip">
              <dt>Your role</dt>
              <dd>{sample.role}</dd>
              <dt>Companies</dt>
              <dd>{sample.companies.length === 0 ? 'None yet' : sample.companies.length}</dd>
            </dl>
            <span className="appearance-preview-action" aria-hidden="true">
              Primary button
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}

function Group<K extends keyof LayoutChoices>({
  name,
  value,
  disabled,
  onChange,
  children,
}: {
  name: K;
  value: LayoutChoices[K];
  disabled: boolean;
  onChange: (v: LayoutChoices[K]) => void;
  children?: ReactNode;
}) {
  const { legend, choices } = OPTIONS[name];
  return (
    <fieldset className="appearance-group" disabled={disabled}>
      <legend>{legend}</legend>
      {choices.map((c) => {
        const id = `appearance-${name}-${c.value}`;
        return (
          <label key={c.value} className="appearance-option" htmlFor={id}>
            <input
              id={id}
              type="radio"
              name={name}
              value={c.value}
              checked={value === c.value}
              onChange={() => onChange(c.value)}
              aria-describedby={`${id}-help`}
            />
            <span>
              {c.label}
              <small id={`${id}-help`}>{c.help}</small>
            </span>
          </label>
        );
      })}
      {children}
    </fieldset>
  );
}
