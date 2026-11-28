import { sql, type Kysely } from 'kysely';

/**
 * Contract evidence before a protected pull request merge (ADR-0063).
 *
 * - `repository_merge_policies`: an opt-in, per-repository policy. When
 *   `require_contract_evidence` is on, a `pull_request.merge` approval binds a fresh impact
 *   check (ADR-0060) and decisions and execution re-check it. Versioned (If-Match); owners and
 *   admins write it, any active member reads it. No row means the policy is off (version 0).
 * - `contract_evidence_exceptions`: an audited, immutable exception for one exact impact check
 *   whose result is not clean (breaking, potentially breaking or unknown). Separate from the
 *   approval: owners and admins record it, as themselves, with a reason. The check's head and
 *   compatibility are copied from the check by the database, so the exception cannot describe a
 *   result the check did not record. At most one per check.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE repository_merge_policies (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  require_contract_evidence boolean NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, repository_id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id)
);
CREATE TRIGGER repository_merge_policies_versioned BEFORE UPDATE ON repository_merge_policies
  FOR EACH ROW EXECUTE FUNCTION bump_version();

ALTER TABLE repository_merge_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE repository_merge_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY repository_merge_policies_read ON repository_merge_policies FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY repository_merge_policies_insert ON repository_merge_policies FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
CREATE POLICY repository_merge_policies_update ON repository_merge_policies FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());

REVOKE ALL ON repository_merge_policies FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE ON repository_merge_policies TO app_runtime;

-- An exception names a check of the same pull request.
CREATE UNIQUE INDEX pull_request_impact_checks_by_pr
  ON pull_request_impact_checks (tenant_id, company_id, pull_request_id, id);

CREATE TABLE contract_evidence_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  check_id uuid NOT NULL,
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  compatibility text NOT NULL CHECK (compatibility IN ('potentially_breaking','breaking','unknown')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, check_id),
  FOREIGN KEY (tenant_id, company_id, pull_request_id) REFERENCES pull_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, pull_request_id, check_id)
    REFERENCES pull_request_impact_checks (tenant_id, company_id, pull_request_id, id)
);

-- The exception describes exactly what the check recorded; a clean check needs none.
CREATE FUNCTION contract_evidence_exception_from_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE c record;
BEGIN
  SELECT head_sha, status, compatibility INTO c FROM pull_request_impact_checks
   WHERE tenant_id = NEW.tenant_id AND id = NEW.check_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'impact check not found' USING ERRCODE = '23503';
  END IF;
  IF c.compatibility IS NULL OR c.compatibility = 'compatible' THEN
    RAISE EXCEPTION 'a clean impact check needs no exception' USING ERRCODE = '23514';
  END IF;
  NEW.head_sha := c.head_sha;
  NEW.compatibility := c.compatibility;
  RETURN NEW;
END $$;
CREATE TRIGGER contract_evidence_exceptions_from_check BEFORE INSERT ON contract_evidence_exceptions
  FOR EACH ROW EXECUTE FUNCTION contract_evidence_exception_from_check();
CREATE TRIGGER contract_evidence_exceptions_immutable BEFORE UPDATE OR DELETE ON contract_evidence_exceptions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE contract_evidence_exceptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE contract_evidence_exceptions FORCE ROW LEVEL SECURITY;
CREATE POLICY contract_evidence_exceptions_read ON contract_evidence_exceptions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY contract_evidence_exceptions_insert ON contract_evidence_exceptions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND recorded_by = auth.current_user_id());

REVOKE ALL ON contract_evidence_exceptions FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON contract_evidence_exceptions TO app_runtime;
`.execute(db);
}
