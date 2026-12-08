import {
  collectDiagnostics,
  type Diagnostic,
  type FeedbackDelivery,
  type FeedbackDeliveryAttempt,
  type FeedbackModule,
  type RedactionReason,
} from '@aicos/contracts';

/** Cowork 27 (ADR-0239): wording for the support report pages, kept testable. */

export const MODULE_TEXT: Record<FeedbackModule, string> = {
  cowork: 'Cowork',
  tasks: 'Tasks',
  runs: 'Runs',
  approvals: 'Approvals',
  knowledge: 'Knowledge',
  integrations: 'Integrations',
  channels: 'Channels',
  settings: 'Settings',
  other: 'Something else',
};

export const DIAGNOSTIC_TEXT: Record<Diagnostic['key'], string> = {
  error_code: 'Error code',
  http_status: 'HTTP status',
  build_id: 'Build',
  occurred_at: 'When it happened',
  route: 'Page (no record IDs)',
};

export const REASON_TEXT: Record<RedactionReason, string> = {
  credential_like: 'looked like a credential',
  identifier: 'contained a record identifier',
  private_path: 'contained a private file path',
  invalid_format: 'was not in the allowed format',
  stale_timestamp: 'was not a recent time',
  duplicate: 'was listed twice',
};

/** A delivery state as a status word (for StatusBadge) and its plain text. */
export function deliveryLabel(d: FeedbackDelivery): { status: string; text: string } {
  switch (d) {
    case 'draft':
      return { status: 'draft', text: 'Draft, not sent' };
    case 'pending':
      return { status: 'running', text: 'Sending' };
    case 'unknown':
      return { status: 'pending', text: 'Delivery unknown' };
    case 'rejected':
      return { status: 'rejected', text: 'Refused by support' };
    case 'not_sent':
      return { status: 'failed', text: 'Not sent' };
    case 'delivered':
      return { status: 'accepted', text: 'Delivered' };
    case 'discarded':
      return { status: 'archived', text: 'Discarded' };
  }
}

/** Why an attempt ended as it did, in one sentence. */
export function attemptText(a: FeedbackDeliveryAttempt): string {
  switch (a.state) {
    case 'delivered':
      return `Support accepted it with receipt ${a.acceptanceId}.`;
    case 'sending':
      return a.reconcilable
        ? 'The send was interrupted before its outcome was recorded. Check delivery to ask support.'
        : 'Sending now.';
    case 'unknown':
      return a.reason === 'acceptance_unconfirmed'
        ? 'Support answered, but without a signed acceptance, so delivery is not confirmed. Check delivery to ask support by its delivery key.'
        : 'No confirmed answer came back (a timeout or an error at support). It may or may not have arrived. Check delivery to ask support by its delivery key.';
    case 'rejected':
      return `Support refused it${a.providerStatus ? ` (HTTP ${a.providerStatus})` : ''}. Nothing was accepted; your report is kept.`;
    case 'not_sent':
      return 'The support destination could not be reached, so nothing was sent. Your report is kept.';
  }
}

/** Groups for the list beside the open report. */
export const GROUPS: [string, FeedbackDelivery[]][] = [
  ['Needs a check', ['unknown', 'pending']],
  ['Drafts', ['draft', 'rejected', 'not_sent']],
  ['Delivered', ['delivered']],
  ['Discarded', ['discarded']],
];

/** Diagnostics offered for a new report, from the failure view that linked here. */
export function prefill(sp: Record<string, string | undefined>): {
  module: FeedbackModule;
  diagnostics: Diagnostic[];
} {
  const modules = Object.keys(MODULE_TEXT) as FeedbackModule[];
  const chosen = modules.find((m) => m === sp.module) ?? 'other';
  const at = sp.at ? new Date(sp.at) : null;
  return {
    module: chosen,
    diagnostics: collectDiagnostics({
      errorCode: sp.code ?? null,
      httpStatus: sp.status ? Number(sp.status) : null,
      buildId: sp.build ?? null,
      occurredAt: at && !Number.isNaN(at.getTime()) ? at : null,
      routePattern: sp.from ?? null,
    }),
  };
}

/** A diagnostic as a checkbox value and back (the value is JSON, so any text survives). */
export const diagnosticValue = (d: Diagnostic) => JSON.stringify([d.key, d.value]);
export function parseDiagnostics(values: string[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const v of values) {
    try {
      const [key, value] = JSON.parse(v) as [Diagnostic['key'], string];
      if (typeof key === 'string' && typeof value === 'string') out.push({ key, value });
    } catch {
      // A value the form never produced is dropped; the API validates the rest.
    }
  }
  return out;
}

/** The payload as support receives it, minus the screenshot bytes (shown as the image). */
export function payloadText(p: {
  module: string;
  description: string | null;
  contact: string | null;
  diagnostics: Diagnostic[];
  screenshot: { contentType: string; size: number; sha256: string } | null;
}): string {
  return JSON.stringify(
    {
      format: 'aicos-support-report-v1',
      module: p.module,
      description: p.description,
      contact: p.contact,
      diagnostics: p.diagnostics,
      screenshot: p.screenshot && { ...p.screenshot, dataBase64: '(the image shown below)' },
    },
    null,
    2,
  );
}

export const kib = (n: number) => `${Math.max(1, Math.round(n / 1024))} KiB`;
