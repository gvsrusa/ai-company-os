import { createHash } from 'node:crypto';
import {
  ChannelPairingOverview,
  ChannelProviderTest,
  ChannelReturnDecided,
  ChannelReturnPreview,
  ChannelReturnRequest,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { TelegramWorld, TgUser } from './telegram.js';

/** A 1×1 PNG used as an image artifact. */
export const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000d49444154789c6300010000050001' +
    '0d0a2db40000000049454e44ae426082',
  'hex',
);

export const sha = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

/**
 * Cowork 20b helpers over the Cowork 20 Telegram world (ADR-0232 addendum): company artifacts
 * written as the worker would record them, `/file` requests from a bound chat, the credential test
 * and the review endpoints, all through the real API and stand-in.
 */
export function pairingHelpers(w: TelegramWorld) {
  const artifact = async (
    bytes: Buffer,
    opts: { type?: string; kind?: string; company?: string } = {},
  ) =>
    (
      await w.q<{ id: string }>(
        `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id::text AS id`,
        [
          w.tenant,
          opts.company ?? w.p.company,
          opts.kind ?? 'file_content',
          opts.type ?? 'text/plain; charset=utf-8',
          sha(bytes),
          bytes.length,
          bytes,
        ],
      )
    )[0]!.id;
  /** `/file <note>` from a Telegram user; answers the request id (or null) and the disposition. */
  const fileRequest = async (tg: TgUser, note = '', opts: { updateId?: number } = {}) => {
    const r = await w
      .deliver(w.message(tg, `/file ${note}`.trim(), { updateId: opts.updateId }))
      .expect(200);
    const rows = await w.q<{ id: string }>(
      `SELECT id::text AS id FROM channel_return_requests WHERE external_user_id=$1
        ORDER BY created_at DESC LIMIT 1`,
      [tg.id],
    );
    return { disposition: r.body.disposition as string, id: rows[0]?.id ?? null };
  };
  const credentialTest = async (who: ApiClient = w.alice) =>
    ChannelProviderTest.parse(
      (await who.post(`${w.base}/tests`, { operation: 'credential' }, w.h).expect(201)).body,
    );
  const overview = async (who: ApiClient) =>
    ChannelPairingOverview.parse(
      (await who.get(`/v1/companies/${w.p.company}/channels/pairing`, w.h).expect(200)).body,
    );
  const request = async (who: ApiClient, id: string) =>
    ChannelReturnRequest.parse(
      (await who.get(`/v1/channel-return-requests/${id}`, w.h).expect(200)).body,
    );
  const preview = async (who: ApiClient, id: string, artifactId: string) =>
    ChannelReturnPreview.parse(
      (
        await who
          .get(`/v1/channel-return-requests/${id}/preview?artifactId=${artifactId}`, w.h)
          .expect(200)
      ).body,
    );
  /** Confirm exactly what the preview showed. */
  const confirm = async (who: ApiClient, id: string, artifactId: string, status = 201) => {
    const p = await preview(who, id, artifactId);
    const r = await who
      .post(
        `/v1/channel-return-requests/${id}/confirm`,
        {
          artifactId,
          sha256: p.source!.sha256,
          bindingRevision: p.destination.bindingRevision,
          expectedVersion: p.request.version,
        },
        w.h,
      )
      .expect(status);
    return status < 300 ? ChannelReturnDecided.parse(r.body) : r.body;
  };
  /** Let a held send go now (as an operator would after the provider's back-off). */
  const clearBackoff = async () => {
    await w.q('UPDATE channel_telegram_bots SET backoff_until=NULL');
    await w.q("UPDATE channel_return_attempts SET not_before=NULL WHERE state='queued'");
  };
  const retry = async () =>
    (await w.alice.post(`${w.base}/returns/retry`, {}, w.h).expect(200)).body as Record<
      string,
      unknown
    >;
  /** Simulate the passage of time on immutable rows (test setup only, triggers bypassed). */
  const asOperator = async (sql: string) => {
    await w.q(`BEGIN; SET LOCAL session_replication_role = replica; ${sql}; COMMIT;`);
  };
  return {
    asOperator,
    artifact,
    fileRequest,
    credentialTest,
    overview,
    request,
    preview,
    confirm,
    clearBackoff,
    retry,
  };
}
