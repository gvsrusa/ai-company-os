import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_APPEARANCE } from '@aicos/contracts';
import {
  ACTIVE_KEY,
  DENSITY_ATTR,
  MODE_ATTR,
  MONO_ATTR,
  ROOT_ATTRS,
  TEXT_ATTR,
  ZOOM_ATTR,
  applyAppearance,
  legacyPreferenceKey,
  migratePreference,
  clearAppearance,
  effectiveMode,
  preferenceKey,
  readActive,
  readPreference,
  resetPreference,
  rootAttributes,
  savePreference,
  shouldApplyRail,
  writeActive,
  type StorageLike,
  appearanceBootScript,
} from './appearance';
import { appearanceKeyFor } from '../server/appearance-key';

class MemoryStorage implements StorageLike {
  readonly map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

/** Storage that throws on every call, as Safari private mode or blocked site data does. */
const broken: StorageLike = {
  getItem: () => {
    throw new DOMException('denied', 'SecurityError');
  },
  setItem: () => {
    throw new DOMException('quota', 'QuotaExceededError');
  },
  removeItem: () => {
    throw new DOMException('denied', 'SecurityError');
  },
};

class FakeRoot {
  readonly attrs = new Map<string, string>();
  getAttribute(n: string) {
    return this.attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
  }
  removeAttribute(n: string) {
    this.attrs.delete(n);
  }
}

const alice = appearanceKeyFor('11111111-1111-4111-8111-111111111111');
const bob = appearanceKeyFor('22222222-2222-4222-8222-222222222222');
const dark = { mode: 'dark', density: 'compact', rail: 'collapsed' } as const;
const darkAll = { ...DEFAULT_APPEARANCE, ...dark };

describe('pre-paint appearance', () => {
  const legacy = JSON.stringify({ schemaVersion: 1, revision: 2, ...dark });
  const current = { schemaVersion: 2, revision: 3, ...darkAll };

  function boot(storage: StorageLike) {
    const root = new FakeRoot();
    for (const attr of ROOT_ATTRS) root.setAttribute(attr, 'stale');
    runInNewContext(appearanceBootScript(alice), {
      document: { documentElement: root },
      localStorage: storage,
    });
    return Object.fromEntries(root.attrs);
  }

  it('applies all current choices ahead of the legacy record', () => {
    const storage = new MemoryStorage();
    storage.setItem(legacyPreferenceKey(alice), legacy);
    const choices = {
      ...darkAll,
      mode: 'light',
      zoom: 150,
      appText: 16,
      chatText: 18,
      monoText: 13,
    } as const;
    storage.setItem(preferenceKey(alice), JSON.stringify({ ...current, ...choices }));
    expect(boot(storage)).toEqual(rootAttributes(choices));
    storage.setItem(preferenceKey(alice), JSON.stringify({ ...current, ...DEFAULT_APPEARANCE }));
    expect(boot(storage)).toEqual({});
  });

  it('reads the legacy layout without migrating it', () => {
    const storage = new MemoryStorage();
    storage.setItem(legacyPreferenceKey(alice), legacy);
    expect(boot(storage)).toEqual({ [MODE_ATTR]: 'dark', [DENSITY_ATTR]: 'compact' });
    expect([...storage.map]).toEqual([[legacyPreferenceKey(alice), legacy]]);
    storage.setItem(legacyPreferenceKey(alice), JSON.stringify(current));
    expect(boot(storage)).toEqual({});
  });

  it.each([
    ['oversized', ' '.repeat(512) + JSON.stringify(current)],
    ['corrupt', '{'],
    ['array', '[]'],
    ['null', 'null'],
    ['unknown key', JSON.stringify({ ...current, css: 'hidden' })],
    ['wrong schema', legacy],
    ['missing field', JSON.stringify({ ...current, rail: undefined })],
    ['invalid rail', JSON.stringify({ ...current, rail: 'hidden' })],
    ['unexpected size', JSON.stringify({ ...current, monoText: 42 })],
    ['numeric string', JSON.stringify({ ...current, zoom: '100' })],
    ['invalid revision', JSON.stringify({ ...current, revision: 0 })],
  ])('clears stale attributes on %s without changing storage or using v1', (_, raw) => {
    const storage = new MemoryStorage();
    storage.setItem(preferenceKey(alice), raw);
    storage.setItem(legacyPreferenceKey(alice), legacy);
    const before = [...storage.map];
    expect(boot(storage)).toEqual({});
    expect([...storage.map]).toEqual(before);
  });

  it('clears stale attributes when storage throws', () => {
    expect(boot(broken)).toEqual({});
  });

  it('emits nothing for an unsafe person key', () => {
    expect(appearanceBootScript(alice + '</script>')).toBe('');
  });
});

describe('person key', () => {
  it('is opaque, stable and distinct per subject', () => {
    expect(alice).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(alice).toBe(appearanceKeyFor('11111111-1111-4111-8111-111111111111'));
    expect(alice).not.toBe(bob);
    expect(preferenceKey(alice)).not.toContain('1111');
  });
  it('refuses anything else as a storage namespace', () => {
    expect(() => preferenceKey('')).toThrow();
    expect(() => preferenceKey('../alice')).toThrow();
    expect(() => preferenceKey('alice@alpha.test')).toThrow();
  });
});

describe('reading stored preferences (untrusted input)', () => {
  it('starts with the defaults when nothing is saved', () => {
    const r = readPreference(new MemoryStorage(), alice);
    expect(r).toEqual({ status: 'none', choices: DEFAULT_APPEARANCE, revision: 0 });
  });

  it.each([
    ['not JSON', '{dark'],
    ['wrong shape', JSON.stringify({ mode: 'dark' })],
    [
      'unknown enum',
      JSON.stringify({
        schemaVersion: 1,
        revision: 1,
        mode: 'neon',
        density: 'compact',
        rail: 'expanded',
      }),
    ],
    ['extra key', JSON.stringify({ schemaVersion: 1, revision: 1, ...dark, css: 'x' })],
    ['obsolete schema', JSON.stringify({ schemaVersion: 0, revision: 4, ...dark })],
    ['oversized', JSON.stringify({ schemaVersion: 1, revision: 1, ...dark, pad: 'x'.repeat(600) })],
  ])('rejects and removes %s', (_, raw) => {
    const s = new MemoryStorage();
    s.setItem(preferenceKey(alice), raw);
    const r = readPreference(s, alice);
    expect(r.status).toBe('rejected');
    expect(r.choices).toEqual(DEFAULT_APPEARANCE);
    expect(s.map.has(preferenceKey(alice))).toBe(false);
  });

  it('treats unavailable storage as defaults, never as an error page', () => {
    expect(readPreference(null, alice).status).toBe('unavailable');
    expect(readPreference(broken, alice)).toEqual({
      status: 'unavailable',
      choices: DEFAULT_APPEARANCE,
      revision: 0,
    });
    expect(savePreference(broken, alice, dark, 0)).toEqual({ status: 'unavailable' });
    expect(savePreference(null, alice, dark, 0)).toEqual({ status: 'unavailable' });
    expect(resetPreference(broken, alice, 0)).toEqual({ status: 'unavailable' });
    expect(readActive(broken)).toBeNull();
    expect(() => writeActive(broken, alice)).not.toThrow();
  });

  it('reports a full storage on save without throwing', () => {
    const s = new MemoryStorage();
    s.setItem = () => {
      throw new DOMException('quota', 'QuotaExceededError');
    };
    expect(savePreference(s, alice, dark, 0)).toEqual({ status: 'unavailable' });
  });
});

describe('saving, revisions and reset', () => {
  it('saves, then reads back the same choices for the same person only', () => {
    const s = new MemoryStorage();
    expect(savePreference(s, alice, dark, 0)).toEqual({
      status: 'saved',
      revision: 1,
      choices: darkAll,
    });
    expect(readPreference(s, alice)).toEqual({ status: 'saved', choices: darkAll, revision: 1 });
    // A second account on the same browser starts with its own (default) settings.
    expect(readPreference(s, bob).status).toBe('none');
    // Stored text carries no identity, only enums and counters.
    const stored = s.getItem(preferenceKey(alice)) ?? '';
    expect(Object.keys(JSON.parse(stored)).sort()).toEqual([
      'appText',
      'chatText',
      'density',
      'mode',
      'monoText',
      'rail',
      'revision',
      'schemaVersion',
      'zoom',
    ]);
  });

  it('refuses a save from an obsolete revision and returns the latest instead', () => {
    const s = new MemoryStorage();
    savePreference(s, alice, dark, 0); // revision 1, e.g. another tab
    const stale = savePreference(s, alice, { ...dark, mode: 'light' }, 0);
    expect(stale.status).toBe('conflict');
    if (stale.status === 'conflict')
      expect(stale.current).toMatchObject({ revision: 1, choices: dark });
    expect(readPreference(s, alice).choices.mode).toBe('dark');
    expect(savePreference(s, alice, { ...dark, mode: 'light' }, 1)).toMatchObject({ revision: 2 });
    expect(resetPreference(s, alice, 1).status).toBe('conflict');
  });

  it('rejects choices outside the contract before writing', () => {
    const s = new MemoryStorage();
    expect(() =>
      savePreference(s, alice, { ...dark, mode: 'neon' } as unknown as typeof dark, 0),
    ).toThrow();
    expect(s.map.size).toBe(0);
  });

  it('reset removes only this person and returns what to undo to', () => {
    const s = new MemoryStorage();
    savePreference(s, alice, dark, 0);
    savePreference(s, bob, { ...dark, mode: 'light' }, 0);
    expect(resetPreference(s, alice, 1)).toEqual({ status: 'reset', previous: darkAll });
    expect(readPreference(s, alice).status).toBe('none');
    expect(readPreference(s, bob).choices.mode).toBe('light');
    // Undo is a save from revision 0.
    expect(savePreference(s, alice, dark, 0)).toMatchObject({ status: 'saved', revision: 1 });
    expect(resetPreference(new MemoryStorage(), alice, 0)).toEqual({
      status: 'reset',
      previous: null,
    });
  });
});

describe('applying to the page', () => {
  it('suppresses transitions through the style flush only when the mode changes', () => {
    const root = new FakeRoot();
    const set = vi.spyOn(root, 'setAttribute');
    const switching = 'data-appearance-switching';
    const readColor = vi.fn();
    const flush = vi.fn(() => ({
      get color() {
        readColor(root.getAttribute(switching), root.getAttribute(MODE_ATTR));
        return 'black';
      },
    }));
    const frame = vi.fn<(callback: FrameRequestCallback) => number>(() => 1);
    vi.stubGlobal('window', { getComputedStyle: flush });
    vi.stubGlobal('requestAnimationFrame', frame);
    try {
      applyAppearance(root, darkAll);
      expect(set.mock.calls[0]).toEqual([switching, 'true']);
      expect(flush).toHaveBeenCalledWith(root);
      expect(readColor).toHaveBeenLastCalledWith('true', 'dark');
      expect(root.getAttribute(switching)).toBe('true');
      frame.mock.calls[0]![0](0);
      expect(root.getAttribute(switching)).toBeNull();

      applyAppearance(root, { ...darkAll, zoom: 150 });
      expect(root.getAttribute(switching)).toBeNull();
      expect(frame).toHaveBeenCalledTimes(1);
      expect(flush).toHaveBeenCalledTimes(1);

      applyAppearance(root, DEFAULT_APPEARANCE);
      expect(readColor).toHaveBeenLastCalledWith('true', null);
      frame.mock.calls[1]![0](16);
      expect(root.getAttribute(switching)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('system mode and standard density set no attribute, so the OS setting applies', () => {
    expect(Object.values(rootAttributes(DEFAULT_APPEARANCE)).every((v) => v === null)).toBe(true);
    expect(rootAttributes(darkAll)).toMatchObject({
      [MODE_ATTR]: 'dark',
      [DENSITY_ATTR]: 'compact',
    });
  });

  it('follows system changes only in system mode', () => {
    expect(effectiveMode('system', true)).toBe('dark');
    expect(effectiveMode('system', false)).toBe('light');
    expect(effectiveMode('light', true)).toBe('light');
    expect(effectiveMode('dark', false)).toBe('dark');
  });

  it('switching to system removes a forced mode; clearing leaves no prior person values', () => {
    const root = new FakeRoot();
    applyAppearance(root, darkAll);
    expect(root.attrs.get(MODE_ATTR)).toBe('dark');
    applyAppearance(root, { ...darkAll, mode: 'system', density: 'comfortable' });
    expect(root.attrs.size).toBe(0);
    applyAppearance(root, darkAll);
    clearAppearance(root);
    expect(root.attrs.size).toBe(0);
  });

  it('moves the sidebar for a new person, not on a reload by the same person', () => {
    const saved = { status: 'saved', choices: darkAll, revision: 1 } as const;
    const none = { status: 'none', choices: DEFAULT_APPEARANCE, revision: 0 } as const;
    expect(shouldApplyRail(alice, alice, saved)).toBe(false);
    expect(shouldApplyRail(alice, bob, none)).toBe(true);
    expect(shouldApplyRail(null, alice, saved)).toBe(true);
    expect(shouldApplyRail(null, alice, none)).toBe(false);
  });

  it('remembers only a valid opaque key as the active person', () => {
    const s = new MemoryStorage();
    writeActive(s, alice);
    expect(readActive(s)).toBe(alice);
    s.setItem(ACTIVE_KEY, 'alice@alpha.test');
    expect(readActive(s)).toBeNull();
  });
});

describe('no server writes', () => {
  it('appearance code never calls the API, a server action or fetch', () => {
    const files = [
      './appearance.ts',
      './appearance-initializer.tsx',
      '../app/t/[tenantId]/settings/appearance/appearance-editor.tsx',
      '../app/t/[tenantId]/settings/appearance/typography/typography-editor.tsx',
    ].map((f) => readFileSync(fileURLToPath(new URL(f, import.meta.url)), 'utf8'));
    for (const src of files) {
      expect(src).not.toMatch(/\bfetch\(|@\/server\/|['"]use server['"]|-actions'/);
    }
  });
});

describe('zoom and text sizes (slice 24b)', () => {
  it('sets one enumerated attribute per non-default choice and clears all of them', () => {
    const root = new FakeRoot();
    applyAppearance(root, { ...DEFAULT_APPEARANCE, zoom: 150, appText: 16, monoText: 12.5 });
    expect(Object.fromEntries(root.attrs)).toEqual({ [ZOOM_ATTR]: '150', [TEXT_ATTR]: '16' });
    applyAppearance(root, { ...DEFAULT_APPEARANCE, monoText: 13 });
    expect(Object.fromEntries(root.attrs)).toEqual({ [MONO_ATTR]: '13' });
    applyAppearance(root, { ...darkAll, zoom: 90, chatText: 18 });
    clearAppearance(root);
    expect(root.attrs.size).toBe(0);
    expect(ROOT_ATTRS).toHaveLength(6);
  });

  it('never puts anything but an approved enum on the page', () => {
    const root = new FakeRoot();
    expect(() =>
      applyAppearance(root, { ...DEFAULT_APPEARANCE, zoom: '150%' } as unknown as typeof darkAll),
    ).toThrow();
    expect(root.attrs.size).toBe(0);
  });

  it('reads a version 1 record and upgrades it with the same revision', () => {
    const s = new MemoryStorage();
    s.setItem(
      legacyPreferenceKey(alice),
      JSON.stringify({ schemaVersion: 1, revision: 4, ...dark }),
    );
    expect(readPreference(s, alice)).toEqual({
      status: 'saved',
      choices: darkAll,
      revision: 4,
      legacy: true,
    });
    expect(migratePreference(s, alice)).toBe('migrated');
    expect(s.map.has(legacyPreferenceKey(alice))).toBe(false);
    expect(readPreference(s, alice)).toEqual({ status: 'saved', choices: darkAll, revision: 4 });
    expect(migratePreference(s, alice)).toBe('unchanged');
  });
});
