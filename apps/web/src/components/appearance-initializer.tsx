'use client';

import { useLayoutEffect } from 'react';
import {
  APPEARANCE_EVENT,
  applyAppearance,
  applyRail,
  browserStorage,
  clearAppearance,
  legacyPreferenceKey,
  migratePreference,
  preferenceKey,
  readActive,
  readPreference,
  shouldApplyRail,
  writeActive,
} from './appearance';

/**
 * The one place device appearance is applied (Cowork slice 24). Mounted by the signed-in tenant
 * shell with the current person's opaque key. It first clears whatever a previous person left on
 * <html>, then applies this person's validated choices (colour mode, density, sidebar, zoom and
 * text sizes); until then (and outside the signed-in shell, after unmount) the safe defaults
 * hold. Renders nothing and makes no network request.
 */
export function AppearanceInitializer({ personKey }: { personKey: string }) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    clearAppearance(root);
    const storage = browserStorage();
    // Slice 24b: upgrade a version 1 record in place; on a failed write it stays as it was.
    migratePreference(storage, personKey);
    const read = readPreference(storage, personKey);
    applyAppearance(root, read.choices);
    if (shouldApplyRail(readActive(storage), personKey, read)) {
      applyRail(read.choices.rail === 'collapsed');
    }
    writeActive(storage, personKey);

    const reapply = () => applyAppearance(root, readPreference(storage, personKey).choices);
    const keys = [preferenceKey(personKey), legacyPreferenceKey(personKey)];
    // Another tab saved or reset this person's choices.
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || keys.includes(e.key)) reapply();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(APPEARANCE_EVENT, reapply);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(APPEARANCE_EVENT, reapply);
      clearAppearance(root);
    };
  }, [personKey]);
  return null;
}
