'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ShieldAlert, TriangleAlert } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';

/**
 * Errors inside an organization keep the sidebar. A read the API refused (403) is explained as a
 * permission problem instead of a crash; the server marks it in the digest (server/data.ts).
 */
export default function TenantError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { tenantId } = useParams<{ tenantId: string }>();
  const denied = error.digest === 'problem:forbidden';
  return (
    <Empty className="py-16">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          {denied ? <ShieldAlert aria-hidden="true" /> : <TriangleAlert aria-hidden="true" />}
        </EmptyMedia>
        <EmptyTitle>
          <h1 className="m-0 text-base font-semibold">
            {denied ? 'You do not have access to this page' : 'This page could not be loaded'}
          </h1>
        </EmptyTitle>
        <EmptyDescription>
          {denied
            ? 'Your role in this organization does not include it. An owner or admin can change your role.'
            : `Nothing was changed. Try again; if it keeps failing, share this reference with support: ${error.digest ?? 'none'}.`}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        {!denied && (
          <Button size="lg" onClick={reset}>
            Try again
          </Button>
        )}
        <Link
          data-slot="button"
          className={buttonVariants({ variant: 'outline', size: 'lg' })}
          href={`/t/${tenantId}`}
        >
          Go to Home
        </Link>
      </EmptyContent>
    </Empty>
  );
}
