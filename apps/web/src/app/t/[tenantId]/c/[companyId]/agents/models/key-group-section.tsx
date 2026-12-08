import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { ModelKeyGroupItem } from '@aicos/contracts';
import { Mono, Section } from '@/components/bits';
import { when } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import {
  healthText,
  modelFacts,
  STORAGE_WORD,
  totals,
  totalText,
  type ChatKind,
} from './key-groups';
import { runKeyBatchAction, saveKeyGroupAction } from './key-group-actions';

const KIND_LABEL: Record<ChatKind, string> = {
  testOne: 'Test one reference',
  testAll: 'Test every enabled reference',
  rotate: 'One rotating call',
};
const KIND_HELP: Record<ChatKind, string> = {
  testOne: 'Sends one bounded check with the chosen reference.',
  testAll:
    'Sends one bounded check with each enabled reference not in a backoff, at most two at a time.',
  rotate:
    'Makes one bounded call, trying references in order. It moves to the next reference only after a definitive rejection that precedes billing (refused credential, model not entitled, rate limit); any other outcome stops it, and an unknown outcome is never sent again.',
};

function Terms({ item }: { item: ModelKeyGroupItem }) {
  return (
    <dl className="m-0 mb-3 grid gap-1 text-[13px]">
      <div>
        <dt className="inline font-medium">Destination: </dt>
        <dd className="inline font-mono text-[12.5px] break-all">
          {item.quote.destination ?? 'none the worker may call'}
        </dd>
      </div>
      <div>
        <dt className="inline font-medium">From: </dt>
        <dd className="inline">Platform worker</dd>
      </div>
      <div>
        <dt className="inline font-medium">Storage: </dt>
        <dd className="inline">{STORAGE_WORD[item.quote.storage]}</dd>
      </div>
      <div>
        <dt className="inline font-medium">Concurrency: </dt>
        <dd className="inline">At most {item.quote.maxConcurrency} checks in flight</dd>
      </div>
    </dl>
  );
}

function Check({
  tenantId,
  companyId,
  item,
  kind,
  policyVersion,
}: {
  tenantId: string;
  companyId: string;
  item: ModelKeyGroupItem;
  kind: ChatKind;
  policyVersion: number;
}) {
  const revision = item.group?.revision ?? 0;
  const byModel = totals(item, kind);
  const models = Object.keys(byModel);
  return (
    <FormOverlay
      kind="dialog"
      variant="outline"
      trigger={`${KIND_LABEL[kind]}…`}
      title={`${KIND_LABEL[kind]} on ${item.endpoint.alias}?`}
      description={`${KIND_HELP[kind]} A fixed check prompt is sent (no company content), to this endpoint only.`}
    >
      <Terms item={item} />
      {models.length === 0 ? (
        <p className="m-0">
          No model of this endpoint is allowed by the execution policy, so nothing can be checked.
        </p>
      ) : (
        <ActionForm
          id={`key-${kind}-${item.endpoint.id}`}
          action={runKeyBatchAction.bind(null, tenantId, companyId, item.endpoint.id, {
            kind,
            groupRevision: revision,
            endpointVersion: item.endpoint.version,
            policyVersion,
            totals: byModel,
          })}
          idempotencyKey={randomUUID()}
          submit="Send"
          pending="Sending…"
          fields={[
            {
              kind: 'select',
              name: 'model',
              label: 'Named model (total maximum charge)',
              options: models.map((m) => ({
                value: m,
                label: `${m}: ${totalText(byModel[m] ?? 0)}`,
              })),
              defaultValue: models[0] ?? '',
            },
            ...(kind === 'testOne'
              ? [
                  {
                    kind: 'select' as const,
                    name: 'position',
                    label: 'Reference',
                    options: item.members.map((m) => ({
                      value: String(m.position),
                      label: `#${m.position} ${m.credentialRef}`,
                    })),
                    defaultValue: String(item.members[0]?.position ?? 1),
                  },
                ]
              : []),
          ]}
        />
      )}
    </FormOverlay>
  );
}

function Discover({
  tenantId,
  companyId,
  item,
  policyVersion,
}: {
  tenantId: string;
  companyId: string;
  item: ModelKeyGroupItem;
  policyVersion: number;
}) {
  const revision = item.group?.revision ?? 0;
  return (
    <FormOverlay
      kind="dialog"
      variant="outline"
      trigger="Discover models…"
      title={`List the models ${item.endpoint.alias} serves?`}
      description="Sends one listing request with the chosen reference (the first usable one by default). Listing models is not a model call and has no charge. A listed model is discovered only: declaring, qualifying and allowing it stay separate steps."
    >
      <Terms item={item} />
      <ActionForm
        id={`key-discover-${item.endpoint.id}`}
        action={runKeyBatchAction.bind(null, tenantId, companyId, item.endpoint.id, {
          kind: 'discover',
          groupRevision: revision,
          endpointVersion: item.endpoint.version,
          policyVersion,
          totals: {},
        })}
        idempotencyKey={randomUUID()}
        submit="Send one listing request"
        pending="Listing…"
        fields={[
          {
            kind: 'select',
            name: 'position',
            label: 'Reference',
            options: [
              { value: '', label: 'First usable reference' },
              ...item.members.map((m) => ({
                value: String(m.position),
                label: `#${m.position} ${m.credentialRef}`,
              })),
            ],
            defaultValue: '',
          },
        ]}
      />
    </FormOverlay>
  );
}

function EditReferences({
  tenantId,
  companyId,
  item,
}: {
  tenantId: string;
  companyId: string;
  item: ModelKeyGroupItem;
}) {
  const refs = item.group?.members ?? [];
  return (
    <FormOverlay
      kind="sheet"
      variant="outline"
      trigger={item.group ? 'Edit references…' : 'Add a key group…'}
      title={`Provider keys for ${item.endpoint.alias}`}
      description="Company vault references only (vault:NAME), one per line, tried top to bottom. Values never pass through this page: store them under Secrets first. Saving makes a new revision; a check reviewed against an earlier revision is refused."
    >
      <ActionForm
        id={`key-group-${item.endpoint.id}`}
        action={saveKeyGroupAction.bind(
          null,
          tenantId,
          companyId,
          item.endpoint.id,
          item.group?.revision ?? 0,
        )}
        submit="Save references"
        pending="Saving…"
        fields={[
          {
            kind: 'textarea',
            name: 'references',
            label: 'References in order',
            help: 'Reorder by moving lines; remove by deleting a line. At most 8.',
            required: true,
            code: true,
            maxLength: 600,
            defaultValue: refs.map((m) => m.credentialRef).join('\n'),
          },
          ...(refs.length > 0
            ? [
                {
                  kind: 'checkboxes' as const,
                  name: 'disabled',
                  label: 'Disabled (kept in order, never selected)',
                  options: refs.map((m) => ({ value: m.credentialRef, label: m.credentialRef })),
                  defaultValues: refs.filter((m) => !m.enabled).map((m) => m.credentialRef),
                },
              ]
            : []),
        ]}
      />
    </FormOverlay>
  );
}

/**
 * Cowork 08b: provider key groups. Per endpoint, the ordered references (never values), each
 * reference's state and latest health, discovery, and named models with discovered, declared,
 * qualified and eligible kept apart. Every check names its destination, storage, location,
 * concurrency and total maximum before anything is sent.
 */
export function KeyGroupSection({
  tenantId,
  companyId,
  items,
  policyVersion,
  manage,
  routeHref,
}: {
  tenantId: string;
  companyId: string;
  items: ModelKeyGroupItem[] | null;
  policyVersion: number;
  manage: boolean;
  routeHref: (route: string) => string;
}) {
  if (items === null)
    return (
      <Section id="keys-h" title="Provider keys">
        <p className="notice error" role="alert">
          Key groups could not be read, so no reference is shown as healthy. Reload to try again.
        </p>
      </Section>
    );
  return (
    <Section id="keys-h" title="Provider keys" count={items.length}>
      {items.length === 0 ? (
        <p className="m-0 py-3 text-muted-foreground">
          No endpoints. Add an OpenAI-compatible endpoint before adding provider keys.
        </p>
      ) : (
        <ul className="m-0 list-none p-0">
          {items.map((item) => (
            <li key={item.endpoint.id} className="grid gap-2 border-b py-3 last:border-b-0">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 text-[13px]">
                  <p className="m-0 font-medium">
                    <Mono>{item.endpoint.alias}</Mono>{' '}
                    <span className="font-normal text-muted-foreground">
                      endpoint version {item.endpoint.version}
                      {item.group ? `, key group revision ${item.group.revision}` : ''}
                    </span>
                  </p>
                  <span className="block font-mono text-[12.5px] break-all">
                    {item.endpoint.destination ?? 'Destination the worker may not call'}
                  </span>
                  <span className="block text-muted-foreground">
                    {STORAGE_WORD[item.endpoint.storage]}.{' '}
                    {item.group
                      ? 'Calls use the key group below.'
                      : `No key group: calls use ${item.endpoint.legacyCredentialRef ?? 'no credential'}.`}
                  </span>
                </div>
                {manage && (
                  <div className="flex flex-wrap gap-2">
                    <EditReferences tenantId={tenantId} companyId={companyId} item={item} />
                    {item.group && !item.inFlight && (
                      <>
                        <Discover
                          tenantId={tenantId}
                          companyId={companyId}
                          item={item}
                          policyVersion={policyVersion}
                        />
                        {(['testOne', 'testAll', 'rotate'] as const).map((k) => (
                          <Check
                            key={k}
                            tenantId={tenantId}
                            companyId={companyId}
                            item={item}
                            kind={k}
                            policyVersion={policyVersion}
                          />
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>
              {item.inFlight && (
                <p className="notice m-0" role="status">
                  A check of this key group is in progress. Reload to see its result.
                </p>
              )}
              {item.members.length > 0 && (
                <ol
                  className="m-0 grid list-none gap-1 p-0 text-[13px]"
                  aria-label="References in order"
                >
                  {item.members.map((m) => (
                    <li key={m.position} className="break-words">
                      <span className="font-medium">#{m.position}</span>{' '}
                      <Mono>{m.credentialRef}</Mono>
                      {m.reference.revision ? ` (revision ${m.reference.revision})` : ''}
                      {m.enabled ? '' : ', disabled'}
                      {m.selection.excludedBy === 'rate_limit_backoff' ? ', in backoff' : ''}
                      <span className="block text-muted-foreground">
                        {healthText(m)}
                        {m.health.latest?.finishedAt ? ` ${when(m.health.latest.finishedAt)}.` : ''}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {item.discovery && (
                <p className="m-0 text-[13px] text-muted-foreground">
                  Last discovery{' '}
                  {when(item.discovery.attempt.finishedAt ?? item.discovery.attempt.claimedAt)} with{' '}
                  {item.discovery.attempt.credentialRef}:{' '}
                  {item.discovery.attempt.observedModels?.length ?? 0} models.
                  {item.discovery.staleReason
                    ? ` No longer current: ${item.discovery.staleReason}`
                    : ''}
                </p>
              )}
              {item.models.length > 0 && (
                <details className="text-[13px]">
                  <summary className="cursor-pointer">Named models ({item.models.length})</summary>
                  <ul className="m-0 mt-1 list-none p-0">
                    {item.models.map((m) => (
                      <li key={m.model} className="border-b py-1.5 break-words last:border-b-0">
                        <Link className="font-mono text-[12.5px]" href={routeHref(m.route)}>
                          {m.model}
                        </Link>{' '}
                        <span className="text-muted-foreground">{modelFacts(m)}.</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {item.recentBatches.length > 0 && (
                <details className="text-[13px]">
                  <summary className="cursor-pointer">
                    Recent checks ({item.recentBatches.length})
                  </summary>
                  <ul className="m-0 mt-1 list-none p-0">
                    {item.recentBatches.map((b) => (
                      <li key={b.id} className="border-b py-1.5 break-words last:border-b-0">
                        {when(b.createdAt)}: {b.kind}
                        {b.route ? ` of ${b.route}` : ''} —{' '}
                        {b.result ??
                          (b.pending === 'interrupted'
                            ? 'interrupted (outcome unknown, charge awaiting reconciliation)'
                            : 'in progress')}
                        . Approved up to {b.approvedTotalMicros} µ$. Evidence{' '}
                        <Mono>{b.evidenceRef}</Mono>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
