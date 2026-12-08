import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { Company, ProjectPage, SESSION_TITLE_MAX, SessionRecent } from '@aicos/contracts';
import { ListPages, PageHead, Section } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { when } from '@/components/chrome';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import { attempt } from '../work/read';
import { createSessionAction } from './actions';
import { groupByProject } from './model';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Cowork sessions' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 14 (ADR-0228): the caller's recent sessions in this company, grouped by project, and a
 * form to start one. Sessions are personal: nobody else's are listed, and a session whose access
 * is lost disappears from this list on the next read (nothing is cached in the browser).
 */
export default async function CoworkSessionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { cursor } = await searchParams;
  const t = { tenantId };
  const c$ = `/v1/companies/${encodeURIComponent(companyId)}`;
  const [tenant, company, projects, recents] = await Promise.all([
    loadTenant(tenantId),
    api(Company, c$, t).then(must),
    api(ProjectPage, `${c$}/projects?limit=100`, t),
    attempt(
      () =>
        api(
          SessionRecent,
          `${c$}/cowork-sessions?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          t,
        ),
      unstable_rethrow,
    ),
  ]);
  const cowork = `/t/${tenantId}/c/${companyId}/cowork`;
  const base = `${cowork}/sessions`;
  const open = projects.ok ? projects.data.items.filter((p) => p.status !== 'archived') : [];
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={cowork}>Cowork</Link> › <span aria-current="page">Sessions</span>
      </nav>
      <PageHead
        title="Sessions"
        lede="Your conversations about one project's work, kept in order so you can pick each up where you left it. Only you see your sessions; sending a message runs nothing."
      />
      {canCreateProjects(tenant.role) ? (
        <Section id="new-session" title="Start a session">
          {!projects.ok ? (
            <p className="notice error m-0" role="alert">
              This company&rsquo;s projects could not be read, so no session can be started now.
              Reload to try again.
            </p>
          ) : open.length === 0 ? (
            <p className="notice m-0" role="status">
              No open project yet.{' '}
              <Link href={`/t/${tenantId}/c/${companyId}`}>Create a project</Link> first; a session
              belongs to one project.
            </p>
          ) : (
            <ActionForm
              id="new-session-form"
              action={createSessionAction.bind(null, tenantId, companyId)}
              idempotencyKey={randomUUID()}
              fields={[
                {
                  kind: 'select',
                  name: 'projectId',
                  label: 'Project',
                  options: open.map((p) => ({ value: p.id, label: p.name })),
                },
                {
                  kind: 'text',
                  name: 'title',
                  label: 'Title',
                  help: `What this conversation is about, up to ${SESSION_TITLE_MAX} characters.`,
                  required: true,
                  maxLength: SESSION_TITLE_MAX,
                },
              ]}
              submit="Start session"
              pending="Starting…"
            />
          )}
        </Section>
      ) : (
        <p className="notice m-0" role="status">
          Read-only: starting a session needs an owner, admin or member role.
        </p>
      )}
      <Section id="recent-sessions" title="Recent sessions">
        {recents.kind === 'denied' ? (
          <p className="notice m-0" role="status">
            You no longer have access to this company&rsquo;s sessions.
          </p>
        ) : recents.kind === 'stale' ? (
          <p className="notice m-0" role="status">
            This page link is from another list or sign-in.{' '}
            <Link href={base}>Show your most recent sessions</Link>.
          </p>
        ) : recents.kind === 'unavailable' ? (
          <p className="notice error m-0" role="alert">
            Your sessions could not be read. Nothing changed; reload to try again.
          </p>
        ) : recents.data.items.length === 0 ? (
          <p className="m-0 text-muted-foreground">
            {cursor
              ? 'No more sessions.'
              : 'No sessions yet. Start one above; sessions you start in this company appear here.'}
          </p>
        ) : (
          <>
            {groupByProject(recents.data.items).map((g) => (
              <div key={g.name} className="list-group">
                <h3 className="list-group-head">
                  {g.name} <span className="tabular-nums">{g.items.length}</span>
                </h3>
                <ul className="m-0 list-none p-0">
                  {g.items.map((s) => (
                    <li key={s.id}>
                      <Link
                        href={`${base}/${encodeURIComponent(s.id)}`}
                        className="grid gap-0.5 py-2 no-underline [overflow-wrap:anywhere]"
                      >
                        <span className="font-medium text-foreground">{s.title}</span>
                        <span className="text-sm text-muted-foreground">
                          {s.lastMessage
                            ? `${s.lastMessage.snippet}${s.lastMessage.snippet.length >= 140 ? '…' : ''}`
                            : 'No messages yet'}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          Last used <time dateTime={s.lastUsedAt}>{when(s.lastUsedAt)}</time>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            <ListPages
              label="Recent sessions pages"
              base={base}
              cursor={cursor}
              nextCursor={recents.data.nextCursor}
              anchor="recent-sessions"
            />
          </>
        )}
      </Section>
    </>
  );
}
