'use client';

import { useEffect } from 'react';

/**
 * Cowork 05c: after a proposal is applied or dismissed, the page opens at `#<field id>`; move
 * keyboard focus back to that editor field (or the section that shows it read-only).
 */
export function FocusField({ fallback }: { fallback: string }) {
  useEffect(() => {
    const id = decodeURIComponent(location.hash.slice(1));
    if (!id || id === 'proposal') return;
    const el = document.getElementById(id) ?? document.getElementById(fallback);
    if (!el) return;
    if (!/^(INPUT|SELECT|TEXTAREA|BUTTON|A)$/.test(el.tagName)) el.tabIndex = -1;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'center' });
  }, [fallback]);
  return null;
}
