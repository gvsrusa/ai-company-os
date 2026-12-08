import { webEnv } from '@/server/env';
import { requireSession } from '@/server/api';

/**
 * ADR-0219 addendum (09b): the BFF carries file bytes between the browser and the API's private
 * relay, with the session's bearer; the browser never holds an API token. The API checks every
 * byte against the declared size and digest.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (s: string) => UUID.test(s);

async function call(path: string, tenantId: string, init: RequestInit, writeCookies: boolean) {
  const session = await requireSession(writeCookies);
  return fetch(new URL(path, webEnv().API_BASE_URL), {
    ...init,
    headers: {
      ...(init.headers as Record<string, string>),
      Authorization: `Bearer ${session.accessToken}`,
      'X-Tenant-Id': tenantId,
    },
    cache: 'no-store',
  });
}

/** Send one declared file's bytes; the API answers with the intake or a problem. */
export const sendItemBytes = (
  tenantId: string,
  intakeId: string,
  itemId: string,
  body: ArrayBuffer,
) =>
  call(
    `/v1/folder-intakes/${intakeId}/items/${itemId}/content`,
    tenantId,
    { method: 'PUT', body, headers: { 'Content-Type': 'application/octet-stream' } },
    true,
  );

/** The pinned file a person asked for, while the relay still holds it for them. */
export const transferContent = (tenantId: string, transferId: string) =>
  call(`/v1/folder-intake-transfers/${transferId}/content`, tenantId, {}, false);
