'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { HarnessAttempt, HarnessTupleRevocation } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { detectedHref } from './states';

const enc = encodeURIComponent;

export type ReviewedBinary = {
  poolId: string;
  installationId: string;
  binaryVersion: string;
  executableSha256: string;
};

/**
 * Records one certification attempt (Cowork 12) for the Codex binary the page showed. The API
 * checks that the installation still detects exactly that binary (412 records nothing); while
 * live execution is disabled the attempt is recorded as refused and nothing runs.
 */
export async function attemptAction(
  tenantId: string,
  companyId: string,
  reviewed: ReviewedBinary,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const key = text(fd, 'idempotencyKey');
  let r;
  try {
    r = await api(
      HarnessAttempt,
      `/v1/worker-pools/${enc(reviewed.poolId)}/installations/${enc(reviewed.installationId)}/harness-certification/attempts`,
      {
        method: 'POST',
        body: {
          probe: 'codex',
          mode: 'readOnly',
          binaryVersion: reviewed.binaryVersion,
          executableSha256: reviewed.executableSha256,
        },
        tenantId,
        ...(key ? { idempotencyKey: key } : {}),
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return {
      error:
        'No answer came back. The attempt may still have been recorded: reload before trying again.',
    };
  }
  revalidatePath(detectedHref(tenantId, companyId, reviewed.poolId, reviewed.installationId));
  if (r.ok)
    return {
      done:
        r.data.outcome === 'refused'
          ? `Recorded as refused: ${r.data.reason} Nothing ran and nothing was charged.`
          : `Recorded: ${r.data.reason}`,
    };
  if (r.status === 412)
    return {
      error:
        'The installation no longer detects the binary shown on this page. Reload to review what it detects now; nothing was recorded.',
    };
  return fromProblem(r.problem, {});
}

/** Revokes one certified tuple (owner/admin); repeated revocations return the first. */
export async function revokeTupleAction(
  tenantId: string,
  companyId: string,
  poolId: string,
  installationId: string,
  tupleId: string,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  if (!reason)
    return {
      error: 'Say why the certification is revoked.',
      fieldErrors: { reason: 'Enter a reason.' },
      values: { reason },
    };
  const r = await api(HarnessTupleRevocation, `/v1/harness-tuples/${enc(tupleId)}/revocation`, {
    method: 'POST',
    body: { reason },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(detectedHref(tenantId, companyId, poolId, installationId));
  if (r.ok)
    return {
      done:
        r.data.outcome === 'recorded'
          ? 'Certification revoked. No new run may use it.'
          : 'This certification was already revoked; the original revocation stands.',
    };
  return fromProblem(r.problem, { reason });
}
