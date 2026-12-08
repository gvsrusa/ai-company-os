import Link from 'next/link';
import type { Metadata } from 'next';
import { MessagesSquare } from 'lucide-react';
import { Company, SkillChatDraftList } from '@aicos/contracts';
import { PageHead, Section } from '@/components/bits';
import { when } from '@/components/chrome';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { skillsHref } from '../model';
import { chatDraftHref } from './model';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Skill drafts from conversations' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 06c (ADR-0223): the caller's own skill drafts made from conversation history. Drafts are
 * private: nobody else's appear here, and none is shared until it is submitted for review.
 */
export default async function SkillChatDraftsPage({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const co$ = `/v1/companies/${encodeURIComponent(companyId)}`;
  const [company, list] = await Promise.all([
    api(Company, co$, t).then(must),
    api(SkillChatDraftList, `${co$}/skill-drafts`, t).then(must),
  ]);
  const sections = (['open', 'submitted'] as const).map((s) => ({
    state: s,
    items: list.items.filter((i) => i.state === s),
  }));
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={skillsHref(tenantId, companyId)}>Skills</Link> ›{' '}
        <span aria-current="page">Drafts from conversations</span>
      </nav>
      <PageHead
        title="Drafts from conversations"
        lede="Skills you are drafting or revising from selected conversation messages. Only you can see a draft until you submit it for review."
      />
      {list.items.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MessagesSquare aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>No drafts yet</EmptyTitle>
            <EmptyDescription>
              Open a Cowork session and choose “Draft a skill from these messages” to start one from
              the messages you select.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Link href={`/t/${tenantId}/c/${companyId}/cowork/sessions`}>Open Cowork sessions</Link>
          </EmptyContent>
        </Empty>
      ) : (
        sections.map(
          (s) =>
            s.items.length > 0 && (
              <Section
                key={s.state}
                id={`drafts-${s.state}`}
                title={s.state === 'open' ? 'Private drafts' : 'Submitted for review'}
                count={s.items.length}
              >
                <ul className="m-0 grid list-none gap-2 p-0">
                  {s.items.map((i) => (
                    <li key={i.id} className="grid gap-0.5 [overflow-wrap:anywhere]">
                      <Link href={chatDraftHref(tenantId, companyId, i.id)} className="font-medium">
                        {i.name} {i.version}
                      </Link>
                      <span className="text-[13px] text-muted-foreground">
                        {i.mode === 'new' ? 'New skill' : `Revision of ${i.key}`}, from{' '}
                        {i.sourceCount} message{i.sourceCount === 1 ? '' : 's'}, revision{' '}
                        {i.revision}, updated{' '}
                        <time dateTime={i.updatedAt}>{when(i.updatedAt)}</time>
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            ),
        )
      )}
    </>
  );
}
