'use server';

import { randomUUID } from 'node:crypto';
import { redirect, unstable_rethrow } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { RoleHireBasis, RoleHireReceipt } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { confirmedOmissions, galleryHref } from './model';

/**
 * ADR-0218: "Hire employee" from the role gallery. Sends the selection, the signed basis the person
 * reviewed and the omissions they confirmed; the API checks the caller and every reviewed value
 * again under the company's blueprint lock and creates one employee and its receipt, or nothing.
 * A changed basis (412) hires nothing: the page reads the preview again for the person to review.
 * On success the gallery opens on the hired role with the receipt.
 */
export async function hireRoleAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const versionId = text(fd, 'versionId');
  const roleKey = text(fd, 'roleKey');
  let basis: unknown;
  try {
    basis = RoleHireBasis.parse(JSON.parse(text(fd, 'basis')));
  } catch {
    return { error: 'This form is out of date. Reload the page and review the role again.' };
  }
  const body = { versionId, roleKey, confirmOmitted: confirmedOmissions(fd), basis };
  const values = Object.fromEntries(
    ['omit-department', 'omit-manager'].map((k) => [k, text(fd, k)]),
  );
  const here = galleryHref(tenantId, companyId, { version: versionId, role: roleKey });
  let r;
  try {
    r = await api(RoleHireReceipt, `/v1/companies/${encodeURIComponent(companyId)}/role-hires`, {
      method: 'POST',
      body,
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    });
  } catch (e) {
    unstable_rethrow(e);
    // No answer: the employee may exist. Keep the same idempotency key, so submitting again
    // returns that employee instead of hiring a second one.
    return {
      error:
        'No answer came back, so the role may already be hired. Submit again: the same request is sent, and at most one employee is hired.',
      values,
    };
  }
  if (!r.ok) {
    revalidatePath(galleryHref(tenantId, companyId));
    if (r.status === 412)
      return {
        error: `${r.problem.detail} The preview on the page now shows what is true; check it before hiring.`,
        values,
        nextKey: randomUUID(),
      };
    if (r.problem.errors?.some((e) => e.path === 'confirmOmitted'))
      return {
        error: 'Confirm each relationship the employee is hired without, then hire again.',
        values,
        nextKey: randomUUID(),
      };
    return fromProblem(r.problem, values);
  }
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents`);
  revalidatePath(`/t/${tenantId}/c/${companyId}/cowork`);
  redirect(`${here}&hired=${encodeURIComponent(r.data.agentId)}&d=${r.data.disposition}#receipt`);
}
