import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Company, CoworkSessionDetail, SessionMessagePage, SkillCatalog } from '@aicos/contracts';
import { PageHead } from '@/components/bits';
import { api } from '@/server/api';
import { canCreateProjects, loadMe, loadTenant, must } from '@/server/data';
import { SkillDraftPicker } from './picker';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Draft a skill from a conversation' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 06c (ADR-0223): pick messages of one conversation, redact passages, preview and start a
 * private skill draft (new, or a revision of an installed skill). Only a conversation the caller
 * can read is offered; the API resolves the selection again from message IDs.
 */
export default async function SkillDraftFromSessionPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ session?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { session: sessionId } = await searchParams;
  if (!sessionId) notFound();
  const t = { tenantId };
  const s$ = `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;
  const [tenant, me, company, detail, history, catalog] = await Promise.all([
    loadTenant(tenantId),
    loadMe(),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(CoworkSessionDetail, s$, t).then(must),
    api(SessionMessagePage, `${s$}/messages?limit=50`, t).then(must),
    api(SkillCatalog, `/v1/companies/${encodeURIComponent(companyId)}/skills`, t),
  ]);
  const { session } = detail;
  if (session.companyId !== companyId) notFound();
  const here = `/t/${tenantId}/c/${companyId}/cowork/sessions/${encodeURIComponent(sessionId)}`;
  const installed = catalog.ok
    ? catalog.data.installed
        .filter((i) => i.state === 'active')
        .map((i) => ({ key: i.key, name: i.version.name, version: i.version.version }))
    : [];
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/c/${companyId}/cowork/sessions`}>Sessions</Link> ›{' '}
        <Link href={here}>{session.title}</Link> › <span aria-current="page">Draft a skill</span>
      </nav>
      <PageHead
        title="Draft a skill from this conversation"
        meta={<span>Session in {session.project.name}</span>}
        lede="Choose the messages to learn from and hide anything that should not leave them. The draft is private to you; nothing is sent to a skill registry, submitted or assigned."
      />
      {!canCreateProjects(tenant.role) ? (
        <p className="notice m-0" role="status">
          Your role can read this conversation but cannot draft skills.
        </p>
      ) : (
        <>
          {history.olderCursor && (
            <p className="m-0 text-[13px] text-muted-foreground">
              Showing the latest {history.items.length} messages.
            </p>
          )}
          <SkillDraftPicker
            tenantId={tenantId}
            companyId={companyId}
            sessionId={session.id}
            messages={history.items.map((m) => ({
              id: m.id,
              sequence: m.sequence,
              body: m.body,
              mine: m.authorId === me.id,
            }))}
            installed={installed}
          />
        </>
      )}
    </>
  );
}
