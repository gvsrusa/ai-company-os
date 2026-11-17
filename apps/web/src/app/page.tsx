import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { TopBar, label } from '@/components/chrome';
import { CreateTenantForm } from '@/components/forms';
import { loadMe } from '@/server/data';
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
      <main id="main" className="page">
        {active.length === 0 ? (
          <>
            <h1>Create your organization</h1>
            <p className="hint">
              An organization holds your companies and their projects. You will be its owner. Nobody
              outside it can see anything inside it.
            </p>
          </>
        ) : (
          <>
            <h1>Your organizations</h1>
            <ul className="tenant-list">
              {active.map((m) => (
                <li key={m.tenantId}>
                  <Link href={`/t/${m.tenantId}`}>
                    <strong>{m.tenantName}</strong>
                    <span className="role">{label(m.role)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
        {other.length > 0 && (
          <section className="section" aria-labelledby="inactive-h">
            <h2 id="inactive-h">Memberships without access</h2>
            <ul>
              {other.map((m) => (
                <li key={m.tenantId}>
                  {m.tenantName}:{' '}
                  {m.state === 'invited'
                    ? 'invitation not yet accepted'
                    : 'suspended by an administrator'}
                </li>
              ))}
            </ul>
          </section>
        )}
        {active.length === 0 ? (
          <CreateTenantForm idempotencyKey={randomUUID()} />
        ) : (
          <details className="section">
            <summary>Create another organization</summary>
            <div style={{ marginTop: '1rem' }}>
              <CreateTenantForm idempotencyKey={randomUUID()} />
            </div>
          </details>
        )}
      </main>
    </>
  );
}
