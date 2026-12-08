import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Company, GROUP_NAME_MAX, SessionHistory } from '@aicos/contracts';
import { PageHead, Section } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { deleteGroupAction, updateGroupAction } from '../../history-actions';

export const metadata: Metadata = { title: 'Edit session group' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 14b: rename one of the caller's own groups, choose its sessions, or delete it. Saving
 * carries the revision shown here, so a change from another tab is refused, not overwritten.
 */
export default async function EditSessionGroupPage({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string; groupId: string }>;
}) {
  const { tenantId, companyId, groupId } = await params;
  const t = { tenantId };
  const c$ = `/v1/companies/${encodeURIComponent(companyId)}`;
  const [company, history] = await Promise.all([
    api(Company, c$, t).then(must),
    api(SessionHistory, `${c$}/cowork-session-history?limit=50`, t).then(must),
  ]);
  const group = history.groups.find((g) => g.id === groupId);
  if (!group) notFound();
  const sessions = [...history.pinned, ...history.items].map((x) => x.session);
  // Members on a later page of the list stay in the group even though they are not listed here.
  const offered = new Map(sessions.map((s) => [s.id, s.title]));
  const base = `/t/${tenantId}/c/${companyId}/cowork/sessions`;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/c/${companyId}/cowork`}>Cowork</Link> ›{' '}
        <Link href={base}>Sessions</Link> › <span aria-current="page">{group.name}</span>
      </nav>
      <PageHead
        title={group.name}
        lede="Your group: only you see it, and it grants nobody access to anything."
      />
      <Section id="edit" title="Name and sessions">
        <ActionForm
          id="edit-group"
          action={updateGroupAction.bind(null, tenantId, companyId, group.id, group.revision)}
          fields={[
            {
              kind: 'text',
              name: 'name',
              label: 'Name',
              required: true,
              maxLength: GROUP_NAME_MAX,
              defaultValue: group.name,
            },
            {
              kind: 'checkboxes',
              name: 'sessionIds',
              label: 'Sessions in it',
              options: [
                ...sessions.map((s) => ({ value: s.id, label: s.title })),
                ...group.sessionIds
                  .filter((id) => !offered.has(id))
                  .map((id) => ({ value: id, label: 'A session further down your list' })),
              ],
              defaultValues: group.sessionIds,
            },
          ]}
          submit="Save group"
          pending="Saving…"
        />
      </Section>
      <Section id="delete-group" title="Delete group">
        <ActionForm
          id="delete-group-form"
          action={deleteGroupAction.bind(null, tenantId, companyId, group.id, group.revision)}
          fields={[]}
          submit="Delete group"
          pending="Deleting…"
          confirmSubmit="Delete group"
          destructive
          secondary
        />
      </Section>
    </>
  );
}
