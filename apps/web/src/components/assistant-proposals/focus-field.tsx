'use client';

import { useEffect } from 'react';
import { useSearchParams } from 'next/navigation';

/**
 * Cowork 05c: after a proposal is applied or dismissed, the page opens at `#<field id>`; move
 * keyboard focus back to that editor field (or the section that shows it read-only). The apply
 * action redirects to the same route with new search params, a soft navigation that keeps this
 * component mounted, so the effect is keyed on the search string to run after each commit.
 */
export function FocusField({ fallback }: { fallback: string }) {
  const search = useSearchParams().toString();
  useEffect(() => {
    const id = decodeURIComponent(location.hash.slice(1));
    if (!id || id === 'proposal') return;
    const el = document.getElementById(id) ?? document.getElementById(fallback);
    if (!el) return;
    if (!/^(INPUT|SELECT|TEXTAREA|BUTTON|A)$/.test(el.tagName)) el.tabIndex = -1;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'center' });
  }, [fallback, search]);
  return null;
}
