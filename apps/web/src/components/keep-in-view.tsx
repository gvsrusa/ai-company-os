'use client';

import { useEffect, useRef } from 'react';

/** Scrolls its parent into view inside a horizontally scrolling row (the current tab at 375 px). */
export function KeepInView() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    ref.current?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, []);
  return <span ref={ref} hidden />;
}

/** After paging (`…#id`), move focus to that heading so keyboard and screen-reader users land
 *  on the list, not the top of the page. Keyed by the caller so it reruns on every page. */
export function FocusOnHash({ id }: { id: string }) {
  useEffect(() => {
    if (location.hash !== `#${id}`) return;
    const el = document.getElementById(id);
    if (!el) return;
    el.tabIndex = -1;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'start' });
  }, [id]);
  return null;
}
