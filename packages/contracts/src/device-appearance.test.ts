import { describe, expect, it } from 'vitest';
import {
  APPEARANCE_SCHEMA_VERSION,
  AppearanceChoices,
  DEFAULT_APPEARANCE,
  DeviceAppearancePreference,
} from './index.js';

const valid = {
  schemaVersion: APPEARANCE_SCHEMA_VERSION,
  revision: 3,
  mode: 'dark',
  density: 'compact',
  rail: 'collapsed',
};

describe('DeviceAppearancePreference', () => {
  it('accepts only the approved enums at the current schema version', () => {
    expect(DeviceAppearancePreference.parse(valid)).toEqual(valid);
    expect(AppearanceChoices.parse(DEFAULT_APPEARANCE)).toEqual({
      mode: 'system',
      density: 'comfortable',
      rail: 'expanded',
    });
  });

  it.each([
    ['unknown mode', { ...valid, mode: 'sepia' }],
    ['unknown density', { ...valid, density: 'spacious' }],
    ['unknown rail', { ...valid, rail: 'icons' }],
    ['older schema', { ...valid, schemaVersion: 0 }],
    ['newer schema', { ...valid, schemaVersion: 2 }],
    ['missing schema', { revision: 1, mode: 'dark', density: 'compact', rail: 'expanded' }],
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

  it('keeps the default frozen', () => {
    expect(Object.isFrozen(DEFAULT_APPEARANCE)).toBe(true);
  });
});
