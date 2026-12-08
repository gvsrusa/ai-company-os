import { describe, expect, it } from 'vitest';
import {
  CHANNEL_CREDENTIAL_ROLES,
  ChannelAccountConfigure,
  ChannelAdapterChallengeCreate,
  ChannelAdapterProvider,
  ChannelAdapterTestRun,
  ChannelQualification,
  credentialsComplete,
} from './channel-adapters.js';

const record = {
  provider: 'slack',
  operation: 'text_delivery',
  state: 'not_run',
  reason: 'no_live_evidence',
  liveEnabled: false,
  adapterBuild: 'aicos-api/0.1.0/channel-adapters-21',
  evidence: null,
};

describe('channel adapter contracts (Cowork 21)', () => {
  it('names six providers and never Telegram', () => {
    expect(ChannelAdapterProvider.options).toEqual([
      'slack',
      'discord',
      'wecom',
      'lark',
      'dingtalk',
      'wechat',
    ]);
    expect(ChannelAdapterProvider.safeParse('telegram').success).toBe(false);
  });

  it('cannot express a qualified or live-enabled record', () => {
    expect(ChannelQualification.parse(record)).toEqual(record);
    expect(ChannelQualification.safeParse({ ...record, state: 'qualified' }).success).toBe(false);
    expect(ChannelQualification.safeParse({ ...record, liveEnabled: true }).success).toBe(false);
    expect(ChannelQualification.safeParse({ ...record, evidence: { id: 'x' } }).success).toBe(
      false,
    );
    expect(ChannelQualification.safeParse({ ...record, extra: 1 }).success).toBe(false);
  });

  it('stores credentials only as distinct references', () => {
    const ok = {
      credentials: { botToken: 'vault:SLACK_BOT', signingSecret: 'env:SLACK_SIGNING' },
      expectedVersion: 0,
    };
    expect(ChannelAccountConfigure.parse(ok)).toEqual(ok);
    expect(
      ChannelAccountConfigure.safeParse({
        ...ok,
        credentials: { botToken: 'xoxb-raw-secret' },
      }).success,
    ).toBe(false);
    expect(
      ChannelAccountConfigure.safeParse({
        ...ok,
        credentials: { botToken: 'vault:A', signingSecret: 'vault:A' },
      }).success,
    ).toBe(false);
    expect(
      ChannelAccountConfigure.safeParse({ ...ok, credentials: { webhook: 'vault:A' } }).success,
    ).toBe(false);
    expect(ChannelAccountConfigure.safeParse({ ...ok, expectedVersion: -1 }).success).toBe(false);
  });

  it('checks credential completeness per provider', () => {
    expect(credentialsComplete('slack', { botToken: 'vault:A', signingSecret: 'vault:B' })).toBe(
      true,
    );
    expect(credentialsComplete('slack', { botToken: 'vault:A' })).toBe(false);
    expect(credentialsComplete('discord', { botToken: 'vault:A', signingSecret: 'vault:B' })).toBe(
      false,
    );
    expect(credentialsComplete('wechat', {})).toBe(false);
    expect(CHANNEL_CREDENTIAL_ROLES.wecom).toContain('corpId');
  });

  it('binds a text delivery test to exactly one binding', () => {
    const binding = '00000000-0000-4000-8000-000000000001';
    expect(ChannelAdapterTestRun.safeParse({ operation: 'credential_check' }).success).toBe(true);
    expect(
      ChannelAdapterTestRun.safeParse({ operation: 'credential_check', bindingId: binding })
        .success,
    ).toBe(false);
    expect(ChannelAdapterTestRun.safeParse({ operation: 'text_delivery' }).success).toBe(false);
    expect(
      ChannelAdapterTestRun.safeParse({ operation: 'text_delivery', bindingId: binding }).success,
    ).toBe(true);
    expect(ChannelAdapterTestRun.safeParse({ operation: 'image_return' }).success).toBe(false);
  });

  it('pairs a project with one to three distinct commands', () => {
    const projectId = '00000000-0000-4000-8000-000000000002';
    expect(
      ChannelAdapterChallengeCreate.safeParse({ projectId, commands: ['status'] }).success,
    ).toBe(true);
    expect(ChannelAdapterChallengeCreate.safeParse({ projectId, commands: [] }).success).toBe(
      false,
    );
    expect(
      ChannelAdapterChallengeCreate.safeParse({ projectId, commands: ['launch'] }).success,
    ).toBe(false);
  });
});
