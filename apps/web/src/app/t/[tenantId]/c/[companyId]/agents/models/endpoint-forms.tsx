import { randomUUID } from 'node:crypto';
import type { ModelEndpoint } from '@aicos/contracts';
import type { z } from 'zod';
import { Pencil, Plus } from 'lucide-react';
import { usd } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import { ActionForm, type FieldSpec } from '@/components/action-form';
import { addEndpointAction, editEndpointAction } from './actions';

/**
 * The existing endpoint form (alias, base URL, credential reference, integer micro-dollar prices,
 * stored completions), with one addition for Cowork 07a: turning on stored completions needs an
 * explicit retention consent, checked again on the server. The key itself is never entered here:
 * only a reference to a vault: secret or an env: name.
 */
const URL_HELP =
  'https, or http on this machine (127.0.0.1, localhost), e.g. http://127.0.0.1:11434/v1. The deployment may disable loopback endpoints.';
const CREDENTIAL_HELP =
  'Optional. vault:NAME for a secret on the Secrets page, or env:NAME in this organization’s namespace. Never the key itself; the key is never shown here or anywhere.';
const STORE_HELP =
  'Sends store: true with every call, so the provider keeps the prompt and the completion under its own retention terms. A call whose usage did not arrive can then be settled from the stored record.';
const CONSENT_LABEL =
  'I accept that the provider keeps prompts and completions under its own retention terms';
const CONSENT_HELP =
  'Needed to turn storage on, to change the base URL while it is on, and once for storage turned on before this acknowledgement was recorded. It is recorded with your name, this base URL and the version you reviewed.';

const priceFields = (prompt = 0, completion = 0): FieldSpec[] => [
  {
    kind: 'number',
    name: 'pricePer1kPromptMicros',
    label: 'Prompt price per 1k tokens (micro-dollars)',
    help: `Now ${usd(prompt)}. 1,000,000 = $1; 0 for a free or local model.`,
    min: 0,
    max: 1_000_000_000,
    defaultValue: prompt,
  },
  {
    kind: 'number',
    name: 'pricePer1kCompletionMicros',
    label: 'Completion price per 1k tokens (micro-dollars)',
    help: `Now ${usd(completion)}. 1,000,000 = $1.`,
    min: 0,
    max: 1_000_000_000,
    defaultValue: completion,
  },
];

export function AddEndpoint({ tenantId, companyId }: { tenantId: string; companyId: string }) {
  return (
    <FormOverlay
      kind="sheet"
      size="lg"
      trigger={
        <>
          <Plus aria-hidden="true" />
          Add endpoint
        </>
      }
      title="Add endpoint"
      description="Routes on this endpoint stay unusable until the execution policy allows them. Saving checks nothing: verify a route afterwards."
    >
      <ActionForm
        id="models-endpoint"
        action={addEndpointAction.bind(null, tenantId, companyId)}
        idempotencyKey={randomUUID()}
        submit="Add endpoint"
        pending="Adding…"
        fields={[
          {
            kind: 'text',
            name: 'alias',
            label: 'Alias',
            help: 'Lowercase letters, digits and dashes. Routes read openai-compatible:<alias>:<model>.',
            required: true,
            pattern: '[a-z0-9][a-z0-9\\-]{1,39}',
            maxLength: 40,
          },
          {
            kind: 'text',
            name: 'baseUrl',
            label: 'Base URL',
            help: URL_HELP,
            required: true,
            maxLength: 500,
          },
          {
            kind: 'text',
            name: 'credentialRef',
            label: 'API key reference',
            help: CREDENTIAL_HELP,
            maxLength: 70,
          },
          ...priceFields(),
          {
            kind: 'checkbox',
            name: 'storeCompletions',
            label: 'Ask the provider to store completions (receipts)',
            help: STORE_HELP,
          },
          { kind: 'checkbox', name: 'storeConsent', label: CONSENT_LABEL },
        ]}
      />
    </FormOverlay>
  );
}

export function EditEndpoint({
  tenantId,
  companyId,
  endpoint: e,
}: {
  tenantId: string;
  companyId: string;
  endpoint: z.infer<typeof ModelEndpoint>;
}) {
  return (
    <FormOverlay
      kind="sheet"
      size="sm"
      trigger={
        <>
          <Pencil aria-hidden="true" />
          <span>
            Edit <span className="sr-only">endpoint {e.alias}</span>
          </span>
        </>
      }
      title={`Edit endpoint ${e.alias}`}
      description={`Version ${e.version}. A change makes a new version; earlier checks of its routes stop counting as verified.`}
    >
      <ActionForm
        id={`models-endpoint-${e.id}`}
        action={editEndpointAction.bind(
          null,
          tenantId,
          companyId,
          e.id,
          e.version,
          e.storeCompletions,
        )}
        submit={`Save ${e.alias}`}
        pending="Saving…"
        fields={[
          {
            kind: 'text',
            name: 'baseUrl',
            label: 'Base URL',
            help: URL_HELP,
            required: true,
            maxLength: 500,
            defaultValue: e.baseUrl,
          },
          {
            kind: 'text',
            name: 'credentialRef',
            label: 'API key reference',
            help: `${CREDENTIAL_HELP} To replace the key itself, set a new value for the secret on the Secrets page.`,
            maxLength: 70,
            defaultValue: e.credentialRef ?? '',
          },
          ...priceFields(e.pricePer1kPromptMicros, e.pricePer1kCompletionMicros),
          {
            kind: 'checkbox',
            name: 'storeCompletions',
            label: 'Ask the provider to store completions (receipts)',
            help: STORE_HELP,
            defaultChecked: e.storeCompletions,
          },
          { kind: 'checkbox', name: 'storeConsent', label: CONSENT_LABEL, help: CONSENT_HELP },
        ]}
      />
    </FormOverlay>
  );
}
