'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { AcpHandshakeAttempt, AcpRegistration, AcpRegistrationRevocation } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { detectedHref } from './states';
import { parseArguments, parseReferences } from './acp';

const enc = encodeURIComponent;

type Where = { poolId: string; installationId: string };

/** The invocation fields of the register and repair forms, or the field errors. */
function invocation(fd: FormData):
  | {
      ok: true;
      body: {
        executablePath: string;
        arguments: string[];
        transport: 'stdio';
        credentialReferences: { env: string; secret: string }[];
      };
      values: Record<string, string>;
    }
  | { ok: false; state: FormState } {
  const values = {
    executablePath: text(fd, 'executablePath').trim(),
    arguments: text(fd, 'arguments'),
    credentialReferences: text(fd, 'credentialReferences'),
  };
  const { refs, invalid } = parseReferences(values.credentialReferences);
  if (invalid.length)
    return {
      ok: false,
      state: {
        error: 'Fix the highlighted fields and try again.',
        fieldErrors: {
          credentialReferences: `Write one ENV_NAME=SECRET_NAME per line (not: ${invalid[0]}).`,
        },
        values,
      },
    };
  return {
    ok: true,
    body: {
      executablePath: values.executablePath,
      arguments: parseArguments(values.arguments),
      transport: 'stdio',
      credentialReferences: refs,
    },
    values,
  };
}

const NO_ANSWER =
  'No answer came back. The change may still have been recorded: reload before trying again.';

/** Registers a custom ACP agent on the installation (owner/admin); nothing runs. */
export async function registerAcpAction(
  tenantId: string,
  companyId: string,
  where: Where,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const inv = invocation(fd);
  const name = text(fd, 'name').trim();
  if (!inv.ok) return { ...inv.state, values: { ...inv.state.values, name } };
  const key = text(fd, 'idempotencyKey');
  let r;
  try {
    r = await api(
      AcpRegistration,
      `/v1/worker-pools/${enc(where.poolId)}/installations/${enc(where.installationId)}/acp-registrations`,
      {
        method: 'POST',
        body: { name, ...inv.body },
        tenantId,
        ...(key ? { idempotencyKey: key } : {}),
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER };
  }
  revalidatePath(detectedHref(tenantId, companyId, where.poolId, where.installationId));
  if (r.ok)
    return {
      done: `Registered ${r.data.name}. The installation resolves its executable next; nothing ran.`,
    };
  return fromProblem(r.problem, { name, ...inv.values });
}

/** Repairs a registration against the revision the page showed (412 when another is current). */
export async function repairAcpAction(
  tenantId: string,
  companyId: string,
  where: Where & { registrationId: string; revision: number },
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const inv = invocation(fd);
  if (!inv.ok) return inv.state;
  const r = await api(
    AcpRegistration,
    `/v1/acp-registrations/${enc(where.registrationId)}/revisions`,
    {
      method: 'POST',
      body: { expectedRevision: where.revision, ...inv.body },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(detectedHref(tenantId, companyId, where.poolId, where.installationId));
  if (r.ok)
    return {
      done: `Repaired as revision ${r.data.revision}. Earlier results apply to revision ${where.revision} only; retest once the installation resolves it.`,
    };
  if (r.status === 412)
    return {
      error:
        'Someone repaired this registration after you opened it. Reload to review the current revision; nothing changed.',
      values: inv.values,
    };
  return fromProblem(r.problem, inv.values);
}

/**
 * Requests a handshake (test or retest) of the revision and resolution the page showed. While
 * live ACP execution is disabled it is recorded as refused and nothing runs.
 */
export async function handshakeAcpAction(
  tenantId: string,
  companyId: string,
  where: Where & { registrationId: string; revision: number; executableSha256: string | null },
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const key = text(fd, 'idempotencyKey');
  let r;
  try {
    r = await api(
      AcpHandshakeAttempt,
      `/v1/acp-registrations/${enc(where.registrationId)}/handshake-attempts`,
      {
        method: 'POST',
        body: { revision: where.revision, executableSha256: where.executableSha256 },
        tenantId,
        ...(key ? { idempotencyKey: key } : {}),
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER };
  }
  revalidatePath(detectedHref(tenantId, companyId, where.poolId, where.installationId));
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
        'The revision or the resolved executable changed since this page loaded. Reload to review it again; nothing was recorded.',
    };
  return fromProblem(r.problem, {});
}

/** Revokes a registration (owner/admin); a repeated revocation returns the first. */
export async function revokeAcpAction(
  tenantId: string,
  companyId: string,
  where: Where & { registrationId: string },
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  if (!reason)
    return {
      error: 'Say why the registration is revoked.',
      fieldErrors: { reason: 'Enter a reason.' },
      values: { reason },
    };
  const r = await api(
    AcpRegistrationRevocation,
    `/v1/acp-registrations/${enc(where.registrationId)}/revocation`,
    { method: 'POST', body: { reason }, tenantId, canWriteCookies: true },
  );
  revalidatePath(detectedHref(tenantId, companyId, where.poolId, where.installationId));
  if (r.ok)
    return {
      done:
        r.data.outcome === 'recorded'
          ? 'Registration revoked. Nothing can test, resolve or launch it again.'
          : 'This registration was already revoked; the original revocation stands.',
    };
  return fromProblem(r.problem, { reason });
}
