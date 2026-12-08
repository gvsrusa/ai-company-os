import type {
  ChannelAdapterOverview,
  ChannelAdapterProvider,
  ChannelAdapterTest,
  ChannelCredentialRole,
  ChannelEvidenceInvalidation,
  ChannelOperation,
  ChannelProviderPairing,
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
  return_custody_unrepresentable:
    'Returned files can’t yet be tied to a reviewed source, the exact bound recipient and a provider receipt for this provider.',
  evidence_invalidated:
    'A live run was recorded, but the account, its credentials or the adapter build changed since.',
  live_evidence_current: 'Passed with a real account, for this account and adapter build.',
};

const INVALIDATION_TEXT: Record<ChannelEvidenceInvalidation, string> = {
  identity: 'the provider account changes',
  credential: 'its credentials change',
  scope: 'the tested destination changes',
  build: 'the adapter build changes',
};

const PREREQUISITE_TEXT: Record<string, string> = {
  authorized_slack_workspace_and_installed_app:
    'an authorized Slack workspace with the app installed',
  authorized_discord_application_and_test_server:
    'an authorized Discord application and test server',
  authorized_wecom_corporate_application: 'an authorized WeCom corporate application',
  provider_return_custody_schema: 'return custody that can represent this provider',
};

/**
 * Cowork 21b: one operation's evidence in plain words — the stand-in suite (never qualifying),
 * the live result or what it still needs, and what would invalidate it. Content-free.
 */
export function evidenceText(q: ChannelQualification): {
  standIn: string;
  live: string;
  invalidates: string;
} | null {
  const e = q.evidence;
  if (!e) return null;
  const standIn = e.standIn
    ? `Stand-in suite ${e.standIn.result} on ${e.standIn.recordedOn}${
        e.standIn.current ? '' : ' (earlier build)'
      }; does not qualify.`
    : 'No stand-in suite for this operation.';
  let live: string;
  if (e.live.result === 'passed')
    live = e.live.current
      ? `Live run passed on ${e.live.recordedOn ?? 'an unrecorded date'}.`
      : `Live run on ${e.live.recordedOn ?? 'an unrecorded date'} no longer applies: ${
          INVALIDATION_TEXT[e.live.invalidation ?? 'build']
        }.`;
  else {
    const need = e.live.missingPrerequisite
      ? (PREREQUISITE_TEXT[e.live.missingPrerequisite] ?? e.live.missingPrerequisite)
      : null;
    live = `Live run ${e.live.result === 'blocked' ? 'blocked' : 'not run'}${
      need ? `: needs ${need}` : ''
    }.`;
  }
  const invalidates = e.invalidatedBy.length
    ? `Invalidated when ${e.invalidatedBy.map((k) => INVALIDATION_TEXT[k]).join(', ')}.`
    : '';
  return { standIn, live, invalidates };
}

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
    case 'qualified':
      return { status: 'verified', text: 'Qualified', detail };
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

/** Slice 21 follow-up: where one pairing request stands, in plain words. */
export const PAIRING_STATE: Record<
  ChannelProviderPairing['state'],
  { status: string; text: string }
> = {
  pending: { status: 'pending', text: 'Waiting for the code' },
  claimed: { status: 'pending', text: 'Waiting for approval' },
  confirmed: { status: 'succeeded', text: 'Approved' },
  rejected: { status: 'failed', text: 'Rejected' },
  superseded: { status: 'cancelled', text: 'Replaced by a newer code' },
  expired: { status: 'cancelled', text: 'Expired' },
};

/** Who and where a claim or binding names, by the provider's own IDs. */
export function identityText(x: {
  actorId: string | null;
  conversationId: string | null;
  display: string | null;
}): string {
  const who = x.display ?? x.actorId ?? 'an unnamed account';
  return `${who} in conversation ${x.conversationId ?? 'unknown'}`;
}

/**
 * Why an open claim of yours shows no approve action: the account behind it is no longer
 * verified. (A changed account version is refused on approval; the reloaded page shows the new
 * review.)
 */
export function approvalBlocker(r: ChannelProviderPairing): string | null {
  if (!r.requester.isYou || r.state !== 'claimed' || r.approval) return null;
  return r.account.status !== 'verified'
    ? 'The provider account is no longer verified, so this conversation cannot be approved. Start a new code once an owner or admin has checked the account again.'
    : null;
}

export function testText(t: ChannelAdapterTest): string {
  const scope =
    t.evidenceScope === 'loopback_stand_in'
      ? ' This was a local test stand-in, so it does not qualify the provider.'
      : '';
  return OUTCOME_TEXT[t.outcome] + scope;
}
