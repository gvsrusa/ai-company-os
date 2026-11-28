import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Company, DesignSystemDetail, flattenDesignTokens } from '@aicos/contracts';
import { Upload } from 'lucide-react';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { RailPlace } from '@/components/rail';
import { publishDesignSystemVersionAction } from '@/app/design-actions';
import { personLabel } from '@/components/person';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the design system's name; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; designSystemId: string }>;
}): Promise<Metadata> {
  const { tenantId, designSystemId } = await params;
  // ponytail: a second read of the design system per request; share it with the page if it
  // shows up in timings.
  const r = await api(
    DesignSystemDetail,
    `/v1/design-systems/${encodeURIComponent(designSystemId)}`,
    { tenantId },
  );
  return { title: r.ok ? r.data.designSystem.name : 'Design system' };
}

export const dynamic = 'force-dynamic';

const TYPE: Record<string, string> = {
  color: 'Colour',
  dimension: 'Dimension',
  fontFamily: 'Font family',
  fontWeight: 'Font weight',
  duration: 'Duration',
};
const H3 = 'm-0 px-4 pt-3 text-sm font-semibold';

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
  const companyHref = `/t/${tenantId}/c/${company.id}`;
  return (
    <>
      <RailPlace companyId={company.id} label="Design systems" section="design-systems" />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={companyHref}>{company.name}</Link> ›{' '}
        <Link href={`${companyHref}/design-systems`}>Design systems</Link> ›{' '}
        <span>{d.designSystem.name}</span>
      </nav>
      <PageHead
        title={d.designSystem.name}
        meta={
          <>
            <span className="text-foreground">
              <span className="text-muted-foreground">Versions</span>{' '}
              <span className="tabular-nums">{d.versions.length}</span>
            </span>
            <span className="text-foreground">
              <span className="text-muted-foreground">Used by</span> {projects.size} project
              {projects.size === 1 ? '' : 's'}
            </span>
          </>
        }
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write && (
            <FormOverlay
              kind="sheet"
              trigger={
                <>
                  <Upload aria-hidden="true" />
                  Publish a version
                </>
              }
              variant="default"
              title="Publish a version"
              description="A published version cannot be changed. Tokens use the W3C design tokens format (colour, dimension, font family, font weight and duration); invalid values are refused."
            >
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
                    help: 'For example {"color": {"brand": {"$type": "color", "$value": "#0b5f5a"}}}',
                    ...(latest ? { defaultValue: JSON.stringify(latest.tokens, null, 2) } : {}),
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
            </FormOverlay>
          )
        }
      />
      {d.versions.length === 0 && (
        <p className="m-0 text-muted-foreground">No version published yet.</p>
      )}
      <div className="grid gap-5">
        {d.versions.map((v) => {
          const tokens = flattenDesignTokens(v.tokens).tokens;
          return (
            <Section key={v.id} id={`v-${v.id}`} title={`Version ${v.version}`}>
              <p className="m-0 border-b px-4 py-3 text-muted-foreground">
                Published by {personLabel(v.publishedBy, people)},{' '}
                <span className="tabular-nums">{when(v.createdAt)}</span>. Digest{' '}
                <Mono>{v.digest.slice(0, 19)}…</Mono>
              </p>
              <h3 className={H3}>Used by</h3>
              {v.adoptedBy.length === 0 ? (
                <p className="m-0 px-4 py-3 text-muted-foreground">No project uses this version.</p>
              ) : (
                <ul className="m-0 list-disc px-4 py-3 pl-9">
                  {v.adoptedBy.map((a) => (
                    <li key={a.projectId}>
                      <Link href={`/t/${tenantId}/p/${a.projectId}`}>{a.projectName}</Link>
                    </li>
                  ))}
                </ul>
              )}
              <h3 className={`${H3} border-t pb-2`}>Tokens</h3>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">CSS property</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead className="pr-4">Value</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tokens.map((tk) => (
                    <TableRow key={tk.name}>
                      <TableCell className="pl-4 font-semibold">
                        <Mono>{tk.name}</Mono>
                      </TableCell>
                      <TableCell>{TYPE[tk.type]}</TableCell>
                      <TableCell className="pr-4">
                        {tk.type === 'color' && (
                          // The colour is data, so it is drawn as an SVG fill rather than styled.
                          <svg
                            aria-hidden="true"
                            viewBox="0 0 16 16"
                            className="mr-1.5 inline-block size-4 rounded-sm border align-text-bottom"
                          >
                            <rect width="16" height="16" fill={tk.css} />
                          </svg>
                        )}
                        <Mono>{tk.css}</Mono>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <h3 className={`${H3} border-t`}>Components</h3>
              {v.components.length === 0 ? (
                <p className="m-0 px-4 py-3 text-muted-foreground">
                  No components in this version.
                </p>
              ) : (
                <div className="grid gap-2 px-4 py-3">
                  {v.components.map((c) => (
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
                  ))}
                </div>
              )}
            </Section>
          );
        })}
      </div>
    </>
  );
}
