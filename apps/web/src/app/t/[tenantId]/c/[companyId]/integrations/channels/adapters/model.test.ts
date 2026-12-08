import { describe, expect, it } from 'vitest';
import type { ChannelAdapterOverview, ChannelAdapterTest } from '@aicos/contracts';
import { PROVIDER_LABEL, providerSummary, qualificationLabel, testText } from './model';

const base = {
  provider: 'slack',
  operation: 'credential_check',
  liveEnabled: false,
  adapterBuild: 'b',
  evidence: null,
} as const;

describe('channel adapter labels', () => {
  it('keeps WeCom and personal WeChat apart', () => {
    expect(PROVIDER_LABEL.wecom).toBe('WeCom');
    expect(PROVIDER_LABEL.wechat).toBe('WeChat (personal)');
  });

  it('labels every qualification state without claiming qualification', () => {
    expect(qualificationLabel({ ...base, state: 'not_run', reason: 'no_live_evidence' }).text).toBe(
      'Not run',
    );
    expect(
      qualificationLabel({ ...base, state: 'unsupported', reason: 'file_upload_not_implemented' })
        .text,
    ).toBe('Not supported');
    expect(
      qualificationLabel({ ...base, state: 'blocked', reason: 'no_permitted_integration' }).status,
    ).toBe('blocked');
  });

  it('never summarizes a provider as qualified', () => {
    const o = { provider: 'slack', account: null } as unknown as ChannelAdapterOverview;
    expect(providerSummary(o).text).toContain('not yet qualified');
    const verified = {
      provider: 'slack',
      account: { status: 'verified' },
    } as unknown as ChannelAdapterOverview;
    expect(providerSummary(verified).text).toContain('not yet qualified');
    expect(
      providerSummary({ provider: 'wechat', account: null } as unknown as ChannelAdapterOverview)
        .text,
    ).toBe('Blocked');
  });

  it('says a stand-in observation does not qualify', () => {
    const t = { outcome: 'passed', evidenceScope: 'loopback_stand_in' } as ChannelAdapterTest;
    expect(testText(t)).toContain('does not qualify');
    expect(
      testText({ outcome: 'accepted', evidenceScope: 'none' } as ChannelAdapterTest),
    ).toContain('not confirmed delivery');
  });
});
