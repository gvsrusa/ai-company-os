import Link from 'next/link';
import type { Metadata } from 'next';
import { ChannelDraft } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { PageHead, Section } from '@/components/bits';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { CoworkComposer } from '../../../../cowork/_composer/composer';

export const metadata: Metadata = { title: 'Chat draft' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 20 (ADR-0232): a `/draft` sent from a connected chat lands here as a record only its
 * person can open. It plans nothing by itself: the composer is prefilled with the intent and the
 * bound project, and the plan (and any spending) starts only from "Draft plan" with its preview.
 */
export default async function ChannelDraftPage({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string; draftId: string }>;
}) {
  const { tenantId, companyId, draftId } = await params;
  const d = must(
    await api(ChannelDraft, `/v1/channel-drafts/${encodeURIComponent(draftId)}`, { tenantId }),
  );
  return (
    <>
      <PageHead
        title="Draft from Telegram"
        meta={`For ${d.projectName}, sent ${when(d.createdAt)}`}
        lede="Nothing was planned or spent from the chat. Review the request, then draft the plan here."
      />
      <Section id="intent" title="What the chat asked for">
        <p className="m-0 py-2 break-words whitespace-pre-wrap">{d.intent}</p>
        {d.binding.status === 'disconnected' && (
          <p className="text-muted-foreground m-0 text-sm">
            The chat that sent this has since been disconnected.
          </p>
        )}
      </Section>
      <Section id="compose" title="Draft the plan">
        {d.viewer.canCompose ? (
          <CoworkComposer
            tenantId={tenantId}
            companyId={companyId}
            initialPrompt={d.intent}
            initialProjectId={d.projectId}
          />
        ) : (
          <p className="notice m-0" role="status">
            Your role no longer lets you draft plans in this company.
          </p>
        )}
      </Section>
      <p className="text-sm">
        <Link href={`/t/${tenantId}/c/${companyId}/integrations/channels`}>Back to Channels</Link>
      </p>
    </>
  );
}
