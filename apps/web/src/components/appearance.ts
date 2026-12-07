import {
  AppearanceChoices,
  APPEARANCE_SCHEMA_VERSION,
  DEFAULT_APPEARANCE,
  DeviceAppearancePreference,
} from '@aicos/contracts';

/**
 * Device appearance (Cowork slice 24). Pure logic over a storage-like object, so the rules are
 * unit-tested without a browser. Nothing here calls the API: preferences live only in this
 * browser, under a key derived from an opaque per-person id, and every stored value is treated as
 * untrusted input (parsed with the strict contract; anything else is discarded).
 */

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** The attribute surface of <html> this module touches. */
export type RootLike = Pick<Element, 'setAttribute' | 'removeAttribute'>;

/** Which person this browser last applied preferences for (opaque key only). */
export const ACTIVE_KEY = 'aicos.appearance.active';
/** Fired on window after this tab saves or resets, so the initializer re-applies at once. */
export const APPEARANCE_EVENT = 'aicos:appearance';
/** Fired on window to tell the sidebar toggle the new collapsed state (detail: boolean). */
export const RAIL_EVENT = 'aicos:rail';
export const MODE_ATTR = 'data-appearance-mode';
export const DENSITY_ATTR = 'data-appearance-density';

/** Opaque person keys are base64url digests; anything else is never used as a storage key. */
const PERSON_KEY = /^[A-Za-z0-9_-]{16,64}$/;
/** A valid record is well under this; larger stored text is rejected before parsing. */
const MAX_STORED = 512;

export const preferenceKey = (personKey: string) => {
  if (!PERSON_KEY.test(personKey)) throw new Error('invalid appearance person key');
  return `aicos.appearance.v${APPEARANCE_SCHEMA_VERSION}.${personKey}`;
};

export type ReadResult =
  /** Storage is blocked or throws: defaults apply and nothing can be kept. */
  | { status: 'unavailable'; choices: AppearanceChoices; revision: 0 }
  /** Nothing saved for this person on this device. */
  | { status: 'none'; choices: AppearanceChoices; revision: 0 }
  /** A stored value failed validation (corrupt, tampered or an obsolete schema); removed. */
  | { status: 'rejected'; choices: AppearanceChoices; revision: 0 }
  | { status: 'saved'; choices: AppearanceChoices; revision: number };

const defaults = (status: 'unavailable' | 'none' | 'rejected'): ReadResult => ({
  status,
  choices: { ...DEFAULT_APPEARANCE },
  revision: 0,
});

/** localStorage without a write probe (for render-time reads), or null where access throws. */
export function localStorageOrNull(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The browser's localStorage, or null where it is blocked (private modes, disabled storage). */
export function browserStorage(): StorageLike | null {
  try {
    const s = window.localStorage;
    const probe = `${ACTIVE_KEY}.probe`;
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

/** Stands for "storage threw or is missing" where a raw stored string is expected. */
export const UNAVAILABLE = '\u0000unavailable';

/** The stored text for this person, null when nothing is saved, or UNAVAILABLE. No writes. */
export function rawPreference(storage: StorageLike | null, personKey: string): string | null {
  if (!storage) return UNAVAILABLE;
  try {
    return storage.getItem(preferenceKey(personKey));
  } catch {
    return UNAVAILABLE;
  }
}

/** Validates stored text as untrusted input. Pure: never touches storage. */
export function parsePreference(raw: string | null): ReadResult {
  if (raw === UNAVAILABLE) return defaults('unavailable');
  if (raw === null) return defaults('none');
  let parsed: unknown;
  try {
    parsed = raw.length > MAX_STORED ? undefined : JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const result = DeviceAppearancePreference.safeParse(parsed);
  if (!result.success) return defaults('rejected');
  const { mode, density, rail, revision } = result.data;
  return { status: 'saved', choices: { mode, density, rail }, revision };
}

/** Reads and validates; a rejected stored value is removed so it is never offered again. */
export function readPreference(storage: StorageLike | null, personKey: string): ReadResult {
  const read = parsePreference(rawPreference(storage, personKey));
  if (read.status === 'rejected') {
    try {
      storage?.removeItem(preferenceKey(personKey));
    } catch {
      // Unremovable: it is ignored on every read anyway.
    }
  }
  return read;
}

export type WriteResult =
  | { status: 'saved'; revision: number; choices: AppearanceChoices }
  | { status: 'reset'; previous: AppearanceChoices | null }
  /** Another tab saved since this one read: nothing written; `current` is the latest. */
  | { status: 'conflict'; current: ReadResult }
  | { status: 'unavailable' };

/**
 * Saves `choices` if the stored revision is still `baseRevision` (0 = nothing saved). An
 * obsolete base revision is a conflict, never a silent overwrite of another tab's save.
 */
export function savePreference(
  storage: StorageLike | null,
  personKey: string,
  choices: AppearanceChoices,
  baseRevision: number,
): WriteResult {
  const clean = AppearanceChoices.parse(choices);
  const current = readPreference(storage, personKey);
  if (!storage || current.status === 'unavailable') return { status: 'unavailable' };
  if (current.revision !== baseRevision) return { status: 'conflict', current };
  const record: DeviceAppearancePreference = {
    schemaVersion: APPEARANCE_SCHEMA_VERSION,
    revision: baseRevision + 1,
    ...clean,
  };
  try {
    storage.setItem(preferenceKey(personKey), JSON.stringify(record));
  } catch {
    return { status: 'unavailable' };
  }
  return { status: 'saved', revision: record.revision, choices: clean };
}

/** Removes this person's saved preference (same revision check as saving). */
export function resetPreference(
  storage: StorageLike | null,
  personKey: string,
  baseRevision: number,
): WriteResult {
  const current = readPreference(storage, personKey);
  if (!storage || current.status === 'unavailable') return { status: 'unavailable' };
  if (current.revision !== baseRevision) return { status: 'conflict', current };
  try {
    storage.removeItem(preferenceKey(personKey));
  } catch {
    return { status: 'unavailable' };
  }
  return { status: 'reset', previous: current.status === 'saved' ? current.choices : null };
}

export function readActive(storage: StorageLike | null): string | null {
  try {
    const v = storage?.getItem(ACTIVE_KEY) ?? null;
    return v !== null && PERSON_KEY.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeActive(storage: StorageLike | null, personKey: string): void {
  try {
    storage?.setItem(ACTIVE_KEY, personKey);
  } catch {
    // Unavailable storage: the next load treats the person as new, which is safe.
  }
}

/**
 * The sidebar state is a device cookie the toggle also writes, so a person's saved rail choice
 * is applied when the person changes (a second account must not inherit the first one's layout)
 * or the first time a saved choice meets this browser; otherwise the toggle's last state stands.
 */
export function shouldApplyRail(
  previous: string | null,
  personKey: string,
  read: ReadResult,
): boolean {
  if (previous === personKey) return false;
  return previous !== null || read.status === 'saved';
}

/** Attribute values for <html>; null removes the attribute (system mode, standard density). */
export function rootAttributes(choices: AppearanceChoices): Record<string, string | null> {
  return {
    [MODE_ATTR]: choices.mode === 'system' ? null : choices.mode,
    [DENSITY_ATTR]: choices.density === 'compact' ? 'compact' : null,
  };
}

export function applyAppearance(root: RootLike, choices: AppearanceChoices): void {
  for (const [name, value] of Object.entries(rootAttributes(choices))) {
    if (value === null) root.removeAttribute(name);
    else root.setAttribute(name, value);
  }
}

/** Back to the safe defaults: no forced mode or density from any person. */
export function clearAppearance(root: RootLike): void {
  root.removeAttribute(MODE_ATTR);
  root.removeAttribute(DENSITY_ATTR);
}

/** What the page actually shows for a mode, given the operating system's current setting. */
export function effectiveMode(
  mode: AppearanceChoices['mode'],
  systemDark: boolean,
): 'light' | 'dark' {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}

export const sameChoices = (a: AppearanceChoices, b: AppearanceChoices) =>
  a.mode === b.mode && a.density === b.density && a.rail === b.rail;

/**
 * Shows or hides the sidebar exactly as its toggle does (same attribute and device cookie), and
 * tells the toggle so its label and aria-expanded follow.
 */
export function applyRail(collapsed: boolean): void {
  document.querySelector('.workbench')?.toggleAttribute('data-rail-collapsed', collapsed);
  document.cookie = `aicos_rail=${collapsed ? 'collapsed' : 'open'}; path=/; max-age=31536000; samesite=lax`;
  window.dispatchEvent(new CustomEvent<boolean>(RAIL_EVENT, { detail: collapsed }));
}
