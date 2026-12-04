import Link from 'next/link';
import { Search } from 'lucide-react';
import { CatalogSearchResult, Company } from '@aicos/contracts';
import { label } from '@/components/chrome';
import { Mono, Section } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { must } from '@/server/data';
import type { Metadata } from 'next';
import { Paged } from '@/components/paged';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Find an API' };

export const dynamic = 'force-dynamic';

const KIND: Record<string, string> = {
  application: 'Application',
  interface: 'Interface',
  operation: 'Operation',
  data_asset: 'Data asset',
};

export default async function CatalogSearch({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ q?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const q = ((await searchParams).q ?? '').trim();
  const company = must(
    await api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, { tenantId }),
  );
  const result =
    q.length >= 2
      ? must(
          await api(
            CatalogSearchResult,
            `/v1/companies/${encodeURIComponent(companyId)}/catalog/search?q=${encodeURIComponent(q)}`,
            { tenantId },
          ),
        )
      : null;
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Find an API"
      />
      {/* The search is this page's primary tool, so it stays inline (Pattern rules). */}
      <form
        role="search"
        method="get"
        className="mb-5 flex max-w-2xl flex-wrap items-end gap-3"
        aria-label="Find an API"
      >
        <div className="field min-w-60 flex-1">
          <label htmlFor="q">Find an application, API operation or data asset</label>
          <input
            id="q"
            name="q"
            type="search"
            defaultValue={q}
            minLength={2}
            maxLength={100}
            placeholder="for example orders or getCustomer"
          />
        </div>
        <Button type="submit" size="lg">
          <Search aria-hidden="true" />
          Search
        </Button>
      </form>
      {q.length === 1 && <p className="notice error">Enter at least 2 characters.</p>}
      {result && (
        <Section
          id="results-h"
          title={`${result.items.length} result${result.items.length === 1 ? '' : 's'} for “${q}”`}
        >
          <p className="m-0 max-w-[80ch] border-b px-4 py-3 text-muted-foreground">
            Results cover registered applications and published contracts only. No match does not
            prove the capability does not exist elsewhere.
          </p>
          {result.items.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">
              Nothing registered matches. If you need this capability, ask the team that owns the
              closest application.{' '}
              <Link href={`/t/${tenantId}/c/${companyId}/requests`}>Ask another team</Link>
            </p>
          ) : (
            <Paged
              label="catalog matches"
              head={
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Match</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Application</TableHead>
                    <TableHead>Owner</TableHead>
                    <TableHead className="pr-4">Version</TableHead>
                  </TableRow>
                </TableHeader>
              }
              rows={result.items.map((h, n) => ({
                key: `${h.kind}-${h.applicationId}-${h.interfaceId ?? ''}-${h.method ?? ''}-${h.path ?? ''}-${n}`,
                text: `${h.title} ${h.path ?? ''} ${h.applicationName} ${h.owningProjectName}`,
                node: (
                  <TableRow
                    key={`${h.kind}-${h.applicationId}-${h.interfaceId ?? ''}-${h.method ?? ''}-${h.path ?? ''}-${n}`}
                  >
                    <TableCell className="max-w-96 pl-4 font-semibold whitespace-normal">
                      {h.interfaceId ? (
                        <Link href={`/t/${tenantId}/i/${h.interfaceId}`}>{h.title}</Link>
                      ) : (
                        <Link href={`/t/${tenantId}/a/${h.applicationId}`}>{h.title}</Link>
                      )}
                      {h.path && (
                        <>
                          {' '}
                          <span className="font-normal break-all">
                            <Mono>
                              {h.method} {h.path}
                            </Mono>
                          </span>
                        </>
                      )}
                    </TableCell>
                    <TableCell>{KIND[h.kind]}</TableCell>
                    <TableCell>{h.applicationName}</TableCell>
                    <TableCell>{h.owningProjectName}</TableCell>
                    <TableCell className="pr-4">
                      {h.semanticVersion ? (
                        <Mono>{h.semanticVersion}</Mono>
                      ) : h.classification ? (
                        label(h.classification)
                      ) : (
                        ''
                      )}
                    </TableCell>
                  </TableRow>
                ),
              }))}
            />
          )}
          {result.truncated && (
            <p className="m-0 border-t px-4 py-3 text-muted-foreground">
              Showing the first 50 matches. Refine the search to see more.
            </p>
          )}
        </Section>
      )}
    </>
  );
}
