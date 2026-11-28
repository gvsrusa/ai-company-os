import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  ApplicationPage,
  Company,
  KnowledgeIngestFailureList,
  KnowledgeItem,
  KnowledgeSearchResult,
  ProjectPage,
  type KnowledgeHit,
} from '@aicos/contracts';
import type { z } from 'zod';
import { Plus } from 'lucide-react';
import { label, when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { createKnowledgeAction } from '@/app/knowledge-actions';
import { editKnowledgeAction, invalidateKnowledgeAction } from '@/app/admin-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Knowledge' };

export const dynamic = 'force-dynamic';

type Hit = z.infer<typeof KnowledgeHit>;

/** KNW-008: each kind says what it is, not only how it looks. */
const KIND: Record<Hit['kind'], { name: string; meaning: string }> = {
  fact: { name: 'Fact', meaning: 'Authoritative, from a cited source' },
  decision: { name: 'Decision', meaning: 'Made and recorded by a person' },
  summary: { name: 'Summary', meaning: 'Derived from other records' },
  inference: { name: 'Inference', meaning: 'A conclusion, not verified' },
};
const SOURCE: Record<string, string> = {
  human: 'A person',
  document: 'Document',
  repository: 'Repository',
  api_spec: 'API specification',
  run_output: 'Agent run output',
  task_completion: 'Accepted task',
};
const STATUS: Record<string, string> = {
  current: 'Current',
  stale: 'Stale: needs re-checking against its source',
  invalidated: 'Invalidated',
  superseded: 'Superseded by a newer version',
};
const AUTHOR: Record<string, string> = {
  human: 'Recorded by a person',
  agent: 'Written by an AI employee',
  service: 'Written by a service',
};

/** Border style tells the kinds apart alongside the word: solid, strong, dashed, dotted. */
const KIND_BORDER: Record<Hit['kind'], string> = {
  fact: 'border-border',
  decision: 'border-foreground',
  summary: 'border-dashed border-muted-foreground',
  inference: 'border-dotted border-muted-foreground italic',
};

function KindBadge({ kind }: { kind: Hit['kind'] }) {
  return (
    <Badge
      variant="outline"
      data-kind={kind}
      className={`rounded-md px-1.5 ${KIND_BORDER[kind]}`}
      title={KIND[kind].meaning}
    >
      {KIND[kind].name}
    </Badge>
  );
}

function Freshness({ f }: { f: Hit['freshness'] }) {
  const age =
    f.ageDays === 0
      ? 'captured today'
      : `captured ${f.ageDays} day${f.ageDays === 1 ? '' : 's'} ago`;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <StatusBadge status={f.status} text={STATUS[f.status] ?? f.status} />
      {f.isExpired && f.validUntil && (
        <Badge variant="outline">
          Expired <span className="tabular-nums">{when(f.validUntil)}</span>
        </Badge>
      )}
      {!f.isExpired && f.validUntil && (
        <Badge variant="outline">
          Valid until <span className="tabular-nums">{when(f.validUntil)}</span>
        </Badge>
      )}
      <span className="text-muted-foreground">{age}</span>
    </span>
  );
}

export default async function Knowledge({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ q?: string; kind?: string; status?: string; edit?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const q = (sp.q ?? '').trim();
  const kind = sp.kind && sp.kind in KIND ? sp.kind : '';
  const status = sp.status && sp.status in STATUS ? sp.status : '';
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const query = new URLSearchParams({ limit: '50' });
  if (q.length >= 2) query.set('q', q);
  if (kind) query.set('kind', kind);
  if (status) query.set('status', status);
  const editId =
    sp.edit && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sp.edit)
      ? sp.edit
      : null;
  const [tenant, company, result, projects, apps, failures, editing] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(KnowledgeSearchResult, `/v1/companies/${c}/knowledge/search?${query}`, t).then(must),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t).then(must),
    api(ApplicationPage, `/v1/companies/${c}/applications?limit=100`, t).then(must),
    api(KnowledgeIngestFailureList, `/v1/companies/${c}/knowledge/ingest-failures?limit=20`, t),
    editId ? api(KnowledgeItem, `/v1/knowledge/${encodeURIComponent(editId)}`, t) : null,
  ]);
  const write = canCreateProjects(tenant.role);
  const item = editing?.ok && editing.data.companyId === companyId ? editing.data : null;
  const scopeName = new Map<string, string>([
    [companyId, 'Whole company'],
    ...projects.items.map((p) => [p.id, `Project ${p.name}`] as const),
    ...apps.items.map((a) => [a.id, `Application ${a.name}`] as const),
  ]);
  const searching = q.length >= 2 || kind !== '' || status !== '';
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Knowledge"
        lede={
          <>
            Knowledge helps people and AI employees find things; it does not grant access to them.
            Every entry shows where it came from and how fresh it is.
            {canManageCompanies(tenant.role)
              ? ' Restricted entries are included because you are an owner or admin.'
              : ' Restricted entries are visible to owners and admins only.'}
          </>
        }
        readOnly={write ? undefined : 'Auditors can read knowledge but not change it.'}
        actions={
          write && (
            <FormOverlay
              kind="sheet"
              trigger={
                <>
                  <Plus aria-hidden="true" />
                  Record knowledge
                </>
              }
              variant="default"
              title="Record knowledge"
              description="A fact needs a source link, or a document, repository or API specification as its source. A decision is always recorded by a person. Summaries and inferences are derived and say so."
            >
              <ActionForm
                id="knowledge"
                action={createKnowledgeAction.bind(null, tenantId, companyId)}
                idempotencyKey={randomUUID()}
                submit="Record"
                pending="Recording…"
                fields={[
                  {
                    kind: 'select',
                    name: 'kind',
                    label: 'Kind',
                    defaultValue: 'summary',
                    options: Object.entries(KIND).map(([k, v]) => ({
                      value: k,
                      label: `${v.name}: ${v.meaning}`,
                    })),
                  },
                  { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 300 },
                  { kind: 'textarea', name: 'body', label: 'Content', help: 'Up to 50 KB.' },
                  {
                    kind: 'select',
                    name: 'scopeId',
                    label: 'About',
                    defaultValue: 'company',
                    options: [
                      { value: 'company', label: 'Whole company' },
                      ...projects.items.map((p) => ({
                        value: `project:${p.id}`,
                        label: `Project ${p.name}`,
                      })),
                      ...apps.items.map((a) => ({
                        value: `application:${a.id}`,
                        label: `Application ${a.name}`,
                      })),
                    ],
                  },
                  {
                    kind: 'select',
                    name: 'sourceType',
                    label: 'Source',
                    defaultValue: 'human',
                    options: Object.entries(SOURCE).map(([value, l]) => ({ value, label: l })),
                  },
                  {
                    kind: 'text',
                    name: 'sourceUri',
                    label: 'Source link',
                    help: 'https:// address of the document, file or specification.',
                    maxLength: 2000,
                  },
                  {
                    kind: 'text',
                    name: 'sourceRevision',
                    label: 'Source revision',
                    help: 'Commit, version or edition the content was taken from.',
                    maxLength: 200,
                  },
                  {
                    kind: 'text',
                    name: 'validUntil',
                    label: 'Valid until',
                    help: 'Optional date (YYYY-MM-DD) after which this is shown as expired.',
                    pattern: '\\d{4}-\\d{2}-\\d{2}',
                    maxLength: 10,
                  },
                  {
                    kind: 'select',
                    name: 'classification',
                    label: 'Classification',
                    defaultValue: 'internal',
                    options: ['public', 'internal', 'confidential']
                      .concat(canManageCompanies(tenant.role) ? ['restricted'] : [])
                      .map((c) => ({ value: c, label: label(c) })),
                  },
                ]}
              />
            </FormOverlay>
          )
        }
      />
      <form
        role="search"
        method="get"
        aria-label="Search knowledge"
        className="mb-5 grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
      >
        <div className="field">
          <label htmlFor="q">Search company knowledge</label>
          <input
            id="q"
            name="q"
            type="search"
            defaultValue={q}
            minLength={2}
            maxLength={200}
            placeholder="for example refund policy"
          />
        </div>
        <div className="field">
          <label htmlFor="kind">Kind</label>
          <select id="kind" name="kind" defaultValue={kind}>
            <option value="">All kinds</option>
            {Object.entries(KIND).map(([k, v]) => (
              <option key={k} value={k}>
                {v.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="status">Status</label>
          <select id="status" name="status" defaultValue={status}>
            <option value="">Current and stale</option>
            {Object.keys(STATUS).map((s) => (
              <option key={s} value={s}>
                {label(s)}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" size="lg">
          Search
        </Button>
      </form>
      {q.length === 1 && <p className="notice error">Enter at least 2 characters.</p>}

      {editId && !item && (
        <p className="notice error" role="alert">
          That knowledge entry was not found in this company.
        </p>
      )}
      <div className="grid gap-5">
        {item && (
          <Section
            id="edit-h"
            title={`Edit “${item.title}”`}
            action={<Link href={`/t/${tenantId}/c/${companyId}/knowledge`}>Close</Link>}
          >
            <div className="px-4 py-4">
              {item.freshness.status === 'superseded' || item.freshness.status === 'invalidated' ? (
                <p className="m-0 text-muted-foreground">
                  This entry is {STATUS[item.freshness.status]?.toLowerCase()} and can no longer be
                  changed.
                  {item.supersededBy && (
                    <>
                      {' '}
                      <Link href={`?edit=${item.supersededBy}#edit-h`}>Open the newer version</Link>
                      .
                    </>
                  )}
                  {item.invalidation && ` Reason: ${item.invalidation.reason}`}
                </p>
              ) : write ? (
                <>
                  <p className="mt-0 mb-4 max-w-[68ch] text-muted-foreground">
                    Saving records a new version that supersedes this one (version{' '}
                    <Mono>{item.version}</Mono>); the old text stays in the history. Invalidate an
                    entry that is wrong and should not be replaced.
                  </p>
                  <ActionForm
                    id="knowledge-edit"
                    action={editKnowledgeAction.bind(
                      null,
                      tenantId,
                      companyId,
                      item.id,
                      item.version,
                    )}
                    submit="Save new version"
                    pending="Saving…"
                    fields={[
                      {
                        kind: 'text',
                        name: 'title',
                        label: 'Title',
                        required: true,
                        maxLength: 300,
                        defaultValue: item.title,
                      },
                      {
                        kind: 'textarea',
                        name: 'body',
                        label: 'Content',
                        help: 'Up to 50 KB.',
                        defaultValue: item.body,
                      },
                      {
                        kind: 'text',
                        name: 'sourceUri',
                        label: 'Source link',
                        maxLength: 2000,
                        defaultValue: item.provenance.sourceUri ?? '',
                      },
                      {
                        kind: 'text',
                        name: 'sourceRevision',
                        label: 'Source revision',
                        maxLength: 200,
                        defaultValue: item.provenance.sourceRevision ?? '',
                      },
                      {
                        kind: 'text',
                        name: 'validUntil',
                        label: 'Valid until',
                        help: 'Optional date (YYYY-MM-DD); empty means no end date.',
                        pattern: '\\d{4}-\\d{2}-\\d{2}',
                        maxLength: 10,
                        defaultValue: item.freshness.validUntil?.slice(0, 10) ?? '',
                      },
                    ]}
                  />
                  <div className="mt-6 border-t pt-4">
                    <h3 className="mt-0 mb-3 text-base font-semibold">Invalidate</h3>
                    <ActionForm
                      id="knowledge-invalidate"
                      confirm={{
                        title: 'Invalidate this entry?',
                        description:
                          'It stops being offered as current knowledge. This cannot be undone.',
                        action: 'Invalidate entry',
                      }}
                      destructive
                      action={invalidateKnowledgeAction.bind(
                        null,
                        tenantId,
                        companyId,
                        item.id,
                        item.version,
                      )}
                      submit="Invalidate entry"
                      pending="Invalidating…"
                      fields={[
                        {
                          kind: 'textarea',
                          name: 'reason',
                          label: 'Why it is wrong',
                          help: 'Required. Shown to everyone who finds this entry.',
                          maxLength: 1000,
                        },
                      ]}
                    />
                  </div>
                </>
              ) : (
                <p className="m-0 text-muted-foreground">
                  Auditors can read knowledge but not change it.
                </p>
              )}
            </div>
          </Section>
        )}

        <Section
          id="results-h"
          title={
            searching
              ? `${result.items.length} result${result.items.length === 1 ? '' : 's'}${q.length >= 2 ? ` for “${q}”` : ''}`
              : 'Latest knowledge'
          }
        >
          {result.items.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">
              {searching ? 'Nothing recorded matches.' : 'Nothing has been recorded yet.'}
            </p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {result.items.map((h) => (
                <li key={h.id} className="px-4 py-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <KindBadge kind={h.kind} />
                    <strong className="font-semibold">{h.title}</strong>
                    {h.classification !== 'internal' && (
                      <Badge variant="outline">{label(h.classification)}</Badge>
                    )}
                  </div>
                  <p className="mt-2 mb-3 max-w-[80ch] break-words">{h.excerpt}</p>
                  <dl className="m-0 grid gap-x-6 gap-y-2 sm:grid-cols-2">
                    <div>
                      <dt className="text-xs font-medium text-muted-foreground">Source</dt>
                      <dd className="m-0 break-words">
                        {SOURCE[h.provenance.sourceType]}
                        {h.provenance.sourceUri && (
                          <>
                            {': '}
                            {/^https?:\/\//.test(h.provenance.sourceUri) ? (
                              <a
                                className="break-all"
                                href={h.provenance.sourceUri}
                                rel="noreferrer noopener"
                                target="_blank"
                              >
                                {h.provenance.sourceUri}
                              </a>
                            ) : (
                              // Platform records (an API path such as /v1/interface-versions/…).
                              <span className="break-all">
                                <Mono>{h.provenance.sourceUri}</Mono>
                              </span>
                            )}
                          </>
                        )}
                        {h.provenance.sourceRevision && (
                          <>
                            {' at '}
                            <span className="break-all">
                              <Mono>{h.provenance.sourceRevision}</Mono>
                            </span>
                          </>
                        )}
                        {', captured '}
                        <span className="tabular-nums">{when(h.provenance.capturedAt)}</span>
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs font-medium text-muted-foreground">Freshness</dt>
                      <dd className="m-0">
                        <Freshness f={h.freshness} />
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs font-medium text-muted-foreground">About</dt>
                      <dd className="m-0">{scopeName.get(h.scopeId) ?? label(h.scopeType)}</dd>
                    </div>
                    <div>
                      <dt className="text-xs font-medium text-muted-foreground">Author</dt>
                      <dd className="m-0">{AUTHOR[h.authorType]}</dd>
                    </div>
                  </dl>
                  {write &&
                    (h.freshness.status === 'current' || h.freshness.status === 'stale') && (
                      <p className="mt-3 mb-0">
                        <Link href={`?edit=${h.id}#edit-h`}>
                          Edit or invalidate<span className="sr-only"> “{h.title}”</span>
                        </Link>
                      </p>
                    )}
                </li>
              ))}
            </ul>
          )}
          {result.truncated && (
            <p className="m-0 border-t px-4 py-3 text-muted-foreground">
              Showing the first 50 entries. Refine the search to see more.
            </p>
          )}
        </Section>

        <Section id="failures-h" title="Automatic recording failures">
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">
            Accepted tasks, published interface versions and merged pull requests are recorded as
            knowledge automatically. When that fails, the original action still succeeds and the
            failure is listed here.
          </p>
          {!failures.ok ? (
            <div className="px-4 py-4">
              <p className="notice error">{failures.problem.detail}</p>
            </div>
          ) : failures.data.items.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No failures.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">When</TableHead>
                  <TableHead className="max-sm:hidden">From</TableHead>
                  <TableHead className="pr-4">Error</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {failures.data.items.map((f) => (
                  <TableRow key={f.id}>
                    <TableCell className="pl-4">
                      <span className="tabular-nums">{when(f.at)}</span>
                      <span className="block text-[13px] whitespace-normal text-muted-foreground sm:hidden">
                        {label(f.subjectType.replace('_', ' '))}
                      </span>
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {f.subjectType === 'task' ? (
                        <Link href={`/t/${tenantId}/task/${f.subjectId}`}>Task</Link>
                      ) : (
                        label(f.subjectType.replace('_', ' '))
                      )}
                    </TableCell>
                    <TableCell className="pr-4 whitespace-normal">
                      {f.error}
                      {f.errorCode ? (
                        <>
                          {' '}
                          (<Mono>{f.errorCode}</Mono>)
                        </>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {failures.ok && failures.data.truncated && (
            <p className="m-0 border-t px-4 py-3 text-muted-foreground">
              Showing the 20 most recent failures.
            </p>
          )}
        </Section>
      </div>
    </>
  );
}
