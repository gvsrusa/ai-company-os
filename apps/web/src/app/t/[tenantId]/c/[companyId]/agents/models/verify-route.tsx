'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { CircleCheck, CircleSlash, Lock, TriangleAlert, X } from 'lucide-react';
import type { ModelRouteVerificationResult } from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { when } from '@/components/chrome';
import { OUTCOME_WORD, outcomeText } from './model';
import { verifyRouteAction, type VerifyState } from './actions';

/** The outcome of one check as a word with its icon (never colour alone), then what it found. */
export function Outcome({ r }: { r: ModelRouteVerificationResult }) {
  const s = r.outcome.status;
  const Icon =
    s === 'observed'
      ? CircleCheck
      : s === 'policyDenied'
        ? Lock
        : s === 'unsupported' || s === 'authRequired'
          ? TriangleAlert
          : s === 'unavailable'
            ? CircleSlash
            : X;
  const tone =
    s === 'observed'
      ? 'text-success'
      : s === 'unavailable'
        ? 'text-muted-foreground'
        : 'text-destructive';
  return (
    <span className="grid gap-0.5">
      <span className={`inline-flex items-center gap-1.5 font-medium ${tone}`}>
        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
        {OUTCOME_WORD[s]}
      </span>
      <span className="text-[13px] text-muted-foreground">
        {outcomeText(r.outcome)} Checked {when(r.checkedAt)}
        {r.requestsSent === 0 ? '; nothing was sent.' : '.'}
      </span>
    </span>
  );
}

function Submit({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="lg" variant="outline" disabled={pending} aria-disabled={pending}>
      {pending ? 'Checking…' : label}
    </Button>
  );
}

/**
 * "Verify route" for one employee: sends the versions on screen and shows the receipt inline.
 * A changed version checks nothing and asks for a reload.
 */
export function VerifyRoute({
  tenantId,
  companyId,
  reviewed,
  label,
}: {
  tenantId: string;
  companyId: string;
  reviewed: {
    agentId: string;
    agentVersion: number;
    route: string;
    policyVersion: number;
    endpointVersion: number | null;
  };
  label: string;
}) {
  const [state, action] = useActionState<VerifyState, FormData>(
    verifyRouteAction.bind(null, tenantId, companyId, reviewed),
    {},
  );
  return (
    <form action={action} className="grid justify-items-start gap-2">
      <Submit label={label} />
      <div role="status" aria-live="polite" className="empty:hidden">
        {state.result ? <Outcome r={state.result} /> : null}
      </div>
      <div role="alert" className="empty:hidden">
        {state.error ? (
          <p className="notice error m-0">
            {state.error}
            {state.stale ? ' Reload the page to see the current versions.' : ''}
          </p>
        ) : null}
      </div>
    </form>
  );
}
