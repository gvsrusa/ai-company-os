'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { FileQuestion } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';

/** A missing record inside an organization: the sidebar stays, with a way back. */
export default function TenantNotFound() {
  const { tenantId } = useParams<{ tenantId: string }>();
  return (
    <Empty className="py-16">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FileQuestion aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>
          <h1 className="m-0 text-base font-semibold">Not found</h1>
        </EmptyTitle>
        <EmptyDescription>
          This record does not exist, was removed, or belongs to another organization.
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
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
