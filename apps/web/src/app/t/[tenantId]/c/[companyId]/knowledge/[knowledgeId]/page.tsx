import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Agent, ApplicationDetail, Company, KnowledgeItem, Project } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { Mono, PageHead, Section } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { AUTHOR, Freshness, KIND, KindBadge, Provenance } from '@/components/knowledge-bits';
import {
  AcceptedWorkSection,
  KnowledgeRunsSection,
  receiptCursor,
} from '@/components/knowledge-receipts';
import { QuarantineSection } from '@/components/knowledge-quarantine';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Knowledge entry' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const dynamic = 'force-dynamic';

/**
 * One knowledge entry, read-only (ADR-0100): where the command palette opens a knowledge result.
 * Every visit re-reads the entry as the viewer, so a restricted entry, another company's entry or
 * another tenant's is simply not found, and an entry superseded or invalidated since it was found
 * says so instead of passing as current.
 */
export default async function KnowledgeEntry({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string; knowledgeId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, companyId, knowledgeId } = await params;
  const sp = await searchParams;
  const runsCursor = receiptCursor(sp.runs);
  const revisitCursor = receiptCursor(sp.aw);
  // ADR-0181: opened from My Work: only the rows nobody has reviewed (in one project, if filtered).
  const undecided = sp.review === 'undecided';
  const revisitProject =
    undecided && typeof sp.project === 'string' && UUID.test(sp.project) ? sp.project : undefined;
  const t = { tenantId };
  const [tenant, company, item] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(KnowledgeItem, `/v1/knowledge/${encodeURIComponent(knowledgeId)}`, t).then(must),
  ]);
  // An entry of another company of this tenant is not reachable under this company's address.
  if (item.companyId !== companyId) notFound();
  const scope = encodeURIComponent(item.scopeId);
  const about =
    item.scopeType === 'company'
      ? { text: 'Whole company', href: null }
      : item.scopeType === 'project'
        ? await api(Project, `/v1/projects/${scope}`, t).then((r) =>
            r.ok ? { text: `Project ${r.data.name}`, href: `/t/${tenantId}/p/${r.data.id}` } : null,
          )
        : item.scopeType === 'application'
          ? await api(ApplicationDetail, `/v1/applications/${scope}`, t).then((r) =>
              r.ok
                ? {
                    text: `Application ${r.data.application.name}`,
                    href: `/t/${tenantId}/a/${r.data.application.id}`,
                  }
                : null,
            )
          : await api(Agent, `/v1/agents/${scope}`, t).then((r) =>
              r.ok ? { text: `AI employee ${r.data.name}`, href: null } : null,
            );
  const status = item.freshness.status;
  const closed = status === 'superseded' || status === 'invalidated';
  const list = `/t/${tenantId}/c/${companyId}/knowledge`;
  const write = canCreateProjects(tenant.role);
  // ADR-0176: who recorded each accepted-work review, named from the member directory.
  const people = closed ? await loadPeople(tenantId) : null;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={list}>Knowledge</Link> › <span>{item.title}</span>
      </nav>
      <PageHead
        title={item.title}
        meta={
          <>
            <KindBadge kind={item.kind} />
            <span>{KIND[item.kind].meaning}</span>
            {item.classification !== 'internal' && (
              <Badge variant="outline">{label(item.classification)}</Badge>
            )}
          </>
        }
        readOnly="Read-only view"
        actions={
          write &&
          !closed && (
            <Link href={`${list}?edit=${item.id}#edit-h`}>
              Edit or invalidate<span className="sr-only"> “{item.title}”</span>
            </Link>
          )
        }
      />
      {closed && (
        <div className="notice mb-5" role="status">
          {status === 'superseded' ? (
            <>
              This entry was superseded by a newer version and is no longer current.{' '}
              {item.supersededBy && (
                <Link href={`${list}/${item.supersededBy}`}>Open the newer version</Link>
              )}
            </>
          ) : (
            <>
              This entry was invalidated
              {item.invalidation && (
                <>
                  {' '}
                  on <span className="tabular-nums">{when(item.invalidation.at)}</span>. Reason:{' '}
                  {item.invalidation.reason}
                </>
              )}
            </>
          )}
        </div>
      )}
      <div className="grid gap-5">
        <Section id="content-h" title="Content">
          <p className="m-0 max-w-[80ch] px-4 py-4 break-words whitespace-pre-wrap">{item.body}</p>
        </Section>
        <Section id="trust-h" title="Source and freshness">
          <dl className="m-0 grid gap-x-6 gap-y-3 px-4 py-4 sm:grid-cols-2">
            <div>
              <dt className="text-xs font-medium text-muted-foreground">Source</dt>
              <dd className="m-0 break-words">
                <Provenance p={item.provenance} />
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted-foreground">Freshness</dt>
              <dd className="m-0">
                <Freshness f={item.freshness} />
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted-foreground">About</dt>
              <dd className="m-0">
                {about === null ? (
                  label(item.scopeType)
                ) : about.href ? (
                  <Link href={about.href}>{about.text}</Link>
                ) : (
                  about.text
                )}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted-foreground">Author</dt>
              <dd className="m-0">{AUTHOR[item.authorType]}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted-foreground">Recorded</dt>
              <dd className="m-0">
                <span className="tabular-nums">{when(item.createdAt)}</span>, version{' '}
                <Mono>{item.version}</Mono>
                {item.supersedes && (
                  <>
                    {', replaces '}
                    <Link href={`${list}/${item.supersedes}`}>the previous version</Link>
                  </>
                )}
              </dd>
            </div>
            {item.origin?.type === 'task' && (
              <div>
                <dt className="text-xs font-medium text-muted-foreground">Recorded from</dt>
                <dd className="m-0">
                  <Link href={`/t/${tenantId}/task/${item.origin.id}#receipt-h`}>
                    The accepted task and its acceptance receipt
                  </Link>
                </dd>
              </div>
            )}
          </dl>
        </Section>
        {/* ADR-0173: acceptances whose reviewed run received this version before its correction. */}
        {people && (
          <AcceptedWorkSection
            tenantId={tenantId}
            knowledgeId={item.id}
            cursor={revisitCursor}
            undecided={undecided}
            project={revisitProject}
            base={`${list}/${item.id}`}
            people={people}
            canDecide={write}
          />
        )}
        {/* ADR-0160: the runs a knowledge search returned exactly this version to. */}
        <KnowledgeRunsSection
          tenantId={tenantId}
          knowledgeId={item.id}
          cursor={runsCursor}
          base={`${list}/${item.id}`}
        />
        {/* ADR-0199: provenance edges, quarantine and the runs it reaches. */}
        <QuarantineSection tenantId={tenantId} companyId={companyId} knowledgeId={item.id} />
      </div>
    </>
  );
}
