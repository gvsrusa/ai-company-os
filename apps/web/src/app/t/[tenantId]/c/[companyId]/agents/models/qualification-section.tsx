import { randomUUID } from 'node:crypto';
import { CircleCheck, CircleDashed, History, Lock, TriangleAlert } from 'lucide-react';
import type { ModelCapability, ModelCapabilityOperation } from '@aicos/contracts';
import { Mono, Section, Strip } from '@/components/bits';
import { when } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import {
  costText,
  declarationText,
  factsText,
  micros,
  OPERATION_LABEL,
  outcomeText,
  reasoningChoices,
  STATE_WORD,
  stateOf,
  type OperationState,
} from './qualification';
import { declareCapabilityAction, qualifyAction } from './qualification-actions';

const ICON: Record<OperationState, typeof CircleCheck> = {
  eligible: CircleCheck,
  qualified: Lock,
  stale: TriangleAlert,
  notYetQualified: CircleDashed,
};
const TONE: Record<OperationState, string> = {
  eligible: 'text-success',
  qualified: 'text-foreground',
  stale: 'text-destructive',
  notYetQualified: 'text-muted-foreground',
};

function State({ op }: { op: ModelCapabilityOperation }) {
  const s = stateOf(op);
  const Icon = ICON[s];
  return (
    <span className={`inline-flex items-center gap-1.5 text-[13px] font-medium ${TONE[s]}`}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      {STATE_WORD[s]}
    </span>
  );
}

function Qualify({
  tenantId,
  companyId,
  c,
  op,
}: {
  tenantId: string;
  companyId: string;
  c: ModelCapability;
  op: ModelCapabilityOperation;
}) {
  const label = OPERATION_LABEL[op.operation];
  const max = op.quote.maxChargeMicros;
  const reasoning = reasoningChoices(c, op);
  return (
    <FormOverlay
      kind="dialog"
      variant="outline"
      trigger={`Qualify ${label.toLowerCase()}…`}
      title={`Qualify ${label.toLowerCase()} on ${c.route}?`}
      description="Sends at most one bounded request with a fixed check prompt (no company content), from the platform worker, to this route only. It never falls back to another route."
    >
      <dl className="m-0 mb-3 grid gap-1 text-[13px]">
        <div>
          <dt className="inline font-medium">Destination: </dt>
          <dd className="inline font-mono text-[12.5px] break-all">
            {op.quote.destination ?? 'none the worker may call'}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">From: </dt>
          <dd className="inline">Platform worker</dd>
        </div>
        <div>
          <dt className="inline font-medium">Maximum charge: </dt>
          <dd className="inline">
            {max === null
              ? 'Unknown: no price applies'
              : max === 0
                ? 'None (free or local)'
                : micros(max)}
            {`, at most ${op.quote.requestsAtMost} request and ${op.quote.outputTokenBound} output tokens.`}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Retention: </dt>
          <dd className="inline">
            {c.endpoint?.retention === 'acknowledged'
              ? 'Stored by the provider (acknowledged for this destination)'
              : 'Not stored'}
          </dd>
        </div>
      </dl>
      <ActionForm
        id={`qualify-${c.route}-${op.operation}`}
        action={qualifyAction.bind(null, tenantId, companyId, {
          route: c.route,
          operation: op.operation,
          declarationRevision: c.declaration?.revision ?? null,
          endpointVersion: c.endpoint?.version ?? null,
          policyVersion: c.policy.policyVersion,
          maxChargeMicros: max ?? 0,
        })}
        idempotencyKey={randomUUID()}
        submit={max ? `Send one request (up to ${micros(max)})` : 'Send one request'}
        pending="Qualifying…"
        fields={
          reasoning.length > 0
            ? [
                {
                  kind: 'select',
                  name: 'reasoning',
                  label: 'Reasoning value to observe',
                  options: [
                    { value: '', label: 'None' },
                    ...reasoning.map((r) => ({ value: r, label: r })),
                  ],
                  defaultValue: '',
                },
              ]
            : []
        }
      />
    </FormOverlay>
  );
}

function Declare({
  tenantId,
  companyId,
  c,
}: {
  tenantId: string;
  companyId: string;
  c: ModelCapability;
}) {
  const d = c.declaration;
  const mode =
    d?.reasoningLevels === null || !d
      ? 'unknown'
      : d.reasoningLevels.length === 0
        ? 'none'
        : 'declared';
  return (
    <FormOverlay
      kind="sheet"
      variant="outline"
      trigger={d ? 'Edit declaration…' : 'Declare capabilities…'}
      title={`Declare what ${c.model || c.route} accepts`}
      description="A declaration is what the model is said to accept. It proves nothing: each operation still needs its own qualification, and a new revision makes earlier qualifications no longer count."
    >
      <ActionForm
        id={`declare-${c.route}`}
        action={declareCapabilityAction.bind(null, tenantId, companyId, c.route, d?.revision ?? 0)}
        submit="Save declaration"
        pending="Saving…"
        fields={[
          {
            kind: 'checkboxes',
            name: 'inputModalities',
            label: 'Input besides text',
            options: [
              { value: 'image', label: 'Images' },
              { value: 'audio', label: 'Audio' },
            ],
            defaultValues: d?.inputModalities.filter((m) => m !== 'text') ?? [],
          },
          {
            kind: 'select',
            name: 'reasoningMode',
            label: 'Reasoning control',
            options: [
              { value: 'unknown', label: 'Unknown' },
              { value: 'none', label: 'The model has none' },
              { value: 'declared', label: 'The values below' },
            ],
            defaultValue: mode,
          },
          {
            kind: 'checkboxes',
            name: 'reasoningLevels',
            label: 'Reasoning values',
            options: [
              { value: 'low', label: 'Low' },
              { value: 'medium', label: 'Medium' },
              { value: 'high', label: 'High' },
            ],
            defaultValues: d?.reasoningLevels ?? [],
          },
          {
            kind: 'number',
            name: 'contextLimitTokens',
            label: 'Context limit (tokens)',
            help: '0 when unknown. Shown as declared, never as observed.',
            min: 0,
            max: 10_000_000,
            defaultValue: d?.contextLimit.state === 'declared' ? d.contextLimit.tokens : 0,
          },
        ]}
      />
    </FormOverlay>
  );
}

/**
 * Cowork 08: capabilities and qualification of the selected route. The four facts stay separate;
 * every operation shows its own last check, location, destination, cost and evidence, and the
 * qualify dialog names the destination and maximum charge before anything is sent.
 */
export function QualificationSection({
  tenantId,
  companyId,
  capability: c,
  manage,
  state,
}: {
  tenantId: string;
  companyId: string;
  capability: ModelCapability | undefined;
  manage: boolean;
  state: 'ok' | 'error';
}) {
  if (state === 'error')
    return (
      <Section id="capability-h" title="Capabilities and qualification">
        <p className="notice error" role="alert">
          Capabilities could not be read, so no operation is shown as qualified. Reload to try
          again.
        </p>
      </Section>
    );
  if (!c)
    return (
      <Section id="capability-h" title="Capabilities and qualification">
        <p className="m-0 py-3 text-muted-foreground">
          Not yet qualified. Nothing is known about this route’s capabilities.
        </p>
      </Section>
    );
  const facts = factsText(c);
  return (
    <Section
      id="capability-h"
      title="Capabilities and qualification"
      action={manage ? <Declare tenantId={tenantId} companyId={companyId} c={c} /> : undefined}
    >
      <Strip
        label="Capability facts"
        bays={[
          { label: 'Configured', value: facts.configured },
          { label: 'Reachable', value: facts.reachable },
          { label: 'Qualified', value: facts.qualified },
          { label: 'Eligible', value: facts.eligible },
          {
            label: 'Adapter',
            value: c.family ? (
              <>
                <Mono>{c.family.adapterVersion}</Mono> ({c.family.protocol})
              </>
            ) : (
              'No adapter in this build: tracked separately, not yet qualified'
            ),
          },
        ]}
      />
      <p className="mt-2 mb-0 text-[13px] break-words text-muted-foreground">
        {declarationText(c.declaration)}
      </p>
      <ul className="m-0 mt-2 list-none p-0">
        {c.operations.map((op) => {
          const o = op.latest;
          return (
            <li
              key={op.operation}
              className="grid gap-1 border-b py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
            >
              <div className="grid min-w-0 gap-0.5 text-[13px]">
                <p className="m-0 font-medium">
                  {OPERATION_LABEL[op.operation]} <State op={op} />
                </p>
                {o ? (
                  <>
                    <span className="break-words">{outcomeText(o)}</span>
                    <span className="text-muted-foreground">
                      {when(o.observedAt)} from the platform worker to{' '}
                      <span className="font-mono text-[12.5px] break-all">
                        {o.destination ?? 'no destination'}
                      </span>
                      . {costText(o)}
                      {o.usage
                        ? ` Usage: ${o.usage.promptTokens} prompt, ${o.usage.completionTokens} completion tokens.`
                        : ''}
                    </span>
                    <span className="text-muted-foreground">
                      Evidence <Mono>{o.evidenceRef}</Mono>
                      {op.staleReason ? `. No longer counts: ${op.staleReason}` : ''}
                    </span>
                  </>
                ) : (
                  <span className="text-muted-foreground">
                    Never checked for this configuration.
                  </span>
                )}
                {!op.eligible && op.eligibilityReason && o && (
                  <span className="text-muted-foreground">{op.eligibilityReason}</span>
                )}
              </div>
              {manage && op.sendable && (
                <Qualify tenantId={tenantId} companyId={companyId} c={c} op={op} />
              )}
              {manage && !op.sendable && (
                <span className="text-[13px] text-muted-foreground">No adapter sends this yet</span>
              )}
            </li>
          );
        })}
      </ul>
      {c.history.length > 0 && (
        <details className="mt-2 text-[13px]">
          <summary className="cursor-pointer">
            <History aria-hidden="true" className="mr-1 inline size-3.5" />
            Earlier checks ({c.history.length})
          </summary>
          <ul className="m-0 mt-1 list-none p-0">
            {c.history.map((h) => (
              <li key={h.id} className="border-b py-1.5 break-words last:border-b-0">
                {when(h.observedAt)}: {OPERATION_LABEL[h.operation]}
                {h.location.kind === 'workerPool' ? ' (worker pool)' : ''} — {outcomeText(h)}{' '}
                <span className="text-muted-foreground">{costText(h)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Section>
  );
}
