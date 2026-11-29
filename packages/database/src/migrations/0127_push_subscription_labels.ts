import { sql, type Kysely } from 'kysely';

/**
 * ADR-0141: My notification devices.
 *
 * push_subscriptions.label: an optional name the subscriber gives one of their browsers
 * ("Work laptop"), so a lost or replaced browser can be found and revoked from another one.
 * Plain text, 1–60 characters, trimmed, no control characters; null for every existing row (an
 * unlabeled subscription is identified by its registration date and a short opaque id). Only the
 * owner changes it (the existing update policy is caller-scoped; the column grant is new).
 *
 * A nullable column whose check passes for every existing row; no row is read or changed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_subscriptions ADD COLUMN label text
  CONSTRAINT push_subscriptions_label_check CHECK (
    label IS NULL OR (length(label) BETWEEN 1 AND 60 AND label = btrim(label)
                      AND label !~ '[[:cntrl:]]'));
GRANT UPDATE (label) ON push_subscriptions TO app_runtime;
`.execute(db);
}
