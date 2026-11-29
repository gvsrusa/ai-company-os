'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import type { SpendReconciliationPreview } from '@aicos/contracts';
import type { z } from 'zod';
import type { FormState } from '@/server/forms';
import { Button } from '@/components/ui/button';
import { FormError } from '@/components/fields';
import { useCloseOverlay } from '@/components/overlay';
import { usd, when } from '@/components/chrome';
import { previewReconciliationAction, reconcileHoldAction } from '../../operations/actions';

type Preview = z.infer<typeof SpendReconciliationPreview>;
type Check =
  { state: 'loading' } | { state: 'done'; preview: Preview } | { state: 'failed'; error: string };

const n = (v: number) => v.toLocaleString('en-US');
const signed = (micros: number) => (micros >= 0 ? `+${usd(micros)}` : `−${usd(-micros)}`);

/**
 * Reconcile one ambiguous hold (ADR-0083): opening the dialog reads the provider's own usage
 * record of the call's answer and shows the endpoint it came from, the usage, the tariff frozen
 * when the call was authorized and what the settlement does to available spend. Only then can
 * the owner or admin confirm. Without a matching record the hold stays in full and says why.
 * Provider text is shown as plain text only.
 */
export function ReconcileHoldForm({
  tenantId,
  projectId,
  reservationId,
}: {
  tenantId: string;
  projectId: string;
  reservationId: string;
}) {
  const close = useCloseOverlay();
  const [state, formAction] = useActionState(
    reconcileHoldAction.bind(null, tenantId, projectId, reservationId),
    {} as FormState,
  );
  const [check, setCheck] = useState<Check>({ state: 'loading' });
  useEffect(() => {
    let live = true;
    previewReconciliationAction(tenantId, projectId, reservationId).then(
      (r) =>
        live &&
        setCheck(
          r.ok ? { state: 'done', preview: r.preview } : { state: 'failed', error: r.error },
        ),
      () =>
        live && setCheck({ state: 'failed', error: 'The provider record could not be checked.' }),
    );
    return () => {
      live = false;
    };
  }, [tenantId, projectId, reservationId]);
  const p = check.state === 'done' ? check.preview : null;
  const matched = p?.matched === true && !state.done;
  return (
    <form action={formAction} className="stack" noValidate>
      <FormError message={state.error} />
      {state.done && (
        <p className="notice ok m-0" role="status">
          {state.done}
        </p>
      )}
      {p?.usage && (
        <input type="hidden" name="providerResponseId" value={p.usage.providerResponseId} />
      )}
      <div role="status" aria-live="polite" className="grid gap-3">
        {check.state === 'loading' && (
          <p className="m-0 text-muted-foreground">Reading the provider’s usage record…</p>
        )}
        {check.state === 'failed' && <p className="m-0 text-destructive">{check.error}</p>}
        {p && !p.matched && p.unmatched && (
          <div className="notice m-0">
            <p className="m-0 font-semibold">This hold cannot be reconciled</p>
            <p className="m-0 mt-1">{p.unmatched.message}</p>
          </div>
        )}
        {p && <Details preview={p} />}
      </div>
      <Actions close={close} disabled={!matched} done={Boolean(state.done)} />
    </form>
  );
}

function Details({ preview: p }: { preview: Preview }) {
  const t = p.tariff;
  return (
    <dl className="kv">
      <dt>Model</dt>
      <dd>
        <code className="break-all">{p.route}</code>
      </dd>
      <dt>Endpoint</dt>
      <dd>
        {p.endpoint ? (
          <>
            <code className="break-all">{p.endpoint.baseUrl}</code>{' '}
            <span className="text-muted-foreground">version {p.endpoint.version}</span>
          </>
        ) : (
          <span className="text-muted-foreground">Not the one the call was authorized on</span>
        )}
      </dd>
      <dt>Provider response</dt>
      <dd>
        {p.providerResponseId ? (
          <code className="break-all">{p.providerResponseId}</code>
        ) : (
          <span className="text-muted-foreground">None arrived</span>
        )}
      </dd>
      {p.usage && (
        <>
          <dt>Provider usage</dt>
          <dd className="tabular-nums">
            {n(p.usage.promptTokens)} prompt, {n(p.usage.completionTokens)} completion tokens
            <span className="block text-[13px] text-muted-foreground">
              <code className="break-all">{p.usage.providerModel}</code>
              {p.usage.createdAt ? ` · ${when(p.usage.createdAt)}` : ''}
            </span>
          </dd>
        </>
      )}
      <dt>Frozen tariff</dt>
      <dd className="tabular-nums">
        {usd(t.promptPer1kMicros)} prompt, {usd(t.completionPer1kMicros)} completion per 1k tokens
        {t.promptTokenBound !== null && t.outputTokenBound !== null && (
          <span className="block text-[13px] text-muted-foreground">
            Authorized for up to {n(t.promptTokenBound)} prompt and {n(t.outputTokenBound)} output
            tokens
          </span>
        )}
      </dd>
      <dt>Held</dt>
      <dd className="tabular-nums">{usd(p.reservedMicros)}</dd>
      {p.settlement && (
        <>
          <dt>Charged</dt>
          <dd className="tabular-nums">
            {usd(p.settlement.settledMicros)}
            {p.settlement.exceededBound && (
              <span className="block text-[13px] text-warning">
                Usage exceeded the authorized bound: it is charged in full and this route is
                disabled for capped work until its endpoint changes.
              </span>
            )}
          </dd>
          <dt>Available</dt>
          <dd className="tabular-nums">
            {p.available ? (
              <>
                {usd(p.available.beforeMicros)} → {usd(p.available.afterMicros)}{' '}
                <span className="text-muted-foreground">of {usd(p.available.limitMicros)}</span>
              </>
            ) : (
              <>
                {signed(p.settlement.availableChangeMicros)}{' '}
                <span className="text-muted-foreground">(no limit binds {p.month})</span>
              </>
            )}
          </dd>
        </>
      )}
      <dt>Counts in</dt>
      <dd className="tabular-nums">{p.month} (UTC month the call was authorized)</dd>
    </dl>
  );
}

function Actions({
  close,
  disabled,
  done,
}: {
  close: (() => void) | null;
  disabled: boolean;
  done: boolean;
}) {
  const { pending } = useFormStatus();
  const off = disabled || pending;
  return (
    <div className="sticky -bottom-4 z-10 -mx-4 -mb-4 flex flex-wrap justify-end gap-2 border-t bg-popover px-4 py-3">
      {close && (
        <Button type="button" size="lg" variant="outline" onClick={close}>
          {done ? 'Close' : 'Cancel'}
        </Button>
      )}
      {!done && (
        <Button type="submit" size="lg" disabled={off} aria-disabled={off}>
          {pending ? 'Settling…' : 'Settle from provider usage'}
        </Button>
      )}
    </div>
  );
}
