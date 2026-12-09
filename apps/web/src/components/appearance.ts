import {
  AppearanceChoices,
  APPEARANCE_SCHEMA_VERSION,
  APPEARANCE_SCHEMA_VERSION_V1,
  APPEARANCE_ZOOMS,
  APP_TEXT_SIZES,
  CHAT_TEXT_SIZES,
  MONO_TEXT_SIZES,
  DEFAULT_APPEARANCE,
  DeviceAppearancePreferenceV1,
  DeviceAppearancePreferenceV2,
  type DeviceAppearancePreference,
} from '@aicos/contracts';

/**
 * Device appearance (Cowork slice 24). Pure logic over a storage-like object, so the rules are
 * unit-tested without a browser. Nothing here calls the API: preferences live only in this
 * browser, under a key derived from an opaque per-person id, and every stored value is treated as
 * untrusted input (parsed with the strict contract; anything else is discarded).
 *
 * Slice 24b adds zoom and text sizes in a version 2 record. A person who only has slice 24's
 * version 1 record keeps it: it is read (strictly) when no version 2 record exists, and removed
 * only after a version 2 record carrying the same choices and revision has been written.
 */

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** The attribute surface of <html> this module touches. */
export type RootLike = Pick<Element, 'setAttribute' | 'removeAttribute'> &
  Partial<Pick<Element, 'getAttribute'>>;

/** Which person this browser last applied preferences for (opaque key only). */
export const ACTIVE_KEY = 'aicos.appearance.active';
/** Fired on window after this tab saves or resets, so the initializer re-applies at once. */
export const APPEARANCE_EVENT = 'aicos:appearance';
/** Fired on window to tell the sidebar toggle the new collapsed state (detail: boolean). */
export const RAIL_EVENT = 'aicos:rail';
export const MODE_ATTR = 'data-appearance-mode';
const SWITCHING_ATTR = 'data-appearance-switching';
export const DENSITY_ATTR = 'data-appearance-density';
/** Slice 24b: enumerated root attributes; globals.css maps each value to one relative token. */
export const ZOOM_ATTR = 'data-appearance-zoom';
export const TEXT_ATTR = 'data-appearance-text';
export const CHAT_ATTR = 'data-appearance-chat';
export const MONO_ATTR = 'data-appearance-mono';
/** Every attribute this module may set on <html>; clearing removes exactly these. */
export const ROOT_ATTRS = [
  MODE_ATTR,
  DENSITY_ATTR,
  ZOOM_ATTR,
  TEXT_ATTR,
  CHAT_ATTR,
  MONO_ATTR,
] as const;

/** Opaque person keys are base64url digests; anything else is never used as a storage key. */
const PERSON_KEY = /^[A-Za-z0-9_-]{16,64}$/;
/** A valid record is well under this; larger stored text is rejected before parsing. */
const MAX_STORED = 512;

const keyFor = (version: number, personKey: string) => {
  if (!PERSON_KEY.test(personKey)) throw new Error('invalid appearance person key');
  return `aicos.appearance.v${version}.${personKey}`;
};
/** Where this person's current (version 2) record lives. */
export const preferenceKey = (personKey: string) => keyFor(APPEARANCE_SCHEMA_VERSION, personKey);
/** Where slice 24 kept this person's version 1 record. */
export const legacyPreferenceKey = (personKey: string) =>
  keyFor(APPEARANCE_SCHEMA_VERSION_V1, personKey);

const choiceAttributes = {
  mode: MODE_ATTR,
  density: DENSITY_ATTR,
  zoom: ZOOM_ATTR,
  appText: TEXT_ATTR,
  chatText: CHAT_ATTR,
  monoText: MONO_ATTR,
} as const;

/** Synchronous, read-only counterpart to the initializer, for the first tenant paint. */
export function appearanceBootScript(personKey: string): string {
  if (!PERSON_KEY.test(personKey)) return '';
  const allowed = {
    mode: AppearanceChoices.shape.mode.options,
    density: AppearanceChoices.shape.density.options,
    rail: AppearanceChoices.shape.rail.options,
    zoom: APPEARANCE_ZOOMS,
    appText: APP_TEXT_SIZES,
    chatText: CHAT_TEXT_SIZES,
    monoText: MONO_TEXT_SIZES,
  } satisfies Record<keyof AppearanceChoices, readonly (string | number)[]>;
  return `(()=>{try{
    const root=document.documentElement;
    for(const attr of ${JSON.stringify(ROOT_ATTRS)}) root.removeAttribute(attr);
    let raw=localStorage.getItem(${JSON.stringify(preferenceKey(personKey))});
    const legacy=raw===null;
    if(legacy) raw=localStorage.getItem(${JSON.stringify(legacyPreferenceKey(personKey))});
    if(raw===null || raw.length>${MAX_STORED}) return;
    const record=JSON.parse(raw);
    if(!record || Object.getPrototypeOf(record)!==Object.prototype) return;
    const keys=legacy?${JSON.stringify(DeviceAppearancePreferenceV1.keyof().options)}:${JSON.stringify(DeviceAppearancePreferenceV2.keyof().options)};
    if(Object.keys(record).length!==keys.length || !keys.every(k=>Object.hasOwn(record,k))) return;
    if(record.schemaVersion!==(legacy?${APPEARANCE_SCHEMA_VERSION_V1}:${APPEARANCE_SCHEMA_VERSION})) return;
    if(!Number.isSafeInteger(record.revision) || record.revision<1) return;
    const allowed=${JSON.stringify(allowed)};
    for(const key of keys) if(Object.hasOwn(allowed,key) && !allowed[key].includes(record[key])) return;
    const defaults=${JSON.stringify(DEFAULT_APPEARANCE)};
    for(const [key,attr] of Object.entries(${JSON.stringify(choiceAttributes)}))
      if(Object.hasOwn(record,key) && record[key]!==defaults[key]) root.setAttribute(attr,String(record[key]));
  }catch{}})();`;
}

export type ReadResult =
  /** Storage is blocked or throws: defaults apply and nothing can be kept. */
  | { status: 'unavailable'; choices: AppearanceChoices; revision: 0 }
  /** Nothing saved for this person on this device. */
  | { status: 'none'; choices: AppearanceChoices; revision: 0 }
  /** A stored value failed validation (corrupt, tampered or an unknown schema); removed. */
  | { status: 'rejected'; choices: AppearanceChoices; revision: 0 }
  /** `legacy`: read from the version 1 record, which has not been upgraded yet. */
  | { status: 'saved'; choices: AppearanceChoices; revision: number; legacy?: true };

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
/** Marks stored text that came from the version 1 key (kept a plain string for snapshots). */
export const LEGACY = '\u0000v1:';

/**
 * The stored text for this person, null when nothing is saved, or UNAVAILABLE. Falls back to the
 * version 1 record (prefixed with LEGACY) only when no version 2 record exists. No writes.
 */
export function rawPreference(storage: StorageLike | null, personKey: string): string | null {
  if (!storage) return UNAVAILABLE;
  try {
    const current = storage.getItem(preferenceKey(personKey));
    if (current !== null) return current;
    const legacy = storage.getItem(legacyPreferenceKey(personKey));
    return legacy === null ? null : `${LEGACY}${legacy}`;
  } catch {
    return UNAVAILABLE;
  }
}

const json = (text: string): unknown => {
  if (text.length > MAX_STORED) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Validates stored text as untrusted input. Pure: never touches storage. */
export function parsePreference(raw: string | null): ReadResult {
  if (raw === UNAVAILABLE) return defaults('unavailable');
  if (raw === null) return defaults('none');
  if (raw.startsWith(LEGACY)) {
    // Version 1 holds only the layout choices; the type choices start at their defaults.
    const v1 = DeviceAppearancePreferenceV1.safeParse(json(raw.slice(LEGACY.length)));
    if (!v1.success) return defaults('rejected');
    const { mode, density, rail, revision } = v1.data;
    return {
      status: 'saved',
      choices: { ...DEFAULT_APPEARANCE, mode, density, rail },
      revision,
      legacy: true,
    };
  }
  const result = DeviceAppearancePreferenceV2.safeParse(json(raw));
  if (!result.success) return defaults('rejected');
  const { mode, density, rail, zoom, appText, chatText, monoText, revision } = result.data;
  return {
    status: 'saved',
    choices: { mode, density, rail, zoom, appText, chatText, monoText },
    revision,
  };
}

/** The key the value behind `raw` was read from. */
const sourceKey = (raw: string | null, personKey: string) =>
  raw?.startsWith(LEGACY) ? legacyPreferenceKey(personKey) : preferenceKey(personKey);

/** Reads and validates; a rejected stored value is removed so it is never offered again. */
export function readPreference(storage: StorageLike | null, personKey: string): ReadResult {
  const raw = rawPreference(storage, personKey);
  const read = parsePreference(raw);
  if (read.status === 'rejected') {
    try {
      storage?.removeItem(sourceKey(raw, personKey));
    } catch {
      // Unremovable: it is ignored on every read anyway.
    }
  }
  return read;
}

export type WriteResult =
  | { status: 'saved'; revision: number; choices: AppearanceChoices }
  /** `previous`: what Undo restores (only the fields that were reset), null if none were saved. */
  | { status: 'reset'; previous: Partial<AppearanceChoices> | null }
  /** Another tab saved since this one read: nothing written; `current` is the latest. */
  | { status: 'conflict'; current: ReadResult }
  | { status: 'unavailable' };

/** Any subset of the choices; anything outside the contract (unknown keys, CSS, URLs) throws. */
const ChoicesPatch = AppearanceChoices.partial().strict();

/**
 * Writes a version 2 record and reads it back, so a save is reported only once it persisted.
 * The version 1 record is removed only after that, so a failed upgrade never loses it.
 */
function writeRecord(
  storage: StorageLike,
  personKey: string,
  choices: AppearanceChoices,
  revision: number,
  legacy: boolean,
): boolean {
  const record: DeviceAppearancePreference = {
    schemaVersion: APPEARANCE_SCHEMA_VERSION,
    revision,
    ...choices,
  };
  const text = JSON.stringify(record);
  try {
    storage.setItem(preferenceKey(personKey), text);
    if (storage.getItem(preferenceKey(personKey)) !== text) return false;
  } catch {
    return false;
  }
  if (legacy) {
    try {
      storage.removeItem(legacyPreferenceKey(personKey));
    } catch {
      // The version 2 record now wins on every read; the old one is never used again.
    }
  }
  return true;
}

const isLegacy = (read: ReadResult) => read.status === 'saved' && read.legacy === true;

/**
 * Saves `patch` merged into this person's current choices if the stored revision is still
 * `baseRevision` (0 = nothing saved). Each editor sends only its own fields, so both merge
 * against the same record. An obsolete base revision is a conflict, never a silent overwrite.
 */
export function savePreference(
  storage: StorageLike | null,
  personKey: string,
  patch: Partial<AppearanceChoices>,
  baseRevision: number,
): WriteResult {
  const clean = ChoicesPatch.parse(patch);
  const current = readPreference(storage, personKey);
  if (!storage || current.status === 'unavailable') return { status: 'unavailable' };
  if (current.revision !== baseRevision) return { status: 'conflict', current };
  const choices = AppearanceChoices.parse({ ...current.choices, ...clean });
  const revision = baseRevision + 1;
  if (!writeRecord(storage, personKey, choices, revision, isLegacy(current))) {
    return { status: 'unavailable' };
  }
  return { status: 'saved', revision, choices };
}

/**
 * Resets this person's choices (same revision check as saving). With `fields`, only those go
 * back to their defaults and the rest stay saved; without, the whole record is removed.
 */
export function resetPreference(
  storage: StorageLike | null,
  personKey: string,
  baseRevision: number,
  fields?: readonly (keyof AppearanceChoices)[],
): WriteResult {
  const current = readPreference(storage, personKey);
  if (!storage || current.status === 'unavailable') return { status: 'unavailable' };
  if (current.revision !== baseRevision) return { status: 'conflict', current };
  if (current.status !== 'saved') return { status: 'reset', previous: null };
  if (fields) {
    const previous: Partial<AppearanceChoices> = {};
    const next: AppearanceChoices = { ...current.choices };
    for (const f of fields) {
      Object.assign(previous, { [f]: current.choices[f] });
      Object.assign(next, { [f]: DEFAULT_APPEARANCE[f] });
    }
    if (!writeRecord(storage, personKey, next, baseRevision + 1, isLegacy(current))) {
      return { status: 'unavailable' };
    }
    return { status: 'reset', previous };
  }
  try {
    storage.removeItem(preferenceKey(personKey));
    storage.removeItem(legacyPreferenceKey(personKey));
  } catch {
    return { status: 'unavailable' };
  }
  return { status: 'reset', previous: current.choices };
}

/**
 * Upgrades a valid version 1 record to version 2 with the same choices and revision. Leaves
 * everything as it was when there is nothing to upgrade or the write fails (blocked or full
 * storage), so the last good record is never deleted.
 */
export function migratePreference(
  storage: StorageLike | null,
  personKey: string,
): 'migrated' | 'unchanged' | 'failed' {
  const current = readPreference(storage, personKey);
  if (!storage || current.status !== 'saved' || !current.legacy) return 'unchanged';
  return writeRecord(storage, personKey, current.choices, current.revision, true)
    ? 'migrated'
    : 'failed';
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

/** A non-default enumerated value as attribute text; null keeps the standard Panes value. */
export function rootAttributes(choices: AppearanceChoices): Record<string, string | null> {
  const c = AppearanceChoices.parse(choices);
  const attrs: Record<string, string | null> = {};
  for (const key of Object.keys(choiceAttributes) as (keyof typeof choiceAttributes)[]) {
    attrs[choiceAttributes[key]] = c[key] === DEFAULT_APPEARANCE[key] ? null : String(c[key]);
  }
  return attrs;
}

export function applyAppearance(root: RootLike, choices: AppearanceChoices): void {
  const attrs = rootAttributes(choices);
  const switching =
    typeof window !== 'undefined' &&
    typeof requestAnimationFrame === 'function' &&
    typeof root.getAttribute === 'function' &&
    root.getAttribute(MODE_ATTR) !== attrs[MODE_ATTR];
  if (switching) root.setAttribute(SWITCHING_ATTR, 'true');

  for (const [name, value] of Object.entries(attrs)) {
    if (value === null) root.removeAttribute(name);
    else root.setAttribute(name, value);
  }

  if (switching) {
    try {
      // Resolve the new theme while transitions are disabled.
      void window.getComputedStyle(root as Element).color;
    } catch {
      // Lightweight roots may not support computed styles.
    }
    requestAnimationFrame(() => root.removeAttribute?.(SWITCHING_ATTR));
  }
}

/** Back to the safe defaults: no forced mode, density, zoom or size from any person. */
export function clearAppearance(root: RootLike): void {
  for (const name of ROOT_ATTRS) root.removeAttribute(name);
}

/** What the page actually shows for a mode, given the operating system's current setting. */
export function effectiveMode(
  mode: AppearanceChoices['mode'],
  systemDark: boolean,
): 'light' | 'dark' {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}

/** Whether `a` and `b` agree on `keys` (by default, on every choice either one has). */
export function sameChoices<T extends Partial<AppearanceChoices>>(
  a: T,
  b: T,
  keys: readonly (keyof T)[] = Object.keys({ ...a, ...b }) as (keyof T)[],
): boolean {
  return keys.every((k) => a[k] === b[k]);
}

/** Only `keys` of `choices`, e.g. what one editor owns. */
export function pick<K extends keyof AppearanceChoices>(
  choices: AppearanceChoices,
  keys: readonly K[],
): Pick<AppearanceChoices, K> {
  const out = {} as Pick<AppearanceChoices, K>;
  for (const k of keys) out[k] = choices[k];
  return out;
}

/**
 * Shows or hides the sidebar exactly as its toggle does (same attribute and device cookie), and
 * tells the toggle so its label and aria-expanded follow.
 */
export function applyRail(collapsed: boolean): void {
  document.querySelector('.workbench')?.toggleAttribute('data-rail-collapsed', collapsed);
  document.cookie = `aicos_rail=${collapsed ? 'collapsed' : 'open'}; path=/; max-age=31536000; samesite=lax`;
  window.dispatchEvent(new CustomEvent<boolean>(RAIL_EVENT, { detail: collapsed }));
}
