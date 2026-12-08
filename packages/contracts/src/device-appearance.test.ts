import { describe, expect, it } from 'vitest';
import {
  APPEARANCE_SCHEMA_VERSION,
  APPEARANCE_SCHEMA_VERSION_V1,
  APPEARANCE_ZOOMS,
  AppearanceChoices,
  DEFAULT_APPEARANCE,
  DEFAULT_LAYOUT,
  DEFAULT_TYPOGRAPHY,
  DeviceAppearancePreference,
  DeviceAppearancePreferenceV1,
  DeviceAppearancePreferenceV2,
  LAYOUT_KEYS,
  TYPOGRAPHY_KEYS,
  TypographyChoices,
} from './index.js';

const v1 = {
  schemaVersion: APPEARANCE_SCHEMA_VERSION_V1,
  revision: 3,
  mode: 'dark',
  density: 'compact',
  rail: 'collapsed',
};
const valid = {
  ...v1,
  schemaVersion: APPEARANCE_SCHEMA_VERSION,
  zoom: 130,
  appText: 16,
  chatText: 18,
  monoText: 12.5,
};

describe('DeviceAppearancePreference', () => {
  it('is the version 2 record and accepts only the approved enums', () => {
    expect(DeviceAppearancePreference).toBe(DeviceAppearancePreferenceV2);
    expect(APPEARANCE_SCHEMA_VERSION).toBe(2);
    expect(DeviceAppearancePreference.parse(valid)).toEqual(valid);
    expect(AppearanceChoices.parse(DEFAULT_APPEARANCE)).toEqual({
      mode: 'system',
      density: 'comfortable',
      rail: 'expanded',
      zoom: 100,
      appText: 14,
      chatText: 15,
      monoText: 12.5,
    });
  });

  it.each([
    ['unknown mode', { ...valid, mode: 'sepia' }],
    ['unknown density', { ...valid, density: 'spacious' }],
    ['unknown rail', { ...valid, rail: 'icons' }],
    ['zoom off the steps', { ...valid, zoom: 105 }],
    ['zoom below range', { ...valid, zoom: 80 }],
    ['zoom above range', { ...valid, zoom: 160 }],
    ['zoom as text', { ...valid, zoom: '130' }],
    ['zoom as CSS', { ...valid, zoom: '130%' }],
    ['app text off the list', { ...valid, appText: 17 }],
    ['app text as a CSS length', { ...valid, appText: '1rem' }],
    ['chat text off the list', { ...valid, chatText: 17 }],
    ['mono text off the list', { ...valid, monoText: 12.25 }],
    ['font family', { ...valid, font: 'Comic Sans MS' }],
    ['font URL', { ...valid, fontUrl: 'https://evil.test/font.woff2' }],
    ['missing type choices (a version 1 body)', { ...v1, schemaVersion: 2 }],
    ['older schema', { ...valid, schemaVersion: 1 }],
    ['newer schema', { ...valid, schemaVersion: 3 }],
    ['missing schema', { ...valid, schemaVersion: undefined }],
    ['zero revision', { ...valid, revision: 0 }],
    ['fractional revision', { ...valid, revision: 1.5 }],
    ['string revision', { ...valid, revision: '3' }],
    ['custom CSS', { ...valid, css: 'body{display:none}' }],
    ['colour override', { ...valid, accent: '#ff0000' }],
    ['identity', { ...valid, email: 'alice@alpha.test' }],
    ['not an object', 'dark'],
    ['null', null],
  ])('rejects %s', (_, value) => {
    expect(DeviceAppearancePreference.safeParse(value).success).toBe(false);
  });

  it('keeps the defaults frozen and split between the two editors', () => {
    expect(Object.isFrozen(DEFAULT_APPEARANCE)).toBe(true);
    expect(Object.isFrozen(DEFAULT_LAYOUT)).toBe(true);
    expect(Object.isFrozen(DEFAULT_TYPOGRAPHY)).toBe(true);
    expect([...LAYOUT_KEYS, ...TYPOGRAPHY_KEYS].sort()).toEqual(
      Object.keys(DEFAULT_APPEARANCE).sort(),
    );
    expect(TypographyChoices.parse(DEFAULT_TYPOGRAPHY)).toEqual(DEFAULT_TYPOGRAPHY);
  });

  it('offers zoom from 90% to 150% in steps of 10', () => {
    expect(APPEARANCE_ZOOMS).toEqual([90, 100, 110, 120, 130, 140, 150]);
  });
});

describe('DeviceAppearancePreferenceV1 (upgrade source)', () => {
  it('still decodes a slice 24 record strictly', () => {
    expect(DeviceAppearancePreferenceV1.parse(v1)).toEqual(v1);
    expect(DeviceAppearancePreferenceV1.safeParse({ ...v1, zoom: 100 }).success).toBe(false);
    expect(DeviceAppearancePreferenceV1.safeParse(valid).success).toBe(false);
    expect(DeviceAppearancePreferenceV1.safeParse({ ...v1, mode: 'neon' }).success).toBe(false);
  });
});
