import Link from 'next/link';
import { CatalogSearchResult, Company } from '@aicos/contracts';
import { label } from '@/components/chrome';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Catalog' };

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
      <form role="search" method="get" className="stack" aria-label="Find an API">
        <div className="field">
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
        <button type="submit">Search</button>
      </form>
      {q.length === 1 && <p className="notice error">Enter at least 2 characters.</p>}
      {result && (
        <section className="section" aria-labelledby="results-h" style={{ marginTop: '1.25rem' }}>
          <h2 id="results-h">
            {result.items.length} result{result.items.length === 1 ? '' : 's'} for “{q}”
          </h2>
          <p className="coverage">
            Results cover registered applications and published contracts only. No match does not
            prove the capability does not exist elsewhere.
          </p>
          {result.items.length === 0 ? (
            <p className="empty">
              Nothing registered matches. If you need this capability, ask the team that owns the
              closest application.
            </p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Match</th>
                    <th scope="col">Type</th>
                    <th scope="col">Application</th>
                    <th scope="col">Owner</th>
                    <th scope="col">Version</th>
                  </tr>
                </thead>
                <tbody>
                  {result.items.map((h, n) => (
                    <tr
                      key={`${h.kind}-${h.applicationId}-${h.interfaceId ?? ''}-${h.method ?? ''}-${h.path ?? ''}-${n}`}
                    >
                      <td>
                        {h.interfaceId ? (
                          <Link href={`/t/${tenantId}/i/${h.interfaceId}`}>{h.title}</Link>
                        ) : (
                          <Link href={`/t/${tenantId}/a/${h.applicationId}`}>{h.title}</Link>
                        )}
                        {h.path && (
                          <>
                            {' '}
                            <code>
                              {h.method} {h.path}
                            </code>
                          </>
                        )}
                      </td>
                      <td>{KIND[h.kind]}</td>
                      <td>{h.applicationName}</td>
                      <td>{h.owningProjectName}</td>
                      <td>
                        {h.semanticVersion ?? (h.classification ? label(h.classification) : '')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {result.truncated && (
            <p className="coverage">Showing the first 50 matches. Refine the search to see more.</p>
          )}
        </section>
      )}
    </>
  );
}
