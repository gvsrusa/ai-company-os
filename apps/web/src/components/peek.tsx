'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { PanelRight } from 'lucide-react';
import { peek, type PeekData, type PeekKind } from '@/app/peek-actions';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { StatusBadge } from './bits';

/**
 * Row preview: opens a right-hand drawer with
 * the record's summary while the list stays in view. The summary is read when the drawer opens.
 */
export function Peek({
  tenantId,
  kind,
  id,
  name,
}: {
  tenantId: string;
  kind: PeekKind;
  id: string;
  /** The row's name, for the button's accessible name. */
  name: string;
}) {
  const [data, setData] = useState<PeekData | null | undefined>(undefined);
  const [, start] = useTransition();
  return (
    <Sheet
      onOpenChange={(open) => {
        if (open) start(async () => setData(await peek(tenantId, kind, id)));
      }}
    >
      <SheetTrigger
        render={<Button variant="ghost" size="sm" />}
        aria-label={`Preview ${name}`}
        title="Preview"
      >
        <PanelRight aria-hidden="true" />
      </SheetTrigger>
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[480px]">
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="[overflow-wrap:anywhere]">{data ? data.title : name}</SheetTitle>
          <SheetDescription>
            {/* Mounted with the sheet, so the change from Loading to its outcome is announced. */}
            <span role="status">
              {data === undefined
                ? 'Loading…'
                : data === null
                  ? 'This record could not be read.'
                  : 'Preview'}
            </span>
          </SheetDescription>
        </SheetHeader>
        {data && (
          <div className="flex-1 overflow-y-auto p-4">
            <StatusBadge status={data.status} />
            <dl className="kv mt-3">
              {data.facts.map((f) => (
                <div key={f.label} className="contents">
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
            {data.body && (
              <>
                <h3 className="mt-4 mb-1 text-sm font-medium">{data.body.label}</h3>
                <pre className="code">{data.body.text}</pre>
              </>
            )}
            {data.list && (
              <>
                <h3 className="mt-4 mb-1 text-sm font-medium">{data.list.label}</h3>
                <ol className="m-0 list-decimal pl-5">
                  {data.list.items.map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ol>
              </>
            )}
          </div>
        )}
        {data && (
          <div className="flex justify-end border-t p-4">
            <Link data-slot="button" className={buttonVariants({ size: 'lg' })} href={data.href}>
              Open full page
            </Link>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
