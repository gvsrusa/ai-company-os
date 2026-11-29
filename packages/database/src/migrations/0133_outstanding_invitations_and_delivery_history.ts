import { sql, type Kysely } from 'kysely';

/**
 * ADR-0150: two read paths, indexes only (no data, grant or policy changes).
 *
 * - invitations_open_idx: the "Outstanding invitations" list filters open invitations
 *   (neither redeemed nor revoked) in SQL before the page limit and pages them newest first by
 *   (created_at, id). The partial index keeps that read proportional to the open rows however
 *   many consumed ones a tenant accumulates. Expiry is compared with now() at read time, so it
 *   cannot be part of the predicate.
 * - push_deliveries_subscription_page_idx: "Recent deliveries" pages one subscription's
 *   deliveries by their immutable creation time and id (app_runtime has no UPDATE grant on
 *   created_at or id), so a retry that updates a row in place never moves it between pages.
 *
 * Plain CREATE INDEX on existing rows; it succeeds on any data.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE INDEX invitations_open_idx ON invitations (tenant_id, created_at DESC, id DESC)
  WHERE redeemed_at IS NULL AND revoked_at IS NULL;
CREATE INDEX push_deliveries_subscription_page_idx
  ON push_deliveries (subscription_id, created_at DESC, id DESC);
`.execute(db);
}
