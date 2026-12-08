'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  Building2,
  CircleCheck,
  House,
  LifeBuoy,
  Map as MapIcon,
  SunMoon,
} from 'lucide-react';
import { MORE_SECTIONS, SECTIONS } from './sections';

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
type Place = { companyId: string; label: string; section?: string } | null;
const PlaceContext = createContext<{ place: Place; setPlace: (p: Place) => void }>({
  place: null,
  setPlace: () => {},
});

export function RailProvider({ children }: { children: ReactNode }) {
  const [place, setPlace] = useState<Place>(null);
  return <PlaceContext.Provider value={{ place, setPlace }}>{children}</PlaceContext.Provider>;
}

/** Rendered by a page below a company that is not under /c/:id (e.g. /p/:id, /task/:id). */
export function RailPlace({
  companyId,
  label,
  section,
}: {
  companyId: string;
  label: string;
  /** The company section the record belongs to (e.g. `portfolio`), marked in the rail. */
  section?: string;
}) {
  const { setPlace } = useContext(PlaceContext);
  useEffect(() => {
    setPlace({ companyId, label, ...(section ? { section } : {}) });
    return () => setPlace(null);
  }, [companyId, label, section, setPlace]);
  return null;
}

/** "Alice Alpha" → "AA"; one word gives its first two letters. */
export const initials = (name: string) => {
  const [first = '', second] = name.trim().split(/\s+/);
  return (second ? first.charAt(0) + second.charAt(0) : first.slice(0, 2)).toUpperCase();
};

/**
 * Sidebar: organization, workspace links with the
 * approvals count, companies with the open company's sections, and the account.
 */
export function RailNav({
  tenantId,
  tenantName,
  role,
  userName,
  waiting,
  companies,
}: {
  tenantId: string;
  tenantName: string;
  role: string;
  userName: string;
  /** Approvals the signed-in person can decide. */
  waiting: number;
  companies: { id: string; name: string }[];
}) {
  const path = usePathname();
  const { place } = useContext(PlaceContext);
  const base = `/t/${tenantId}`;
  const page = (href: string) => (path === href ? ('page' as const) : undefined);
  const under = (href: string) =>
    path === href
      ? ('page' as const)
      : path.startsWith(`${href}/`)
        ? ('location' as const)
        : undefined;
  /** "Secrets" on a company section page; nothing on the company's overview. */
  const sectionName = (companyHref: string) =>
    [...SECTIONS, ...MORE_SECTIONS].find(([seg]) => seg && path === `${companyHref}/${seg}`)?.[1];
  const inCompany = companies.find(
    (c) =>
      path === `${base}/c/${c.id}` ||
      path.startsWith(`${base}/c/${c.id}/`) ||
      place?.companyId === c.id,
  );
  /** Cowork 27: support reports are filed from the current (or first) company. */
  const reportIn = inCompany ?? companies[0];
  const where = inCompany
    ? place?.companyId === inCompany.id
      ? `${inCompany.name} › ${place.label}`
      : [inCompany.name, sectionName(`${base}/c/${inCompany.id}`)].filter(Boolean).join(' › ')
    : path.startsWith(`${base}/approvals`)
      ? 'Approvals'
      : path === `${base}/map`
        ? 'Map'
        : path.startsWith(`${base}/operations`)
          ? 'Operations'
          : path === base
            ? 'Home'
            : 'Workspace';
  const sectionLink = (companyHref: string, [seg, text]: readonly [string, string]) => {
    const href = seg ? `${companyHref}/${seg}` : companyHref;
    return (
      <li key={seg}>
        <Link
          href={href}
          aria-current={
            page(href) ??
            (seg && place?.section === seg && companyHref.endsWith(`/c/${place.companyId}`)
              ? 'location'
              : undefined)
          }
        >
          {text}
        </Link>
      </li>
    );
  };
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
        <Link href="/" className="org-box">
          <span className="org-logo" aria-hidden="true">
            {initials(tenantName)}
          </span>
          <span className="org-name">{tenantName}</span>
          <small>
            {role}
            <span className="sr-only">, </span>
            <span className="ml-2 underline decoration-border-strong underline-offset-2">
              switch
            </span>
            <span className="sr-only"> organization</span>
          </small>
        </Link>
        <nav aria-label="Workspace">
          <ul className="rail-list">
            <li>
              <Link href={base} aria-current={page(base)}>
                <House aria-hidden="true" />
                Home
              </Link>
            </li>
            <li>
              <Link href={`${base}/map`} aria-current={page(`${base}/map`)}>
                <MapIcon aria-hidden="true" />
                Map
              </Link>
            </li>
            <li>
              <Link href={`${base}/approvals`} aria-current={under(`${base}/approvals`)}>
                <CircleCheck aria-hidden="true" />
                Approvals
                {waiting > 0 ? (
                  <span className="count due">
                    <span className="sr-only">, </span>
                    {waiting}
                    <span className="sr-only"> waiting for you</span>
                  </span>
                ) : (
                  <span className="sr-only">, none waiting</span>
                )}
              </Link>
            </li>
            <li>
              <Link href={`${base}/operations`} aria-current={under(`${base}/operations`)}>
                <Activity aria-hidden="true" />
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
              const open = inCompany?.id === c.id;
              const inMore = MORE_SECTIONS.some(
                ([seg]) =>
                  path === `${href}/${seg}` || (place?.companyId === c.id && place.section === seg),
              );
              return (
                <li key={c.id}>
                  <Link href={href} aria-current={open ? 'location' : undefined}>
                    <Building2 aria-hidden="true" />
                    {c.name}
                    {open && place?.companyId === c.id && (
                      <span className="sr-only">
                        <span className="sr-only">, viewing </span>
                        {place.label}
                      </span>
                    )}
                  </Link>
                  {open && (
                    <nav aria-label="Company sections">
                      <ul className="rail-tree">
                        {SECTIONS.map((s) => sectionLink(href, s))}
                        <li>
                          {/* Keyed by path so it reopens when navigation lands inside it. */}
                          <details className="rail-more" key={path} open={inMore || undefined}>
                            <summary>More sections</summary>
                            <ul>{MORE_SECTIONS.map((s) => sectionLink(href, s))}</ul>
                          </details>
                        </li>
                      </ul>
                    </nav>
                  )}
                </li>
              );
            })}
            {companies.length === 0 && (
              <li>
                <p className="empty rail-empty">No companies yet.</p>
              </li>
            )}
          </ul>
        </nav>
        <nav aria-label="Account">
          <ul className="rail-list rail-account">
            <li>
              <Link
                href={`${base}/settings/appearance`}
                aria-current={page(`${base}/settings/appearance`)}
              >
                <SunMoon aria-hidden="true" />
                Appearance
              </Link>
            </li>
            {reportIn && (
              <li>
                <Link
                  href={`${base}/c/${reportIn.id}/feedback`}
                  aria-current={page(`${base}/c/${reportIn.id}/feedback`)}
                >
                  <LifeBuoy aria-hidden="true" />
                  Report a problem
                </Link>
              </li>
            )}
          </ul>
        </nav>
        <div className="rail-user">
          <span className="avatar" aria-hidden="true">
            {initials(userName)}
          </span>
          <span className="user-name">{userName}</span>
          <form action="/auth/logout" method="post">
            <button type="submit">Sign out</button>
          </form>
        </div>
      </div>
    </MediaDetails>
  );
}
