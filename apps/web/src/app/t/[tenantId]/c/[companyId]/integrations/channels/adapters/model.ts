import type {
  ChannelAdapterOverview,
  ChannelAdapterProvider,
  ChannelAdapterTest,
  ChannelCredentialRole,
  ChannelOperation,
  ChannelQualification,
} from '@aicos/contracts';

/**
 * Cowork 21 presentation model: plain labels for providers, operations, qualification states and
 * test outcomes. Nothing here invents status: every label maps a value the API returned.
 */
export const PROVIDER_LABEL: Record<ChannelAdapterProvider, string> = {
  slack: 'Slack',
  discord: 'Discord',
  wecom: 'WeCom',
  lark: 'Lark / Feishu',
  dingtalk: 'DingTalk',
  wechat: 'WeChat (personal)',
};

export const PROVIDER_NOTE: Record<ChannelAdapterProvider, string> = {
  slack: 'Workspace app · Events API',
  discord: 'Bot token · server identity',
  wecom: 'Enterprise app · callback. Separate from personal WeChat.',
  lark: 'Tenant app · event subscription',
  dingtalk: 'Robot · cards need a verified text fallback',
  wechat: 'Needs a permitted integration',
};

export const OPERATION_LABEL: Record<ChannelOperation, string> = {
  credential_check: 'Credential check',
  inbound_event: 'Inbound message',
  text_delivery: 'Text delivery',
  document_return: 'Document return',
  image_return: 'Image return',
  revocation: 'Revocation',
};

export const ROLE_LABEL: Record<ChannelCredentialRole, string> = {
  botToken: 'Bot token',
  signingSecret: 'Signing secret',
  publicKey: 'Application public key',
  corpId: 'Corp ID',
  agentId: 'Agent ID',
  corpSecret: 'App secret',
  callbackToken: 'Callback token',
  encodingAesKey: 'EncodingAESKey',
  appId: 'App ID',
  appSecret: 'App secret',
  verificationToken: 'Verification token',
  encryptKey: 'Encrypt key',
  clientId: 'Client ID (AppKey)',
  clientSecret: 'Client secret (AppSecret)',
};

const REASON_TEXT: Record<ChannelQualification['reason'], string> = {
  no_live_evidence: 'Implemented; no check with a real account has been recorded.',
  file_upload_not_implemented: 'This build cannot send files to this provider.',
  payload_decryption_not_implemented:
    'This build verifies the provider’s signature but cannot decrypt its messages.',
  no_permitted_integration: 'There is no permitted integration for personal accounts.',
};

/** The badge and explanation for one qualification record. */
export function qualificationLabel(q: ChannelQualification): {
  status: string;
  text: string;
  detail: string;
} {
  const detail = REASON_TEXT[q.reason];
  switch (q.state) {
    case 'not_run':
      return { status: 'pending', text: 'Not run', detail };
    case 'unsupported':
      return { status: 'offline', text: 'Not supported', detail };
    case 'blocked':
      return { status: 'blocked', text: 'Blocked', detail };
  }
}

/** The provider's one-line availability: no adapter is qualified at this build. */
export function providerSummary(o: ChannelAdapterOverview): { status: string; text: string } {
  if (o.provider === 'wechat') return { status: 'blocked', text: 'Blocked' };
  if (!o.account) return { status: 'pending', text: 'Not set up · not yet qualified' };
  return o.account.status === 'verified'
    ? { status: 'pending', text: 'Connected to a test stand-in · not yet qualified' }
    : { status: 'pending', text: 'Not verified · not yet qualified' };
}

const OUTCOME_TEXT: Record<ChannelAdapterTest['outcome'], string> = {
  passed: 'The provider answered with its identity.',
  accepted: 'The provider accepted the message but has not confirmed delivery.',
  rejected: 'The provider rejected the credentials or the message. Nothing was saved as verified.',
  rate_limited: 'The provider asked to wait before trying again.',
  unavailable: 'No answer from the provider. We can’t tell whether the credentials work.',
  unknown: 'The outcome is unknown; it is not counted as delivered.',
  not_run: 'Not run: no qualified adapter or test stand-in is available here.',
};

export function testText(t: ChannelAdapterTest): string {
  const scope =
    t.evidenceScope === 'loopback_stand_in'
      ? ' This was a local test stand-in, so it does not qualify the provider.'
      : '';
  return OUTCOME_TEXT[t.outcome] + scope;
}
