import { describe, expect, it } from 'vitest';
import {
  ChannelBindingConfirm,
  ChannelProviderApproval,
  ChannelChallengeConfirm,
  ChannelChallengeCreate,
  ChannelDeliveryAttempt,
  ChannelHandoffCreate,
  ChannelHandoffRedeem,
  TelegramBotConfigure,
} from './channel-bindings.js';

const id = '0b7f6a2e-1111-4222-8333-444455556666';

describe('Cowork 20 channel binding contracts', () => {
  it('bot configuration takes secret references only, and two different ones', () => {
    expect(
      TelegramBotConfigure.safeParse({
        tokenRef: 'vault:TG_TOKEN',
        webhookSecretRef: 'env:TG_HOOK',
        expectedVersion: 0,
      }).success,
    ).toBe(true);
    expect(
      TelegramBotConfigure.safeParse({
        tokenRef: '123:raw-token',
        webhookSecretRef: 'env:TG_HOOK',
        expectedVersion: 0,
      }).success,
    ).toBe(false);
    expect(
      TelegramBotConfigure.safeParse({
        tokenRef: 'env:SAME',
        webhookSecretRef: 'env:SAME',
        expectedVersion: 0,
      }).success,
    ).toBe(false);
    expect(
      TelegramBotConfigure.safeParse({
        tokenRef: 'env:A',
        webhookSecretRef: 'env:B',
        expectedVersion: 0,
        token: 'x',
      }).success,
    ).toBe(false);
  });

  it('a challenge names a project and distinct allowed commands', () => {
    expect(ChannelChallengeCreate.safeParse({ projectId: id, commands: ['status'] }).success).toBe(
      true,
    );
    expect(
      ChannelChallengeCreate.safeParse({ projectId: id, commands: ['status', 'status'] }).success,
    ).toBe(false);
    expect(ChannelChallengeCreate.safeParse({ projectId: id, commands: [] }).success).toBe(false);
    expect(ChannelChallengeCreate.safeParse({ projectId: id, commands: ['approve'] }).success).toBe(
      false,
    );
  });

  it('confirmation echoes the claimed identity and nothing else', () => {
    expect(ChannelChallengeConfirm.safeParse({ externalUserId: 5, chatId: 5 }).success).toBe(true);
    expect(
      ChannelChallengeConfirm.safeParse({ externalUserId: 5, chatId: 5, userId: id }).success,
    ).toBe(false);
  });

  it('handoff return paths stay on the organization’s pages', () => {
    const ok = (returnPath: string) => ChannelHandoffCreate.safeParse({ returnPath }).success;
    expect(ok(`/t/${id}`)).toBe(true);
    expect(ok(`/t/${id}/c/${id}/integrations/channels`)).toBe(true);
    expect(ok('https://evil.example/')).toBe(false);
    expect(ok(`/t/${id}//evil.example`)).toBe(false);
    expect(ok(`/t/${id}/a?next=x`)).toBe(false);
    expect(ChannelHandoffRedeem.safeParse({ nonce: 'a'.repeat(43) }).success).toBe(true);
    expect(ChannelHandoffRedeem.safeParse({ nonce: 'a'.repeat(42) }).success).toBe(false);
  });

  it('a delivery attempt never carries message text', () => {
    const attempt = {
      id,
      purpose: 'status',
      state: 'delivered',
      attemptCount: 1,
      providerMessageId: 7,
      providerStatus: 200,
      reason: null,
      inFlightAtDisconnect: false,
      recordPath: null,
      notBefore: null,
      createdAt: '2026-12-08T00:00:00.000Z',
      finishedAt: '2026-12-08T00:00:01.000Z',
    };
    expect(ChannelDeliveryAttempt.safeParse(attempt).success).toBe(true);
    expect(ChannelDeliveryAttempt.safeParse({ ...attempt, body: 'hi' }).success).toBe(false);
  });
});

describe('Slice 21 follow-up provider approval contracts', () => {
  const approval = {
    provider: 'slack',
    accountId: id,
    accountVersion: 2,
    actorRef: id,
    conversationRef: id,
    projectId: id,
    commands: ['status'],
    expiresAt: '2026-12-08T00:00:00.000Z',
  };

  it('takes exactly the reviewed tuple, strictly', () => {
    expect(ChannelProviderApproval.safeParse(approval).success).toBe(true);
    expect(ChannelProviderApproval.safeParse({ ...approval, extra: 1 }).success).toBe(false);
    expect(ChannelProviderApproval.safeParse({ ...approval, provider: 'telegram' }).success).toBe(
      false,
    );
    expect(ChannelProviderApproval.safeParse({ ...approval, actorRef: 'U0EVE' }).success).toBe(
      false,
    );
    expect(ChannelProviderApproval.safeParse({ ...approval, accountVersion: 0 }).success).toBe(
      false,
    );
    expect(ChannelProviderApproval.safeParse({ ...approval, commands: [] }).success).toBe(false);
    const missing: Partial<typeof approval> = { ...approval };
    delete missing.expiresAt;
    expect(ChannelProviderApproval.safeParse(missing).success).toBe(false);
  });

  it('confirms either Telegram numeric IDs or a provider tuple, never a mix', () => {
    expect(ChannelBindingConfirm.safeParse({ externalUserId: 42, chatId: 42 }).success).toBe(true);
    expect(ChannelBindingConfirm.safeParse(approval).success).toBe(true);
    expect(
      ChannelBindingConfirm.safeParse({ ...approval, externalUserId: 42, chatId: 42 }).success,
    ).toBe(false);
  });
});
