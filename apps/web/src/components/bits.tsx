import Link from 'next/link';
import { FocusOnHash } from '@/components/keep-in-view';
import type { ReactNode } from 'react';
import { Check, CircleSlash, Clock, Eye, LoaderCircle, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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

/** A record status as a word plus an icon, so the state never rests on colour alone. */
export function StatusBadge({ status, text }: { status: string; text?: string }) {
  const words = text ?? label(status.replace(/_/g, ' '));
  // One shape for every state (Console, ADR-0212): a square-cornered chip with a soft tint; the word
  // (and, for states that ask for attention, an icon) carries the meaning, never colour alone.
  // Waiting is amber because a person is what it waits on.
  const base = 'rounded-[4px] border-transparent px-1.5';
  if (GOOD.has(status))
    return (
      <Badge variant="outline" className={`${base} bg-success-soft text-success`}>
        <Check aria-hidden="true" />
        {words}
      </Badge>
    );
  if (RUN.has(status))
    return (
      <Badge variant="outline" className={`${base} bg-info-soft text-info`}>
        <LoaderCircle aria-hidden="true" />
        {words}
      </Badge>
    );
  if (WAIT.has(status))
    return (
      <Badge variant="outline" className={`${base} bg-person-soft text-person`}>
        <Clock aria-hidden="true" />
        {words}
      </Badge>
    );
  if (BAD.has(status))
    return (
      <Badge variant="outline" className={`${base} bg-destructive-soft text-destructive`}>
        <X aria-hidden="true" />
        {words}
      </Badge>
    );
  return (
    <Badge variant="outline" className={`${base} bg-muted text-muted-foreground`}>
      {OFF.has(status) && <CircleSlash aria-hidden="true" />}
      {words}
    </Badge>
  );
}

/** Page title row: h1, a line of facts under it, and the page's actions on the right. */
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
  /** A value the system wrote that names the record (a revision), set large under the title. */
  reading?: string | undefined;
  icon?: ReactNode;
  meta?: ReactNode;
  lede?: ReactNode;
  actions?: ReactNode;
  /** Shown instead of actions to people who cannot change this record. */
  readOnly?: string | undefined;
}) {
  return (
    <header className="mb-6 flex flex-wrap items-start gap-x-4 gap-y-3">
      <div className="min-w-[min(100%,15rem)] flex-1">
        {/* ponytail: `icon` is accepted and ignored; the title carries the page. */}
        <h1 className="m-0 min-w-0 text-[1.75rem] leading-8 font-medium tracking-[-0.03em] [overflow-wrap:anywhere]">
          {title}
        </h1>
        {reading && (
          <p className="m-0 mt-1 font-mono text-[clamp(2rem,5vw,3.5rem)] leading-none tracking-[-0.04em] [overflow-wrap:anywhere]">
            {reading}
          </p>
        )}
        {(meta || readOnly) && (
          <p className="mt-1.5 mb-0 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] leading-5 text-muted-foreground">
            {meta}
            {readOnly && (
              <span className="inline-flex items-center gap-1.5">
                <Eye aria-hidden="true" className="size-4" />
                {readOnly}
              </span>
            )}
          </p>
        )}
        {lede && (
          <p className="mt-1 mb-0 max-w-[68ch] text-sm leading-5 text-muted-foreground">{lede}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </header>
  );
}

/** A titled, bordered region; `flush` content (tables, row lists) runs edge to edge. */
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
    <Card
      className={`gap-0 rounded-lg py-0 shadow-none ring-0 ring-transparent border ${className ?? ''}`}
      role="region"
      aria-labelledby={id}
    >
      <CardHeader className="flex min-h-11 flex-nowrap items-center justify-between gap-x-3 gap-y-2 border-b px-4 py-2 max-[480px]:flex-wrap [.border-b]:pb-2">
        <CardTitle>
          <h2 id={id} className="m-0 text-sm leading-5 font-medium">
            {title}
            {count !== undefined && (
              <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">
                <span className="sr-only">(</span>
                {count}
                <span className="sr-only">)</span>
              </span>
            )}
          </h2>
        </CardTitle>
        {action && <CardAction className="max-w-full shrink-0 self-center">{action}</CardAction>}
      </CardHeader>
      <CardContent className="px-0">{children}</CardContent>
    </Card>
  );
}

/**
 * Flight strip (ADR-0211): a record's key facts as fixed bays of label + value under its title.
 */
export function Strip({
  label: name,
  bays,
}: {
  label: string;
  bays: { label: string; value: ReactNode; mono?: boolean }[];
}) {
  // ponytail: 1 px right/bottom shadows draw the rules between bays; the container clips the
  // outer ones, and an unfilled last row stays the surface colour.
  return (
    <div role="group" aria-label={name} className="mb-6">
      <dl className="m-0 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-card sm:grid-cols-3">
        {bays.map((b) => (
          <div key={b.label} className="min-w-0 px-3 py-2 shadow-[1px_1px_0_0_var(--border)]">
            <dt className="text-xs leading-4 text-muted-foreground">{b.label}</dt>
            <dd
              className={`m-0 mt-1 leading-5 [overflow-wrap:anywhere] ${b.mono ? 'font-mono text-[13px]' : 'text-sm font-medium'}`}
            >
              {b.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** A value the system wrote (id, revision, digest): blue mono, ADR-0212. */
export const Mono = ({ children }: { children: ReactNode }) => (
  <span className="font-mono text-[0.92em] text-info">{children}</span>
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
          className="-mb-px inline-flex h-10 items-center gap-1.5 border-b-2 border-transparent text-sm font-medium whitespace-nowrap text-muted-foreground no-underline hover:text-foreground focus-visible:-outline-offset-2 aria-[current=page]:border-primary aria-[current=page]:text-foreground max-lg:min-h-11"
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
