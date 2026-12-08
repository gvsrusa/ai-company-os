import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CoworkSessionDetail, SessionMessageWindow, SessionRecent } from '@aicos/contracts';
import { PageHead } from '@/components/bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import { ShareExcerpt } from '../forms';

export const metadata: Metadata = { title: 'Share an excerpt' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 14f (ADR-0244): @@ — choose a conversation of the same project, trim the message to the
 * part they need, review exactly that text and who will read it, then share it once.
 */
export default async function ShareExcerptPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ session?: string; message?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { session: sessionId, message } = await searchParams;
  if (!sessionId || !message) notFound();
  const t = { tenantId };
  const s$ = `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;
  const [tenant, detail, window, recents] = await Promise.all([
    loadTenant(tenantId),
    api(CoworkSessionDetail, s$, t).then(must),
    api(
      SessionMessageWindow,
      `${s$}/message-window?messageId=${encodeURIComponent(message)}&radius=1`,
      t,
    ).then(must),
    api(
      SessionRecent,
      `/v1/companies/${encodeURIComponent(companyId)}/cowork-sessions?limit=50`,
      t,
    ),
  ]);
  const { session } = detail;
  const m = window.items.find((x) => x.id === message);
  if (session.companyId !== companyId || !m) notFound();
  const here = `/t/${tenantId}/c/${companyId}/cowork/sessions/${encodeURIComponent(sessionId)}`;
  // Only the same project is offered; the API decides again at review and at delivery.
  const destinations = recents.ok
    ? recents.data.items
        .filter((x) => x.id !== session.id && x.project.id === session.project.id)
        .map((x) => ({ id: x.id, title: x.title }))
    : [];
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}/cowork/sessions`}>Sessions</Link> ›{' '}
        <Link href={`${here}?message=${encodeURIComponent(message)}#m-${message}`}>
          {session.title}
        </Link>{' '}
        › <span aria-current="page">Share an excerpt</span>
      </nav>
      <PageHead
        title={`Share part of message #${m.sequence}`}
        lede="The excerpt arrives in the other conversation as your message, once, marked with where it came from. Nothing else of this conversation is shared, and it cannot be passed on from there."
      />
      {!canCreateProjects(tenant.role) ? (
        <p className="notice m-0" role="status">
          Your role can read this conversation but cannot share from it.
        </p>
      ) : !recents.ok ? (
        <p className="notice error m-0" role="alert">
          The conversations you could share into could not be read. Nothing changed; reload to try
          again.
        </p>
      ) : (
        <ShareExcerpt
          tenantId={tenantId}
          companyId={companyId}
          sessionId={session.id}
          messageId={m.id}
          body={m.body}
          destinations={destinations}
        />
      )}
    </>
  );
}
