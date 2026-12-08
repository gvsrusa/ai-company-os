import Link from 'next/link';
import type { Metadata } from 'next';
import {
  ChannelDeliveryList,
  ChannelPairingOverview,
  Company,
  ProjectPage,
  TelegramChannelSetup,
  type ChannelBinding,
} from '@aicos/contracts';
import { MessageCircle } from 'lucide-react';
import { when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { api } from '@/server/api';
import { must } from '@/server/data';
import {
  configureBotAction,
  confirmChallengeAction,
  disconnectAction,
  retryDeliveriesAction,
  startChallengeAction,
} from './actions';
import { HandoffPanel } from './handoff-panel';
import { PairingSections } from './pairing-sections';
import {
  BOT_NOTE,
  COMMAND_TEXT,
  PURPOSE_TEXT,
  chatName,
  deliveryLabel,
  remainsText,
} from './model';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Channels' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Cowork 20 (ADR-0232): bind one Telegram chat to you, this company, one project and the
 * commands it may run; see what was delivered; disconnect; and continue on another device with a
 * sign-in handoff. Approvals, launches and spending never happen from a chat.
 */
export default async function Channels({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ binding?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const here = `/t/${tenantId}/c/${companyId}/integrations/channels`;
  const [company, setup, projects, pairing] = await Promise.all([
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(TelegramChannelSetup, `/v1/companies/${c}/channels/telegram`, t),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t),
    api(ChannelPairingOverview, `/v1/companies/${c}/channels/pairing`, t),
  ]);
  const head = (
    <SectionTitle
      tenantId={tenantId}
      companyId={companyId}
      companyName={company.name}
      title="Channels"
      lede={`Connect a Telegram chat to yourself and one ${company.name} project. From the chat you can ask for status and prepare drafts; approvals, launches and spending stay here.`}
      readOnly={
        setup.ok && !setup.data.viewer.canBind
          ? 'Read-only: connecting a chat needs an owner, admin or member role.'
          : undefined
      }
    />
  );
  if (!setup.ok)
    return (
      <>
        {head}
        <div className="notice grid gap-1" role="alert">
          <p className="m-0">The channel settings could not be loaded: {setup.problem.detail}</p>
          <p className="m-0">Nothing was changed. Reload the page to try again.</p>
        </div>
      </>
    );
  const s = setup.data;
  const bot = s.bot;
  const open = (projects.ok ? projects.data.items : []).filter((p) => p.status !== 'archived');
  const projectName = (id: string) => open.find((p) => p.id === id)?.name ?? 'a project';
  const mine = s.bindings.find((b) => b.viewer.isPerson && b.status === 'active');
  const selected =
    sp.binding && UUID.test(sp.binding) ? s.bindings.find((b) => b.id === sp.binding) : undefined;
  const history = selected
    ? await api(ChannelDeliveryList, `/v1/channel-bindings/${selected.id}/deliveries`, t)
    : null;

  return (
    <>
      {head}

      <Section
        id="bot"
        title="Telegram bot"
        action={
          s.viewer.canConfigure && bot ? (
            <span className="flex flex-wrap gap-2">
              <ActionForm
                id="channels-retry"
                action={retryDeliveriesAction.bind(null, tenantId, companyId)}
                fields={[]}
                submit="Send due messages"
                pending="Sending…"
                secondary
                compact
              />
              <FormOverlay trigger="Change bot secrets" size="sm" title="Telegram bot secrets">
                <BotForm
                  tenantId={tenantId}
                  companyId={companyId}
                  version={bot.version}
                  bot={bot}
                />
              </FormOverlay>
            </span>
          ) : undefined
        }
      >
        <p className="text-muted-foreground m-0 py-1 text-sm">
          Telegram support is <strong>not yet qualified</strong>.{' '}
          {s.adapter.available
            ? 'This deployment uses a local test stand-in for the bot API; nothing reaches Telegram.'
            : 'This deployment has no qualified adapter, so no message is sent to Telegram.'}
        </p>
        {!bot ? (
          <Empty className="items-start p-0 py-2 text-left">
            <EmptyHeader className="items-start text-left">
              <EmptyMedia>
                <MessageCircle aria-hidden="true" className="size-4 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle className="text-base">{company.name} has no Telegram bot yet.</EmptyTitle>
            </EmptyHeader>
            <EmptyContent className="items-start">
              {s.viewer.canConfigure ? (
                <BotForm tenantId={tenantId} companyId={companyId} version={0} bot={null} />
              ) : (
                <p className="m-0 text-sm">An owner or admin sets up the bot first.</p>
              )}
            </EmptyContent>
          </Empty>
        ) : (
          <dl className="grid gap-x-4 gap-y-1 py-2 text-sm sm:grid-cols-[max-content_1fr]">
            <dt className="text-muted-foreground">Status</dt>
            <dd className="m-0">
              <StatusBadge
                status={bot.status === 'verified' ? 'verified' : 'pending'}
                text={bot.status === 'verified' ? 'Verified' : 'Not verified'}
              />
              {bot.verificationNote && (
                <span className="text-muted-foreground block">
                  {BOT_NOTE[bot.verificationNote]}
                </span>
              )}
            </dd>
            <dt className="text-muted-foreground">Bot</dt>
            <dd className="m-0 break-words">
              {bot.username ? `@${bot.username}` : 'Identity not read yet'}
              {bot.verifiedAt ? `, checked ${when(bot.verifiedAt)}` : ''}
            </dd>
            {bot.webhookPath && (
              <>
                <dt className="text-muted-foreground">Webhook path</dt>
                <dd className="m-0 break-all">
                  <Mono>{bot.webhookPath}</Mono>
                </dd>
                <dt className="text-muted-foreground">Secrets</dt>
                <dd className="m-0 break-all">
                  <Mono>{bot.tokenRef}</Mono>, <Mono>{bot.webhookSecretRef}</Mono>
                </dd>
              </>
            )}
          </dl>
        )}
      </Section>

      {s.viewer.canBind && (
        <Section id="connect" title="Connect a chat">
          <ConnectBody
            tenantId={tenantId}
            companyId={companyId}
            here={here}
            setup={s}
            mine={mine}
            projects={open.map((p) => ({ value: p.id, label: p.name }))}
            projectName={projectName}
          />
        </Section>
      )}

      <Section
        id="bindings"
        title={s.viewer.seesAllBindings ? 'Connected chats' : 'Your chats'}
        count={s.bindings.length}
      >
        {s.bindings.length === 0 ? (
          <p className="text-muted-foreground py-2">
            {s.viewer.seesAllBindings
              ? `No chat is connected to ${company.name}.`
              : 'You have not connected a chat.'}
          </p>
        ) : (
          <ul className="grid">
            {s.bindings.map((b) => (
              <BindingRow key={b.id} b={b} tenantId={tenantId} companyId={companyId} here={here} />
            ))}
          </ul>
        )}
      </Section>

      {selected && (
        <Section id="history" title={`Delivery history: ${chatName(selected.external)}`}>
          {!history?.ok ? (
            <p className="notice m-0" role="alert">
              The delivery history could not be loaded
              {history ? `: ${history.problem.detail}` : '.'}
            </p>
          ) : history.data.items.length === 0 ? (
            <p className="text-muted-foreground py-2">No message was sent to this chat yet.</p>
          ) : (
            <>
              <p className="text-muted-foreground m-0 py-1 text-sm">
                Only messages Telegram confirmed are marked delivered. Message text is not kept
                after sending. Newest first, up to {history.data.limit}.
              </p>
              <ul className="grid">
                {history.data.items.map((a) => {
                  const l = deliveryLabel(a);
                  return (
                    <li key={a.id} className="grid gap-0.5 border-b py-2 last:border-b-0">
                      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                        <span className="font-medium">{PURPOSE_TEXT[a.purpose]}</span>
                        <StatusBadge status={l.status} text={l.text} />
                        {a.inFlightAtDisconnect && (
                          <span className="text-muted-foreground text-[13px]">
                            already sending at disconnect
                          </span>
                        )}
                      </div>
                      <p className="text-muted-foreground m-0 text-[13px]">
                        Queued {when(a.createdAt)}
                        {a.finishedAt ? `, finished ${when(a.finishedAt)}` : ''}
                        {a.attemptCount > 1 ? `, ${a.attemptCount} attempts` : ''}
                        {a.recordPath ? (
                          <>
                            {', linked to '}
                            <Link href={a.recordPath}>its record</Link>
                          </>
                        ) : null}
                      </p>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </Section>
      )}

      {pairing.ok ? (
        <PairingSections tenantId={tenantId} companyId={companyId} here={here} o={pairing.data} />
      ) : (
        <p className="notice m-0" role="alert">
          Pairing requests, provider tests and file requests could not be loaded:{' '}
          {pairing.problem.detail}
        </p>
      )}

      <Section id="handoff" title="Continue on another device">
        <HandoffPanel tenantId={tenantId} companyId={companyId} />
      </Section>

      <p className="text-muted-foreground text-sm">
        <Link href={`${here}/adapters`}>
          Other channel providers: Slack, Discord, WeCom, Lark and DingTalk
        </Link>
      </p>
    </>
  );
}

function BotForm({
  tenantId,
  companyId,
  version,
  bot,
}: {
  tenantId: string;
  companyId: string;
  version: number;
  bot: { tokenRef: string | null; webhookSecretRef: string | null } | null;
}) {
  return (
    <ActionForm
      id="channels-bot"
      action={configureBotAction.bind(null, tenantId, companyId)}
      fields={[
        {
          kind: 'text',
          name: 'tokenRef',
          label: 'Bot token secret',
          help: 'A reference to a secret of this company, such as vault:TELEGRAM_BOT_TOKEN. The token itself stays in the secret store.',
          required: true,
          maxLength: 134,
          defaultValue: bot?.tokenRef ?? '',
        },
        {
          kind: 'text',
          name: 'webhookSecretRef',
          label: 'Webhook secret',
          help: 'The secret Telegram sends with every update (X-Telegram-Bot-Api-Secret-Token). Must differ from the token.',
          required: true,
          maxLength: 134,
          defaultValue: bot?.webhookSecretRef ?? '',
        },
        { kind: 'hidden', name: 'expectedVersion', value: String(version) },
      ]}
      submit={version === 0 ? 'Save and verify bot' : 'Save and verify again'}
      pending="Verifying…"
    />
  );
}

function ConnectBody({
  tenantId,
  companyId,
  here,
  setup,
  mine,
  projects,
  projectName,
}: {
  tenantId: string;
  companyId: string;
  here: string;
  setup: TelegramChannelSetup;
  mine: ChannelBinding | undefined;
  projects: { value: string; label: string }[];
  projectName: (id: string) => string;
}) {
  if (setup.bot?.status !== 'verified')
    return (
      <p className="text-muted-foreground py-2">
        Connecting a chat needs a verified bot.{' '}
        {setup.viewer.canConfigure ? 'Set it up above.' : 'An owner or admin sets it up.'}
      </p>
    );
  if (mine)
    return (
      <p className="py-2">
        Your chat {chatName(mine.external)} is connected. Disconnect it below before connecting
        another.
      </p>
    );
  const ch = setup.challenge;
  if (ch?.state === 'claimed' && ch.claimed)
    return (
      <div className="grid gap-2 py-2">
        <p className="m-0">A Telegram chat used your code. Connect it only if this is you:</p>
        <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted-foreground">Telegram account</dt>
          <dd className="m-0 break-words">
            {ch.claimed.display ?? 'No username'} (user {ch.claimed.externalUserId}, chat{' '}
            {ch.claimed.chatId})
          </dd>
          <dt className="text-muted-foreground">Acts as</dt>
          <dd className="m-0">You, in {projectName(ch.projectId)}</dd>
          <dt className="text-muted-foreground">Allowed commands</dt>
          <dd className="m-0">{ch.commands.map((x) => COMMAND_TEXT[x]).join('; ')}</dd>
          <dt className="text-muted-foreground">Confirm by</dt>
          <dd className="m-0">{when(ch.expiresAt)}</dd>
        </dl>
        <ActionForm
          id="channels-confirm"
          action={confirmChallengeAction.bind(null, tenantId, companyId, ch.id)}
          fields={[
            { kind: 'hidden', name: 'externalUserId', value: String(ch.claimed.externalUserId) },
            { kind: 'hidden', name: 'chatId', value: String(ch.claimed.chatId) },
          ]}
          submit="Connect this chat"
          pending="Connecting…"
        />
        <p className="text-muted-foreground m-0 text-sm">
          Not you? Start again below; the code stops working.
        </p>
        <StartForm tenantId={tenantId} companyId={companyId} projects={projects} again />
      </div>
    );
  return (
    <div className="grid gap-2 py-2">
      {ch?.state === 'pending' && (
        <p className="m-0" role="status">
          Waiting for your code in Telegram until {when(ch.expiresAt)}.{' '}
          <Link href={`${here}#connect`}>Check again</Link> after sending it.
        </p>
      )}
      <StartForm
        tenantId={tenantId}
        companyId={companyId}
        projects={projects}
        again={Boolean(ch)}
      />
    </div>
  );
}

function StartForm({
  tenantId,
  companyId,
  projects,
  again,
}: {
  tenantId: string;
  companyId: string;
  projects: { value: string; label: string }[];
  again: boolean;
}) {
  if (projects.length === 0)
    return <p className="text-muted-foreground m-0">No open project to connect a chat to.</p>;
  return (
    <ActionForm
      id={again ? 'channels-start-again' : 'channels-start'}
      action={startChallengeAction.bind(null, tenantId, companyId)}
      fields={[
        { kind: 'select', name: 'projectId', label: 'Project', options: projects },
        {
          kind: 'checkboxes',
          name: 'commands',
          label: 'Allowed commands',
          options: [
            { value: 'status', label: COMMAND_TEXT.status },
            { value: 'draft', label: COMMAND_TEXT.draft },
            { value: 'file', label: COMMAND_TEXT.file },
          ],
          defaultValues: ['status'],
        },
      ]}
      submit={again ? 'Start over with a new code' : 'Create a connection code'}
      pending="Creating…"
      secondary={again}
    />
  );
}

function BindingRow({
  b,
  tenantId,
  companyId,
  here,
}: {
  b: ChannelBinding;
  tenantId: string;
  companyId: string;
  here: string;
}) {
  const active = b.status === 'active';
  return (
    <li className="grid gap-1 border-b py-2 last:border-b-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium break-words">{chatName(b.external)}</span>
        <StatusBadge
          status={active ? 'active' : 'revoked'}
          text={active ? 'Connected' : 'Disconnected'}
        />
      </div>
      <p className="text-muted-foreground m-0 text-[13px] break-words">
        {b.viewer.isPerson ? 'You' : (b.person.displayName ?? 'A member')} in{' '}
        {b.projectName ?? 'a project you cannot see'} · {b.commands.map((x) => `/${x}`).join(', ')}{' '}
        · connected {when(b.createdAt)}
        {b.disconnectedAt ? ` · disconnected ${when(b.disconnectedAt)}` : ''}
      </p>
      <p className="text-muted-foreground m-0 text-[13px]">{remainsText(b)}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Link href={`${here}?binding=${b.id}#history`}>Delivery history</Link>
        {b.viewer.canDisconnect && (
          <ActionForm
            id={`channels-disconnect-${b.id}`}
            action={disconnectAction.bind(null, tenantId, companyId, b.id)}
            fields={[{ kind: 'hidden', name: 'expectedRevision', value: String(b.revision) }]}
            submit="Disconnect"
            pending="Disconnecting…"
            destructive
            compact
            confirm={{
              title: `Disconnect ${chatName(b.external)}?`,
              description: `The chat stops running ${b.commands.map((x) => `/${x}`).join(' and ')} for ${b.projectName ?? 'its project'} at once, and queued messages are not sent. ${remainsText(b)}`,
              action: 'Disconnect',
            }}
          />
        )}
      </div>
    </li>
  );
}
