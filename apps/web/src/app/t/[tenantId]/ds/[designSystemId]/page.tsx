import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Company, DesignSystemDetail, flattenDesignTokens } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { publishDesignSystemVersionAction } from '@/app/design-actions';
import { personLabel } from '@/components/person';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Design system' };

export const dynamic = 'force-dynamic';

const TYPE: Record<string, string> = {
  color: 'Colour',
  dimension: 'Dimension',
  fontFamily: 'Font family',
  fontWeight: 'Font weight',
  duration: 'Duration',
};

/** DES-005: a design system's immutable versions, their tokens and components, and reuse. */
export default async function DesignSystemPage({
  params,
}: {
  params: Promise<{ tenantId: string; designSystemId: string }>;
}) {
  const { tenantId, designSystemId } = await params;
  const t = { tenantId };
  const [tenant, d, people] = await Promise.all([
    loadTenant(tenantId),
    api(DesignSystemDetail, `/v1/design-systems/${encodeURIComponent(designSystemId)}`, t).then(
      must,
    ),
    loadPeople(tenantId),
  ]);
  const company = must(
    await api(Company, `/v1/companies/${encodeURIComponent(d.designSystem.companyId)}`, t),
  );
  const write = canCreateProjects(tenant.role);
  const latest = d.versions[0];
  const projects = new Set(d.versions.flatMap((v) => v.adoptedBy.map((a) => a.projectId)));
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/c/${company.id}/design-systems`}>
          {company.name}: design systems
        </Link>
      </p>
      <h1>{d.designSystem.name}</h1>
      <p className="record-meta">
        {d.versions.length} version{d.versions.length === 1 ? '' : 's'}, used by {projects.size}{' '}
        project{projects.size === 1 ? '' : 's'}.
      </p>
      {d.versions.length === 0 && <p className="empty">No version published yet.</p>}
      {d.versions.map((v) => {
        const tokens = flattenDesignTokens(v.tokens).tokens;
        return (
          <section key={v.id} className="section" aria-labelledby={`v-${v.id}`}>
            <h2 id={`v-${v.id}`}>Version {v.version}</h2>
            <p className="coverage">
              Published by {personLabel(v.publishedBy, people)}, {when(v.createdAt)}. Digest{' '}
              <code>{v.digest.slice(0, 19)}…</code>
            </p>
            <h3>Used by</h3>
            {v.adoptedBy.length === 0 ? (
              <p className="empty">No project uses this version.</p>
            ) : (
              <ul>
                {v.adoptedBy.map((a) => (
                  <li key={a.projectId}>
                    <Link href={`/t/${tenantId}/p/${a.projectId}`}>{a.projectName}</Link>
                  </li>
                ))}
              </ul>
            )}
            <h3>Tokens</h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">CSS property</th>
                    <th scope="col">Type</th>
                    <th scope="col">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((tk) => (
                    <tr key={tk.name}>
                      <td>
                        <code>{tk.name}</code>
                      </td>
                      <td>{TYPE[tk.type]}</td>
                      <td>
                        {tk.type === 'color' && (
                          <span className="swatch" aria-hidden style={{ background: tk.css }} />
                        )}
                        <code>{tk.css}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <h3>Components</h3>
            {v.components.length === 0 ? (
              <p className="empty">No components in this version.</p>
            ) : (
              v.components.map((c) => (
                <details key={c.name}>
                  <summary>{c.name}</summary>
                  <pre className="code">
                    <code>{c.html}</code>
                  </pre>
                  {c.css && (
                    <pre className="code">
                      <code>{c.css}</code>
                    </pre>
                  )}
                </details>
              ))
            )}
          </section>
        );
      })}
      {write && (
        <section className="section" aria-labelledby="publish-h">
          <h2 id="publish-h">Publish a version</h2>
          <p className="hint">
            Versions are immutable. Tokens use the W3C design tokens format with types colour,
            dimension, fontFamily, fontWeight and duration; values are checked against strict
            grammars before they can reach a render.
          </p>
          <ActionForm
            id="publish"
            action={publishDesignSystemVersionAction.bind(null, tenantId, designSystemId)}
            idempotencyKey={randomUUID()}
            submit="Publish version"
            pending="Publishing…"
            fields={[
              {
                kind: 'text',
                name: 'version',
                label: 'Version',
                help: 'MAJOR.MINOR.PATCH, e.g. 1.2.0',
                required: true,
                pattern: '[0-9]+\\.[0-9]+\\.[0-9]+',
                maxLength: 20,
              },
              {
                kind: 'textarea',
                name: 'tokens',
                label: 'Tokens (JSON)',
                code: true,
                maxLength: 200000,
                defaultValue: latest
                  ? JSON.stringify(latest.tokens, null, 2)
                  : JSON.stringify(
                      { color: { brand: { $type: 'color', $value: '#0b5f5a' } } },
                      null,
                      2,
                    ),
              },
              {
                kind: 'textarea',
                name: 'components',
                label: 'Components (JSON, optional)',
                help: 'A list of {"name", "html", "css"}.',
                code: true,
                maxLength: 2000000,
                defaultValue: latest ? JSON.stringify(latest.components, null, 2) : '',
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
