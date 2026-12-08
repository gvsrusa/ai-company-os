import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APP_TEXT_SIZES,
  APPEARANCE_ZOOMS,
  CHAT_TEXT_SIZES,
  DEFAULT_APPEARANCE,
  DEFAULT_TYPOGRAPHY,
  LAYOUT_KEYS,
  MONO_TEXT_SIZES,
  TYPOGRAPHY_KEYS,
} from '@aicos/contracts';
import {
  ROOT_ATTRS,
  applyAppearance,
  legacyPreferenceKey,
  migratePreference,
  preferenceKey,
  readPreference,
  resetPreference,
  rootAttributes,
  savePreference,
  type StorageLike,
} from '../../apps/web/src/components/appearance.js';
import { appearanceKeyFor } from '../../apps/web/src/server/appearance-key.js';

/**
 * Cowork 24b — zoom and text sizes kept in this browser only. Exercises the storage rules the
 * Appearance and Zoom-and-text-size editors share: the version 1 → 2 upgrade, two stale tabs
 * editing different fields, hostile stored text, blocked storage and failed upgrade writes.
 * There is no API or table for this preference (see tests/security/cowork-typography.test.ts).
 */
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

/** Storage whose writes fail (full quota or a blocked write), reads still working. */
class ReadOnlyStorage extends MemoryStorage {
  override setItem(): void {
    throw new DOMException('quota', 'QuotaExceededError');
  }
  override removeItem(): void {
    throw new DOMException('denied', 'SecurityError');
  }
}

/** Storage that accepts a write but keeps nothing (some embedded browsers). */
class ForgetfulStorage extends MemoryStorage {
  override setItem(): void {}
}

class FakeRoot {
  readonly attrs = new Map<string, string>();
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
  }
  removeAttribute(n: string) {
    this.attrs.delete(n);
  }
}

const alice = appearanceKeyFor('11111111-1111-4111-8111-111111111111');
const v1Dark = {
  schemaVersion: 1,
  revision: 7,
  mode: 'dark',
  density: 'compact',
  rail: 'collapsed',
};
const big = { zoom: 150, appText: 16, chatText: 18, monoText: 14 } as const;

describe('version 1 → version 2', () => {
  it('keeps an existing person’s saved appearance and revision', () => {
    const s = new MemoryStorage();
    s.setItem(legacyPreferenceKey(alice), JSON.stringify(v1Dark));
    const read = readPreference(s, alice);
    expect(read).toMatchObject({
      status: 'saved',
      revision: 7,
      legacy: true,
      choices: { mode: 'dark', density: 'compact', rail: 'collapsed', ...DEFAULT_TYPOGRAPHY },
    });
    expect(migratePreference(s, alice)).toBe('migrated');
    expect(JSON.parse(s.getItem(preferenceKey(alice))!)).toEqual({
      ...DEFAULT_TYPOGRAPHY,
      mode: 'dark',
      density: 'compact',
      rail: 'collapsed',
      schemaVersion: 2,
      revision: 7,
    });
    expect(s.map.has(legacyPreferenceKey(alice))).toBe(false);
  });

  it('upgrades on the first save too, from the version 1 revision', () => {
    const s = new MemoryStorage();
    s.setItem(legacyPreferenceKey(alice), JSON.stringify(v1Dark));
    expect(savePreference(s, alice, { zoom: 120 }, 6).status).toBe('conflict');
    expect(savePreference(s, alice, { zoom: 120 }, 7)).toMatchObject({
      status: 'saved',
      revision: 8,
      choices: { mode: 'dark', zoom: 120 },
    });
    expect(s.map.has(legacyPreferenceKey(alice))).toBe(false);
  });

  it('a failed upgrade write never deletes the last good record', () => {
    const s = new ReadOnlyStorage();
    s.map.set(legacyPreferenceKey(alice), JSON.stringify(v1Dark));
    expect(migratePreference(s, alice)).toBe('failed');
    expect(savePreference(s, alice, big, 7)).toEqual({ status: 'unavailable' });
    expect(resetPreference(s, alice, 7, TYPOGRAPHY_KEYS)).toEqual({ status: 'unavailable' });
    expect(s.map.get(legacyPreferenceKey(alice))).toBe(JSON.stringify(v1Dark));
    expect(s.map.has(preferenceKey(alice))).toBe(false);
    expect(readPreference(s, alice)).toMatchObject({ status: 'saved', revision: 7 });
  });

  it('reports a save only once the record reads back', () => {
    const s = new ForgetfulStorage();
    s.map.set(legacyPreferenceKey(alice), JSON.stringify(v1Dark));
    expect(savePreference(s, alice, big, 7)).toEqual({ status: 'unavailable' });
    expect(migratePreference(s, alice)).toBe('failed');
    expect(s.map.get(legacyPreferenceKey(alice))).toBe(JSON.stringify(v1Dark));
  });

  it('a version 2 record wins over a leftover version 1 record', () => {
    const s = new MemoryStorage();
    s.setItem(legacyPreferenceKey(alice), JSON.stringify(v1Dark));
    savePreference(s, alice, big, 7);
    s.setItem(legacyPreferenceKey(alice), JSON.stringify({ ...v1Dark, mode: 'light' }));
    expect(readPreference(s, alice)).toMatchObject({
      status: 'saved',
      revision: 8,
      choices: { mode: 'dark', ...big },
    });
  });
});

describe('two editors and stale tabs', () => {
  it('each editor merges only its own fields into the same record', () => {
    const s = new MemoryStorage();
    savePreference(s, alice, { mode: 'dark', density: 'compact', rail: 'collapsed' }, 0);
    savePreference(s, alice, big, 1);
    expect(readPreference(s, alice)).toEqual({
      status: 'saved',
      revision: 2,
      choices: { mode: 'dark', density: 'compact', rail: 'collapsed', ...big },
    });
  });

  it('a stale tab editing a different field gets the latest instead of overwriting', () => {
    const s = new MemoryStorage();
    savePreference(s, alice, { mode: 'dark' }, 0);
    // Tab A (Appearance) and tab B (Zoom and text size) both read revision 1.
    expect(savePreference(s, alice, { zoom: 130 }, 1)).toMatchObject({ revision: 2 });
    const stale = savePreference(s, alice, { density: 'compact' }, 1);
    expect(stale.status).toBe('conflict');
    if (stale.status === 'conflict') {
      expect(stale.current).toMatchObject({ revision: 2, choices: { mode: 'dark', zoom: 130 } });
    }
    expect(readPreference(s, alice).choices.density).toBe('comfortable');
    expect(resetPreference(s, alice, 1, TYPOGRAPHY_KEYS).status).toBe('conflict');
  });

  it('a typography reset restores just zoom and the three sizes, with an undo', () => {
    const s = new MemoryStorage();
    savePreference(s, alice, { mode: 'dark', rail: 'collapsed', ...big }, 0);
    const reset = resetPreference(s, alice, 1, TYPOGRAPHY_KEYS);
    expect(reset).toEqual({ status: 'reset', previous: big });
    expect(readPreference(s, alice)).toEqual({
      status: 'saved',
      revision: 2,
      choices: { ...DEFAULT_APPEARANCE, mode: 'dark', rail: 'collapsed' },
    });
    // Undo is a save of the previous fields from the reset's revision.
    expect(savePreference(s, alice, big, 2)).toMatchObject({ revision: 3, choices: big });
    // And the layout reset leaves zoom and sizes alone.
    resetPreference(s, alice, 3, LAYOUT_KEYS);
    expect(readPreference(s, alice).choices).toEqual({ ...DEFAULT_APPEARANCE, ...big });
  });
});

describe('hostile or broken stored text', () => {
  it.each([
    ['corrupt JSON', '{"schemaVersion":2,'],
    [
      'oversized',
      JSON.stringify({
        ...DEFAULT_APPEARANCE,
        schemaVersion: 2,
        revision: 1,
        pad: 'x'.repeat(600),
      }),
    ],
    ['unknown version', JSON.stringify({ ...DEFAULT_APPEARANCE, schemaVersion: 3, revision: 1 })],
    ['version 1 body under the version 2 key', JSON.stringify(v1Dark)],
    [
      'zoom off the steps',
      JSON.stringify({ ...DEFAULT_APPEARANCE, schemaVersion: 2, revision: 1, zoom: 175 }),
    ],
    [
      'CSS as a size',
      JSON.stringify({
        ...DEFAULT_APPEARANCE,
        schemaVersion: 2,
        revision: 1,
        appText: '16px;display:none',
      }),
    ],
    [
      'URL as a font',
      JSON.stringify({
        ...DEFAULT_APPEARANCE,
        schemaVersion: 2,
        revision: 1,
        font: 'url(https://evil.test/f.woff2)',
      }),
    ],
    ['prototype pollution', `{"__proto__":{"zoom":150},"schemaVersion":2,"revision":1}`],
  ])('%s is rejected, removed and never applied', (_, raw) => {
    const s = new MemoryStorage();
    s.setItem(preferenceKey(alice), raw);
    const read = readPreference(s, alice);
    expect(read).toEqual({ status: 'rejected', choices: DEFAULT_APPEARANCE, revision: 0 });
    expect(s.map.has(preferenceKey(alice))).toBe(false);
    const root = new FakeRoot();
    applyAppearance(root, read.choices);
    expect(root.attrs.size).toBe(0);
  });

  it('a corrupt version 1 record is removed without touching anything else', () => {
    const s = new MemoryStorage();
    s.setItem(legacyPreferenceKey(alice), '{"schemaVersion":1,"mode":"neon"}');
    expect(readPreference(s, alice).status).toBe('rejected');
    expect(s.map.size).toBe(0);
  });

  it.each([
    ['CSS', { zoom: '150%;}body{display:none' }],
    ['a URL', { appText: 'url(https://evil.test/x)' }],
    ['an unknown key', { fontFamily: 'Comic Sans MS' }],
    ['an off-list size', { chatText: 17 }],
  ])('a save carrying %s throws before anything is written', (_, patch) => {
    const s = new MemoryStorage();
    expect(() => savePreference(s, alice, patch as never, 0)).toThrow();
    expect(s.map.size).toBe(0);
  });

  it('blocked storage applies nothing and saves nothing', () => {
    expect(readPreference(null, alice)).toMatchObject({ status: 'unavailable', revision: 0 });
    expect(savePreference(null, alice, big, 0)).toEqual({ status: 'unavailable' });
    expect(migratePreference(null, alice)).toBe('unchanged');
  });
});

describe('page tokens', () => {
  const css = readFileSync(
    fileURLToPath(new URL('../../apps/web/src/app/globals.css', import.meta.url)),
    'utf8',
  );
  const block = css.slice(css.indexOf('/* Device zoom and text sizes (Cowork slice 24b)'));

  it('maps every non-default enum to exactly one relative token, and nothing else', () => {
    const expected = [
      ...APPEARANCE_ZOOMS.filter((v) => v !== DEFAULT_TYPOGRAPHY.zoom).map(
        (v) => `[data-appearance-zoom='${v}']`,
      ),
      ...APP_TEXT_SIZES.filter((v) => v !== DEFAULT_TYPOGRAPHY.appText).map(
        (v) => `[data-appearance-text='${v}']`,
      ),
      ...CHAT_TEXT_SIZES.filter((v) => v !== DEFAULT_TYPOGRAPHY.chatText).map(
        (v) => `[data-appearance-chat='${v}']`,
      ),
      ...MONO_TEXT_SIZES.filter((v) => v !== DEFAULT_TYPOGRAPHY.monoText).map(
        (v) => `[data-appearance-mono='${v}']`,
      ),
    ];
    const found = [
      ...block.matchAll(/:root(\[data-appearance-(?:zoom|text|chat|mono)='[^']+'\])/g),
    ].map((m) => m[1]);
    expect(found.sort()).toEqual(expected.sort());
    // Relative units only: percent of the browser's text size, or rem.
    for (const m of block.matchAll(/(?:font-size|--(?:app|chat|mono)-text-size):\s*([^;]+);/g)) {
      expect(m[1]).toMatch(/^(?:\d+(?:\.\d+)?(?:%|rem)|var\(--[\w-]+\)|calc\(.+\))$/);
    }
  });

  it('introduces no font, colour or URL', () => {
    expect(block).not.toMatch(/font-family:(?!\s*var\(--font-mono\))/);
    expect(block).not.toMatch(/url\(|@import|@font-face|#[0-9a-f]{3,8}\b|rgb\(|oklch\(/i);
  });

  it('every attribute the page can carry comes from the enumerated list', () => {
    const attrs = rootAttributes({
      ...DEFAULT_APPEARANCE,
      mode: 'dark',
      density: 'compact',
      ...big,
    });
    expect(Object.keys(attrs).sort()).toEqual([...ROOT_ATTRS].sort());
    expect(attrs).toMatchObject({
      'data-appearance-zoom': '150',
      'data-appearance-text': '16',
      'data-appearance-chat': '18',
      'data-appearance-mono': '14',
    });
  });
});
