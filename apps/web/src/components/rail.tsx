'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * A <details> that is always open from `openFrom` px wide and a collapsed disclosure below it
 * (rail < 1024 px, attention overflow < 761 px). Server-rendered closed; CSS
 * (`::details-content`) keeps the content visible on wide screens before hydration, and this
 * effect sets `open` so older browsers and assistive technology see the same state.
 */
export function MediaDetails({
  openFrom,
  className,
  summary,
  children,
  closeOn,
  focusOnOpen = false,
}: {
  openFrom: number;
  className: string;
  summary: ReactNode;
  children: ReactNode;
  /** Close again (narrow screens only) whenever this value changes, e.g. after navigation. */
  closeOn?: string;
  /**
   * When a person opens it and the summary then hides itself (a one-way "Show N more"), move
   * focus to the first revealed link so keyboard and screen-reader users keep their place.
   */
  focusOnOpen?: boolean;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${openFrom}px)`);
    const sync = () => {
      if (ref.current) ref.current.open = mq.matches;
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, [openFrom, closeOn]);
  return (
    <details
      ref={ref}
      className={className}
      onToggle={(e) => {
        const el = e.currentTarget;
        if (focusOnOpen && el.open && !window.matchMedia(`(min-width: ${openFrom}px)`).matches)
          el.querySelector<HTMLElement>('a[href]')?.focus();
      }}
    >
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

/** The record a page shows inside a company (project, task…), so the rail can mark its parent. */
type Place = { companyId: string; label: string } | null;
const PlaceContext = createContext<{ place: Place; setPlace: (p: Place) => void }>({
  place: null,
  setPlace: () => {},
});

export function RailProvider({ children }: { children: ReactNode }) {
  const [place, setPlace] = useState<Place>(null);
  return <PlaceContext.Provider value={{ place, setPlace }}>{children}</PlaceContext.Provider>;
}

/** Rendered by a page below a company that is not under /c/:id (e.g. /p/:id, /task/:id). */
export function RailPlace({ companyId, label }: { companyId: string; label: string }) {
  const { setPlace } = useContext(PlaceContext);
  useEffect(() => {
    setPlace({ companyId, label });
    return () => setPlace(null);
  }, [companyId, label, setPlace]);
  return null;
}

export function RailNav({
  tenantId,
  companies,
}: {
  tenantId: string;
  companies: { id: string; name: string }[];
}) {
  const path = usePathname();
  const { place } = useContext(PlaceContext);
  const base = `/t/${tenantId}`;
  const current = (href: string, companyId?: string) =>
    path === href
      ? ('page' as const)
      : path.startsWith(`${href}/`) || (companyId && place?.companyId === companyId)
        ? ('location' as const)
        : undefined;
  const inCompany = companies.find((c) => current(`${base}/c/${c.id}`, c.id));
  const where = inCompany
    ? place?.companyId === inCompany.id
      ? `${inCompany.name} › ${place.label}`
      : inCompany.name
    : path.startsWith(`${base}/approvals`)
      ? 'Approvals'
      : path.startsWith(`${base}/operations`)
        ? 'Operations'
        : path === base
          ? 'Companies'
          : 'Workspace';
  return (
    <MediaDetails
      openFrom={1024}
      className="rail-toggle"
      closeOn={path}
      summary={
        <>
          <span className="where">
            <span className="sr-only">Current page: </span>
            {where}
          </span>
          <span className="menu-label">Menu</span>
        </>
      }
    >
      <div className="rail-body">
        <nav aria-label="Workspace">
          <ul className="rail-list">
            <li>
              <Link href={`${base}/approvals`} aria-current={current(`${base}/approvals`)}>
                Approvals
              </Link>
            </li>
            <li>
              <Link href={`${base}/operations`} aria-current={current(`${base}/operations`)}>
                Operations
              </Link>
            </li>
          </ul>
        </nav>
        <nav aria-label="Companies">
          <p className="rail-label" aria-hidden="true">
            Companies
          </p>
          <ul className="rail-list">
            {companies.map((c) => {
              const href = `${base}/c/${c.id}`;
              const here = current(href, c.id);
              return (
                <li key={c.id}>
                  <Link href={href} aria-current={here}>
                    {c.name}
                    {here === 'location' && place?.companyId === c.id && (
                      <span className="here">
                        <span className="sr-only">, viewing </span>
                        {place.label}
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
            {companies.length === 0 && (
              <li>
                <p className="empty rail-empty">No companies yet.</p>
              </li>
            )}
            <li>
              <Link href={base} aria-current={path === base ? 'page' : undefined}>
                All companies
              </Link>
            </li>
          </ul>
        </nav>
      </div>
    </MediaDetails>
  );
}
