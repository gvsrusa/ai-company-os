import Link from 'next/link';
import { FocusOnHash } from '@/components/keep-in-view';
import type { ReactNode } from 'react';
import { Check, CircleSlash, Clock, Eye, LoaderCircle, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { label } from './chrome';
import { KeepInView } from './keep-in-view';

// Green only for outcomes; lifecycle states (active, draft, proposed, archived…) stay neutral so
// colour marks what needs attention or what was achieved.
const GOOD = new Set([
  'succeeded',
  'done',
  'accepted',
  'approved',
  'verified',
  'healthy',
  'executed',
]);
const RUN = new Set(['running', 'in_progress', 'queued']);
const WAIT = new Set(['in_review', 'paused', 'pending', 'blocked', 'requested']);
const BAD = new Set(['failed', 'rejected', 'revoked', 'expired']);
const OFF = new Set(['offline']);

/**
 * A record status as a word plus an icon, so the state never rests on colour alone. Panes
 * (ADR-0213): no box, state text with its glyph. Waiting on a person is amber, outcomes green or
 * red, running and lifecycle states stay grey.
 */
export function StatusBadge({ status, text }: { status: string; text?: string }) {
  const words = text ?? label(status.replace(/_/g, ' '));
  const base =
    'h-auto gap-1 rounded-none border-0 bg-transparent px-0 py-0 text-[13px] font-medium [&>svg]:size-3.5!';
  if (GOOD.has(status))
    return (
      <Badge variant="outline" className={`${base} text-success`}>
        <Check aria-hidden="true" />
        {words}
      </Badge>
    );
  if (RUN.has(status))
    return (
      <Badge variant="outline" className={`${base} text-muted-foreground`}>
        <LoaderCircle aria-hidden="true" />
        {words}
      </Badge>
    );
  if (WAIT.has(status))
    return (
      <Badge variant="outline" className={`${base} text-person`}>
        <Clock aria-hidden="true" />
        {words}
      </Badge>
    );
  if (BAD.has(status))
    return (
      <Badge variant="outline" className={`${base} text-destructive`}>
        <X aria-hidden="true" />
        {words}
      </Badge>
    );
  return (
    <Badge variant="outline" className={`${base} text-muted-foreground`}>
      {OFF.has(status) && <CircleSlash aria-hidden="true" />}
      {words}
    </Badge>
  );
}

/**
 * The record's head (Panes, ADR-0213): no box. A large title, the reading (a value the system
 * wrote, e.g. a revision) under it, the facts as one quiet line, then the actions in a row.
 */
export function PageHead({
  title,
  icon: _icon,
  meta,
  lede,
  actions,
  readOnly,
  reading,
}: {
  title: string;
  /** The record's name as the system wrote it (a revision), set under the title. */
  reading?: string | undefined;
  icon?: ReactNode;
  meta?: ReactNode;
  lede?: ReactNode;
  actions?: ReactNode;
  /** Shown instead of actions to people who cannot change this record. */
  readOnly?: string | undefined;
}) {
  return (
    <header className="page-head">
      {/* ponytail: `icon` is accepted and ignored; the title carries the page. */}
      <h1>{title}</h1>
      {reading && <p className="page-reading">{reading}</p>}
      {(meta || readOnly) && (
        <p className="page-meta">
          {meta}
          {readOnly && (
            <span className="inline-flex items-center gap-1.5">
              <Eye aria-hidden="true" className="size-4" />
              {readOnly}
            </span>
          )}
        </p>
      )}
      {lede && <p className="page-lede">{lede}</p>}
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

/**
 * A titled region (Panes, ADR-0213): no box. A small semibold head with its count and action, the
 * content under it; rows bleed to the column edge so hover fills line up with the head.
 */
export function Section({
  id,
  title,
  count,
  action,
  children,
  className,
}: {
  id: string;
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`sec ${className ?? ''}`} aria-labelledby={id}>
      <div className="sec-head">
        <h2 id={id}>
          {title}
          {count !== undefined && (
            <span className="sec-count">
              <span className="sr-only">(</span>
              {count}
              <span className="sr-only">)</span>
            </span>
          )}
        </h2>
        {action && <div className="sec-action">{action}</div>}
      </div>
      <div className="sec-body">{children}</div>
    </section>
  );
}

/**
 * A record's properties (Panes, ADR-0213): label beside value, as in an issue sidebar, set under
 * the record's head.
 */
export function Strip({
  label: name,
  bays,
}: {
  label: string;
  bays: { label: string; value: ReactNode; mono?: boolean }[];
}) {
  return (
    <div role="group" aria-label={name} className="props">
      <dl>
        {bays.map((b) => (
          <div key={b.label}>
            <dt>{b.label}</dt>
            <dd className={b.mono ? 'font-mono text-[12.5px]' : undefined}>{b.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** A value the system wrote (id, revision, digest): mono, ADR-0213. */
export const Mono = ({ children }: { children: ReactNode }) => (
  <span className="font-mono text-[0.92em]">{children}</span>
);

/**
 * Page-level tabs as links (`?tab=`), so each tab has a URL, Back works and the server renders
 * only the open one. The current tab is `aria-current="page"`.
 */
export function TabNav({
  label: name,
  tabs,
  current,
  href,
}: {
  label: string;
  tabs: { key: string; text: string; count?: number }[];
  current: string;
  href: (key: string) => string;
}) {
  return (
    <nav
      aria-label={name}
      className="mb-5 flex max-w-full scroll-px-8 gap-x-5 overflow-x-auto border-b [scrollbar-width:none] max-sm:pr-6 max-sm:[mask-image:linear-gradient(to_right,#000_calc(100%-1.5rem),transparent)] sm:flex-wrap"
    >
      {tabs.map((t) => (
        <Link
          key={t.key}
          href={href(t.key)}
          aria-current={t.key === current ? 'page' : undefined}
          className="-mb-px inline-flex h-10 items-center gap-1.5 border-b-2 border-transparent text-sm font-medium whitespace-nowrap text-muted-foreground no-underline hover:text-foreground focus-visible:-outline-offset-2 aria-[current=page]:border-foreground aria-[current=page]:text-foreground max-lg:min-h-11"
        >
          {t.key === current && <KeepInView />}
          {t.text}
          {t.count !== undefined && t.count > 0 && (
            <span className="font-normal text-muted-foreground tabular-nums">{t.count}</span>
          )}
        </Link>
      ))}
    </nav>
  );
}

/** Cursor navigation for record lists. These endpoints only issue forward cursors. */
export function ListPages({
  label,
  base,
  cursor,
  nextCursor,
  anchor,
  param = 'cursor',
  keep = {},
}: {
  label: string;
  base: string;
  cursor: string | undefined;
  nextCursor: string | null;
  anchor: string;
  /** The query parameter carrying this list's cursor (a page with two pageable lists). */
  param?: string;
  /** Other query parameters to keep on both links (another list's cursor, a filter). */
  keep?: Record<string, string>;
}) {
  if (!cursor && !nextCursor) return null;
  const href = (c?: string) => {
    const q = new URLSearchParams(keep);
    if (c) q.set(param, c);
    const s = q.toString();
    return `${base}${s ? `?${s}` : ''}#${anchor}`;
  };
  return (
    <nav
      aria-label={label}
      className="flex flex-wrap items-center justify-end gap-4 border-t px-4 py-3"
    >
      <FocusOnHash key={cursor ?? 'first'} id={anchor} />
      {cursor && <Link href={href()}>First page</Link>}
      {nextCursor && <Link href={href(nextCursor)}>Next page</Link>}
    </nav>
  );
}
