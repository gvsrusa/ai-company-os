'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { Activity, CircleCheck, House, Map as MapIcon } from 'lucide-react';

const ROWS = '.list-pane .list-row, .inbox .inbox-title';

/**
 * J and K move focus through a list (Panes, ADR-0213): the list pane beside a record or the home
 * inbox. They act only while focus is already inside that list, so they never fire from elsewhere
 * on the page (WCAG 2.1.4: active only when the component has focus). Enter opens, natively.
 */
export function ListKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((key !== 'j' && key !== 'k') || e.metaKey || e.ctrlKey || e.altKey) return;
      const here = document.activeElement;
      const list = here?.closest('.list-pane, .inbox');
      if (!list || !here?.matches(ROWS)) return;
      const rows = [...list.querySelectorAll<HTMLAnchorElement>(ROWS)].filter(
        (r) => r.offsetParent !== null,
      );
      const at = rows.indexOf(here as HTMLAnchorElement);
      const row = rows[Math.min(rows.length - 1, Math.max(0, at + (key === 'j' ? 1 : -1)))];
      if (!row) return;
      e.preventDefault();
      row.focus();
      row.scrollIntoView({ block: 'nearest' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return null;
}

/** The phone tab bar (below 1024 px): the three places a person returns to most. */
export function TabBar({ tenantId, waiting }: { tenantId: string; waiting: number }) {
  const path = usePathname();
  const base = `/t/${tenantId}`;
  const tabs = [
    { href: base, text: 'Home', Icon: House, here: path === base },
    { href: `${base}/map`, text: 'Map', Icon: MapIcon, here: path === `${base}/map` },
    {
      href: `${base}/approvals`,
      text: 'Approvals',
      Icon: CircleCheck,
      here: path.startsWith(`${base}/approvals`),
      badge: waiting,
    },
    {
      href: `${base}/operations`,
      text: 'Operations',
      Icon: Activity,
      here: path.startsWith(`${base}/operations`),
    },
  ];
  return (
    <nav aria-label="Primary sections" className="tabbar">
      {tabs.map(({ href, text, Icon, here, badge }) => (
        <Link key={href} href={href} aria-current={here ? 'page' : undefined}>
          <Icon aria-hidden="true" className="size-5" />
          {text}
          {badge ? ' ' : null}
          {badge ? (
            <span className="tabbar-badge tabular-nums">
              {badge}
              <span className="sr-only"> waiting for you</span>
            </span>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}
