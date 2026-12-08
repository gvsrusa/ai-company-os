'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  CompanyAdmission,
  CompanyAdmissionLimits,
  CompanyMonitor,
  ProjectSpendLimit,
  ProjectSpendTarget,
  SpendReconciliation,
  SpendReconciliationPreview,
} from '@aicos/contracts';
import type { z } from 'zod';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { parseUsd } from './spend';

/** Sets, changes or clears a project's advisory monthly spend target (ADR-0051). */
export async function setSpendTargetAction(
  tenantId: string,
  projectId: string,
  projectName: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const raw = text(fd, 'monthlyTarget');
  const micros = parseUsd(raw);
  if (micros === undefined)
    return {
      fieldErrors: {
        monthlyTarget:
          'Enter an amount in US dollars, for example 250 or 99.50, or leave it empty.',
      },
      values: { monthlyTarget: raw },
      nextKey: randomUUID(),
    };
  const r = await api(
    ProjectSpendTarget,
    `/v1/projects/${encodeURIComponent(projectId)}/spend-target`,
    {
      method: 'PUT',
      body: { monthlyTargetMicros: micros },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, { monthlyTarget: raw });
  revalidatePath(`/t/${tenantId}/operations`);
  return {
    nextKey: randomUUID(),
    done:
      micros === null
        ? `Removed the monthly target of ${projectName}.`
        : `Saved the monthly target of ${projectName}.`,
  };
}

/**
 * Sets, changes or clears a project's hard monthly model-spend limit (ADR-0069). A new limit may
 * start next month when this month's history cannot be fully accounted for; the answer says so.
 */
export async function setSpendLimitAction(
  tenantId: string,
  projectId: string,
  projectName: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const raw = text(fd, 'hardLimit');
  const micros = parseUsd(raw);
  if (micros === undefined)
    return {
      fieldErrors: {
        hardLimit: 'Enter an amount in US dollars, for example 50 or 12.50, or leave it empty.',
      },
      values: { hardLimit: raw },
      nextKey: randomUUID(),
    };
  const r = await api(
    ProjectSpendLimit,
    `/v1/projects/${encodeURIComponent(projectId)}/spend-limit`,
    {
      method: 'PUT',
      body: { limitMicros: micros },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, { hardLimit: raw });
  revalidatePath(`/t/${tenantId}/operations`);
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  return {
    nextKey: randomUUID(),
    done:
      micros === null
        ? `Removed the hard spend limit of ${projectName}.`
        : r.data.deferral
          ? `Saved the hard spend limit of ${projectName}. ${r.data.deferral.message}`
          : `Saved the hard spend limit of ${projectName}; it applies now.`,
  };
}

/**
 * What settling an ambiguous hold would do, from the provider's usage record of the call's
 * answer, or why none matches (ADR-0083). Read when the Reconcile dialog opens.
 */
export async function previewReconciliationAction(
  tenantId: string,
  projectId: string,
  reservationId: string,
): Promise<
  { ok: true; preview: z.infer<typeof SpendReconciliationPreview> } | { ok: false; error: string }
> {
  const r = await api(
    SpendReconciliationPreview,
    `/v1/projects/${encodeURIComponent(projectId)}/spend-limit/holds/${encodeURIComponent(reservationId)}/reconciliation`,
    { tenantId, canWriteCookies: true },
  );
  if (r.ok) return { ok: true, preview: r.data };
  return {
    ok: false,
    error: fromProblem(r.problem, {}).error ?? 'The provider record could not be checked.',
  };
}

/** Settles an ambiguous hold once from the provider record previewed for it (ADR-0083). */
export async function reconcileHoldAction(
  tenantId: string,
  projectId: string,
  reservationId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    SpendReconciliation,
    `/v1/projects/${encodeURIComponent(projectId)}/spend-limit/holds/${encodeURIComponent(reservationId)}/reconciliation`,
    {
      method: 'POST',
      body: { providerResponseId: text(fd, 'providerResponseId') },
      tenantId,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  revalidatePath(`/t/${tenantId}/operations`);
  return { done: 'Settled from the provider’s usage record.' };
}

/** Pauses or resumes new task runs for one company (ADR-0194). */
export async function setAdmissionAction(
  tenantId: string,
  companyId: string,
  companyName: string,
  generation: number,
  paused: boolean,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  if (!reason)
    return {
      fieldErrors: { reason: 'Give a reason; it is recorded with the decision.' },
      values: { reason },
      nextKey: randomUUID(),
    };
  const r = await api(
    CompanyAdmission,
    `/v1/companies/${encodeURIComponent(companyId)}/admission`,
    {
      method: 'PUT',
      body: { paused, reason },
      tenantId,
      ifMatch: generation,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, { reason });
  revalidatePath(`/t/${tenantId}/operations`);
  return {
    nextKey: randomUUID(),
    done: paused
      ? `Paused new task runs for ${companyName}. Work already admitted keeps going.`
      : `New task runs are admitted again for ${companyName}.`,
  };
}

/** Lets the deterministic monitor rule pause the company, or returns it to observing (ADR-0203). */
export async function setMonitorModeAction(
  tenantId: string,
  companyId: string,
  companyName: string,
  rule: string,
  version: number,
  mode: 'observe' | 'act',
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    CompanyMonitor,
    `/v1/companies/${encodeURIComponent(companyId)}/monitor-rules/${encodeURIComponent(rule)}`,
    { method: 'PUT', body: { mode }, tenantId, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/operations`);
  return {
    nextKey: randomUUID(),
    done:
      mode === 'act'
        ? `The monitor may now pause new task runs for ${companyName} when a run acts under a revoked mandate.`
        : `The monitor only records what it sees for ${companyName}.`,
  };
}

/**
 * An owner authorizes unattended paid work for one company (ADR-0221): a per-run and a rolling
 * 24 h amount in US dollars with an expiry. Zero revokes; the next paid call is fenced at once.
 */
export async function setAdmissionLimitsAction(
  tenantId: string,
  companyId: string,
  companyName: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    perOccurrence: text(fd, 'perOccurrence'),
    rolling24h: text(fd, 'rolling24h'),
    days: text(fd, 'days'),
  };
  const per = parseUsd(values.perOccurrence);
  const rolling = parseUsd(values.rolling24h);
  const days = Number(values.days);
  const fieldErrors: Record<string, string> = {};
  if (per == null || per > 1_000_000)
    fieldErrors.perOccurrence = 'Enter an amount from 0 to 1 US dollar, for example 0.50.';
  if (rolling == null || rolling > 10_000_000)
    fieldErrors.rolling24h = 'Enter an amount from 0 to 10 US dollars, for example 5.';
  else if (per != null && per > rolling)
    fieldErrors.perOccurrence = 'Must not exceed the amount per 24 hours.';
  if (!Number.isInteger(days) || days < 1 || days > 30)
    fieldErrors.days = 'Enter a whole number of days from 1 to 30.';
  if (Object.keys(fieldErrors).length) return { fieldErrors, values, nextKey: randomUUID() };
  const r = await api(
    CompanyAdmissionLimits,
    `/v1/companies/${encodeURIComponent(companyId)}/admission-limits`,
    {
      method: 'PUT',
      body: {
        perOccurrenceMicros: per,
        rolling24hMicros: rolling,
        expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
      },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  // A stale version: the API says whose change won and that nothing was recorded; keep that
  // explanation instead of the generic "record changed" sentence.
  if (!r.ok && r.status === 412 && r.problem.detail)
    return { error: r.problem.detail, values, nextKey: randomUUID() };
  if (!r.ok) return fromProblem(r.problem, values);
  revalidatePath(`/t/${tenantId}/operations`);
  return {
    nextKey: randomUUID(),
    done:
      per === 0
        ? `Unattended paid work is off for ${companyName}; its next paid call is refused.`
        : `Saved the unattended spend limits of ${companyName}.`,
  };
}
