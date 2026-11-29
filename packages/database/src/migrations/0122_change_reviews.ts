import { sql, type Kysely } from 'kysely';

/**
 * ADR-0135.
 *
 * change_reviews: one row per reader per company "Changes since" entry that reader marked
 * reviewed, keyed by the entry's immutable source (`source_type`, `source_id`, as the feed returns
 * them; ADR-0110). Per entry, not a timestamp watermark: a row committed late with an earlier
 * source time stays unreviewed until someone marks it. Rows are the reader's own: only their
 * owner (an active member) can read or write them, and they are never updated or deleted by the
 * application (marking twice is a no-op).
 *
 * A new table only; no existing row is read or changed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE change_reviews (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  user_id uuid NOT NULL,
  source_type text NOT NULL CHECK (source_type ~ '^[a-z_]{1,64}$'),
  source_id uuid NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, user_id, source_type, source_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE FUNCTION change_review_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.reviewed_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER change_reviews_stamp BEFORE INSERT ON change_reviews
  FOR EACH ROW EXECUTE FUNCTION change_review_stamp();
CREATE TRIGGER change_reviews_immutable BEFORE UPDATE ON change_reviews
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE change_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY change_reviews_read ON change_reviews
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id());
CREATE POLICY change_reviews_insert ON change_reviews
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
REVOKE ALL ON change_reviews FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON change_reviews TO app_runtime;
`.execute(db);
}
