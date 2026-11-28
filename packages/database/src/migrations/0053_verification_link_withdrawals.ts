import { sql, type Kysely } from 'kysely';

/**
 * Withdrawal of a deployment verification link (ADR-0068, amends ADR-0064).
 *
 * - deployment_verification_link_withdrawals: one immutable row per withdrawn link — who, when
 *   and why. A link is withdrawn at most once (primary key); the link row itself never changes.
 *   A withdrawn link no longer says what the deployment is meant to fix and its change record's
 *   evidence can no longer be cited by a new check. Checks that already cited it stay as recorded
 *   and are flagged by the API.
 * - Withdrawal and citation serialise on the link: both take a transaction-scoped advisory lock
 *   keyed by the link id before deciding, and the citation guard re-reads withdrawals after the
 *   lock (READ COMMITTED: a new snapshot per statement). Whichever commits first wins; a citation
 *   that loses is refused, a withdrawal that loses still succeeds and flags the check.
 * - Any active member reads; inserting is recorded as the inserting person (the API additionally
 *   requires `signal.write`). Rows are never updated or deleted.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE deployment_verification_links
  ADD CONSTRAINT deployment_verification_links_deployment_id_key
  UNIQUE (tenant_id, company_id, deployment_id, id);

CREATE TABLE deployment_verification_link_withdrawals (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  deployment_id uuid NOT NULL,
  link_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  withdrawn_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, link_id),
  FOREIGN KEY (tenant_id, company_id, deployment_id, link_id)
    REFERENCES deployment_verification_links (tenant_id, company_id, deployment_id, id),
  FOREIGN KEY (tenant_id, withdrawn_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX deployment_verification_link_withdrawals_deployment_idx
  ON deployment_verification_link_withdrawals (tenant_id, deployment_id);

CREATE FUNCTION deployment_verification_link_lock(link uuid) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('deployment_verification_link:' || link::text, 0));
$$;

CREATE FUNCTION deployment_verification_link_withdrawal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM deployment_verification_link_lock(NEW.link_id);
  RETURN NEW;
END $$;
CREATE TRIGGER deployment_verification_link_withdrawals_guard
  BEFORE INSERT ON deployment_verification_link_withdrawals
  FOR EACH ROW EXECUTE FUNCTION deployment_verification_link_withdrawal_guard();
CREATE TRIGGER deployment_verification_link_withdrawals_immutable
  BEFORE UPDATE OR DELETE ON deployment_verification_link_withdrawals
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- Cited evidence must be evidence of a change record linked to the deployment by a link that is
-- not withdrawn. The links are locked first so a concurrent withdrawal is seen once it commits.
CREATE OR REPLACE FUNCTION deployment_verification_evidence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  link_ids uuid[];
BEGIN
  SELECT array_agg(l.id ORDER BY l.id) INTO link_ids
    FROM deployment_verifications v
    JOIN evidence_records e ON e.tenant_id = v.tenant_id AND e.id = NEW.evidence_id
    JOIN deployment_verification_links l ON l.tenant_id = v.tenant_id
         AND l.deployment_id = v.deployment_id AND l.change_record_id = e.subject_id
   WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.verification_id
     AND e.subject_type = 'change_record';
  IF link_ids IS NULL THEN
    RAISE EXCEPTION 'cited evidence is evidence of a change record linked to the deployment'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM deployment_verification_link_lock(x) FROM unnest(link_ids) AS x;
  IF NOT EXISTS (
      SELECT 1 FROM unnest(link_ids) AS x
       WHERE NOT EXISTS (SELECT 1 FROM deployment_verification_link_withdrawals w
                          WHERE w.tenant_id = NEW.tenant_id AND w.link_id = x)) THEN
    RAISE EXCEPTION 'cited evidence relies on a withdrawn verification link'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE deployment_verification_link_withdrawals ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployment_verification_link_withdrawals FORCE ROW LEVEL SECURITY;
CREATE POLICY deployment_verification_link_withdrawals_read
  ON deployment_verification_link_withdrawals FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY deployment_verification_link_withdrawals_insert
  ON deployment_verification_link_withdrawals FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND withdrawn_by = auth.current_user_id());

REVOKE ALL ON deployment_verification_link_withdrawals FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON deployment_verification_link_withdrawals TO app_runtime;
REVOKE ALL ON FUNCTION deployment_verification_link_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_verification_link_lock(uuid) TO app_runtime;
`.execute(db);
}
