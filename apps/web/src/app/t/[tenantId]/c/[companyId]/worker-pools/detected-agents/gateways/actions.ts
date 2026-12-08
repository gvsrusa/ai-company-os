'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { GatewayModeTest, GatewayPairingIssued, GatewayRevocation } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { detectedHref } from '../states';

const enc = encodeURIComponent;
type Where = { poolId: string; installationId: string };
const routes = (w: Where) =>
  `/v1/worker-pools/${enc(w.poolId)}/installations/${enc(w.installationId)}/gateways`;
const NO_ANSWER =
  'No answer came back. The change may still have been recorded: reload before trying again.';

/**
 * Approves an endpoint and issues a pairing text (owner/admin). The text carries a single-use
 * nonce and is shown exactly once; only its digest is stored.
 */
export async function pairGatewayAction(
  tenantId: string,
  companyId: string,
  where: Where,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    endpoint: text(fd, 'endpoint').trim(),
    label: text(fd, 'label').trim(),
    credentialSecret: text(fd, 'credentialSecret').trim(),
  };
  let r;
  try {
    r = await api(GatewayPairingIssued, routes(where), {
      method: 'POST',
      body: { ...values, credentialSecret: values.credentialSecret || null },
      tenantId,
      canWriteCookies: true,
    });
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER };
  }
  revalidatePath(detectedHref(tenantId, companyId, where.poolId, where.installationId));
  if (r.ok)
    return {
      done: `Pairing text issued for ${r.data.endpoint}. It expires five minutes after issue.`,
      once: {
        label: 'Pairing text (shown once)',
        value: r.data.pairingText,
        help: 'Set it as AICOS_GATEWAY_PAIRING for the private worker on this installation’s host. The worker connects to the endpoint itself and claims it; the text cannot be shown again.',
      },
    };
  return fromProblem(r.problem, values);
}

/** Records a mode test of the revision and generation the page showed (refused while unqualified). */
export async function testGatewayAction(
  tenantId: string,
  companyId: string,
  where: Where & { peerId: string; revision: number; generation: number },
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { mode: text(fd, 'mode'), autonomy: text(fd, 'autonomy') || 'supervised' };
  const key = text(fd, 'idempotencyKey');
  let r;
  try {
    r = await api(GatewayModeTest, `${routes(where)}/${enc(where.peerId)}/tests`, {
      method: 'POST',
      body: { ...values, revision: where.revision, generation: where.generation },
      tenantId,
      ...(key ? { idempotencyKey: key } : {}),
      canWriteCookies: true,
    });
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER };
  }
  revalidatePath(detectedHref(tenantId, companyId, where.poolId, where.installationId));
  if (r.ok)
    return {
      done: `Recorded as ${r.data.outcome}: ${r.data.reason} Nothing was sent to the gateway or charged.`,
    };
  if (r.status === 412)
    return {
      error:
        'The route was paired again, disconnected or revoked since this page loaded. Reload to review it; nothing was recorded.',
    };
  return fromProblem(r.problem, values);
}

/** Disconnects or revokes the route at the generation the page showed. */
export async function revokeGatewayAction(
  tenantId: string,
  companyId: string,
  where: Where & { peerId: string; generation: number; kind: 'disconnect' | 'revoke' },
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason').trim();
  if (!reason)
    return {
      error: `Say why the route is ${where.kind === 'revoke' ? 'revoked' : 'disconnected'}.`,
      fieldErrors: { reason: 'Enter a reason.' },
      values: { reason },
    };
  const r = await api(GatewayRevocation, `${routes(where)}/${enc(where.peerId)}/revocation`, {
    method: 'POST',
    body: { kind: where.kind, reason, expectedGeneration: where.generation },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(detectedHref(tenantId, companyId, where.poolId, where.installationId));
  if (r.ok)
    return {
      done:
        r.data.outcome === 'alreadyRevoked'
          ? 'This route was already revoked; the original revocation stands.'
          : r.data.kind === 'revoke'
            ? 'Route revoked. Nothing pinned to it can reconnect, test or run again.'
            : 'Route disconnected. Pair it again to use it; anything pinned to the old generation stays fenced.',
    };
  if (r.status === 412)
    return {
      error:
        'The route changed since this page loaded (it was paired again, disconnected or revoked). Reload to review it; nothing changed.',
      values: { reason },
    };
  return fromProblem(r.problem, { reason });
}
