import Link from 'next/link';
import type { ReactNode } from 'react';
import { Check, Clock, Eye, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { label } from './chrome';
import { KeepInView } from './keep-in-view';

const GOOD = new Set([
  'active',
  'succeeded',
  'done',
  'accepted',
  'approved',
  'verified',
  'healthy',
]);
const WAIT = new Set(['in_review', 'paused', 'pending', 'blocked', 'draft', 'proposed', 'running']);
const BAD = new Set(['failed', 'rejected', 'revoked', 'retired', 'cancelled', 'archived']);

/** A record status as a word plus an icon, so the state never rests on colour alone. */
export function StatusBadge({ status, text }: { status: string; text?: string }) {
  const words = text ?? label(status.replace(/_/g, ' '));
  if (GOOD.has(status))
    return (
      <Badge variant="outline" className="border-success/40 bg-success/10 text-success">
        <Check aria-hidden="true" />
        {words}
      </Badge>
    );
  if (WAIT.has(status))
    return (
      <Badge variant="outline" className="border-warning/40 bg-warning/10 text-warning">
        <Clock aria-hidden="true" />
        {words}
      </Badge>
    );
  if (BAD.has(status))
    return (
      <Badge variant="outline" className="border-destructive/40 bg-destructive/10 text-destructive">
        <X aria-hidden="true" />
        {words}
      </Badge>
    );
  return <Badge variant="outline">{words}</Badge>;
}

/** Page title row: h1, a line of facts under it, and the page's actions on the right. */
export function PageHead({
  title,
  meta,
  lede,
  actions,
  readOnly,
}: {
  title: string;
  meta?: ReactNode;
  lede?: ReactNode;
  actions?: ReactNode;
  /** Shown instead of actions to people who cannot change this record. */
  readOnly?: string | undefined;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-start gap-x-4 gap-y-3">
      <div className="min-w-60 flex-1">
        <h1 className="m-0 text-2xl leading-tight font-semibold tracking-tight">{title}</h1>
        {lede && <p className="mt-1.5 mb-0 max-w-[68ch] text-muted-foreground">{lede}</p>}
        {(meta || readOnly) && (
          <p className="mt-1.5 mb-0 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-muted-foreground">
            {meta}
            {readOnly && (
              <span className="inline-flex items-center gap-1.5">
                <Eye aria-hidden="true" className="size-4" />
                {readOnly}
              </span>
            )}
          </p>
        )}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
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
    <Card className={`gap-0 py-0 ${className ?? ''}`} role="region" aria-labelledby={id}>
      <CardHeader className="border-b py-3">
        <CardTitle>
          <h2 id={id} className="m-0 text-lg font-semibold">
            {title}
            {count !== undefined && (
              <span className="font-normal text-muted-foreground"> ({count})</span>
            )}
          </h2>
        </CardTitle>
        {action && <CardAction>{action}</CardAction>}
      </CardHeader>
      <CardContent className="px-0">{children}</CardContent>
    </Card>
  );
}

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
    <nav aria-label={name} className="mb-5 flex gap-1 overflow-x-auto border-b">
      {tabs.map((t) => (
        <Link
          key={t.key}
          href={href(t.key)}
          aria-current={t.key === current ? 'page' : undefined}
          className="-mb-px inline-flex h-9 items-center gap-1.5 border-b-2 border-transparent px-3 font-medium whitespace-nowrap text-muted-foreground no-underline hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:text-foreground max-lg:min-h-11"
        >
          {t.key === current && <KeepInView />}
          {t.text}
          {t.count !== undefined && (
            <span className="rounded-full bg-muted px-1.5 text-xs">{t.count}</span>
          )}
        </Link>
      ))}
    </nav>
  );
}
