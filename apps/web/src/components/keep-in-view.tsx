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
