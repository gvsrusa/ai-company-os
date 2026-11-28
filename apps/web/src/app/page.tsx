import Link from 'next/link';
import { Building2, ChevronRight, Plus } from 'lucide-react';
import { FormOverlay } from '@/components/overlay';
import { Section } from '@/components/bits';
import { randomUUID } from 'node:crypto';
import { TopBar, label } from '@/components/chrome';
import { CreateTenantForm } from '@/components/forms';
import { loadMe } from '@/server/data';
import { ListFilter } from '@/components/list-filter';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Organizations' };

export const dynamic = 'force-dynamic';

export default async function Home() {
  const me = await loadMe();
  const active = me.memberships.filter((m) => m.state === 'active');
  const other = me.memberships.filter((m) => m.state !== 'active');
  return (
    <>
      <TopBar userName={me.displayName} />
      <main id="main" tabIndex={-1} className="directory">
        <header className="directory-head">
          <h1>{active.length ? 'Your organizations' : 'Create your organization'}</h1>
          {active.length > 0 && (
            <FormOverlay
              title="Create another organization"
              variant="default"
              trigger={
                <>
                  <Plus aria-hidden="true" />
                  Create another organization
                </>
              }
            >
              <CreateTenantForm idempotencyKey={randomUUID()} />
            </FormOverlay>
          )}
        </header>
        {active.length > 0 ? (
          <Section id="active-orgs" title="Active memberships" count={active.length}>
            {active.length > 8 && (
              <ListFilter listId="org-list" label="Filter by name or URL name" />
            )}
            <ul className="tenant-list" id="org-list">
              {active.map((m) => (
                <li key={m.tenantId}>
                  <Link href={`/t/${m.tenantId}`}>
                    <span className="directory-icon">
                      <Building2 aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <strong className="block font-semibold">{m.tenantName}</strong>
                      <span className="text-xs text-muted-foreground">
                        {label(m.role)} · {m.tenantSlug}
                      </span>
                    </span>
                    <ChevronRight
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  </Link>
                </li>
              ))}
            </ul>
          </Section>
        ) : (
          <section className="entry-panel">
            <p className="mt-0 mb-5 text-muted-foreground">
              An organization holds your companies and projects. You’ll be its owner.
            </p>
            <CreateTenantForm idempotencyKey={randomUUID()} />
          </section>
        )}
        {other.length > 0 && (
          <Section id="inactive-h" title="Memberships without access" count={other.length}>
            <ul className="m-0 list-none divide-y p-0">
              {other.map((m) => (
                <li
                  key={m.tenantId}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                >
                  <strong>{m.tenantName}</strong>
                  <span className="text-muted-foreground">
                    {m.state === 'invited' ? 'Invitation pending' : 'Suspended by an administrator'}
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </main>
    </>
  );
}
