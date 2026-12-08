'use server';

import { redirect } from 'next/navigation';
import { ChannelHandoffRedeemed } from '@aicos/contracts';
import { api } from '@/server/api';
import type { FormState } from '@/server/forms';

/**
 * ADR-0232: redeem a sign-in handoff once, as the signed-in person, and go to the page it names.
 * The API answers 404 for a code that is not yours, unknown or already used, and 409 when it
 * expired; neither grants anything.
 */
export async function redeemHandoffAction(
  tenantId: string,
  nonce: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(ChannelHandoffRedeemed, '/v1/channel-handoffs/redeem', {
    method: 'POST',
    body: { nonce },
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok)
    return {
      error:
        r.status === 404
          ? 'This link was already used, or it was made for someone else. Show a new code on the first device.'
          : r.problem.detail,
    };
  redirect(r.data.returnPath);
}
