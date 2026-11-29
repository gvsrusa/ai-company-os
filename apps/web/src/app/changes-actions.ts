'use server';

import { revalidatePath } from 'next/cache';
import { ChangeReviewResult } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/**
 * ADR-0135: mark exactly the entries of the page the reader saw as reviewed by them. The token,
 * window start (and, ADR-0140, an earlier period's end) and project filter come from that page;
 * the API checks them against the reader and company and refuses anything else.
 */
export async function markChangesReviewedAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  // The page's project filter, comma-separated (one hidden field).
  const project = text(fd, 'projects').split(',').filter(Boolean);
  // ADR-0140: an earlier period's end, as the page was read with it (empty for the latest).
  const until = text(fd, 'until');
  const r = await api(
    ChangeReviewResult,
    `/v1/companies/${encodeURIComponent(companyId)}/changes/reviews`,
    {
      method: 'POST',
      body: {
        token: text(fd, 'token'),
        since: text(fd, 'since'),
        ...(until ? { until } : {}),
        ...(project.length ? { project } : {}),
      },
      tenantId,
      canWriteCookies: true,
    },
  );
  if (!r.ok) {
    if (r.problem.code === 'invalid_cursor')
      return { error: 'This page is out of date. Reload it to mark the entries you see now.' };
    return fromProblem(r.problem, {});
  }
  revalidatePath(`/t/${tenantId}/c/${companyId}/changes`);
  const n = r.data.marked;
  return {
    done:
      n === 0
        ? 'You had already marked these entries reviewed.'
        : `Marked ${n === 1 ? '1 entry' : `${n} entries`} reviewed for you.`,
  };
}
