/**
 * ADR-0218 (Cowork 05): hiring one role from a blueprint version records an immutable receipt.
 *
 * The employee's lineage stays where ADR-0042 put it: `agents.blueprint_version_id` and
 * `agents.blueprint_key`, unique per company (so a role key can be held once per company, by a
 * full apply or by a hire) and never updated by app_runtime. `role_hires` adds who hired which
 * revision of which role into which company, against which reviewed basis:
 *
 * - one receipt per destination/version/key and one per destination employee;
 * - composite FKs to the destination employee, the tenant's blueprint version and the hiring
 *   member;
 * - a trigger refuses a receipt that does not match the employee's actual lineage (version and
 *   key) or the version's digest, so a receipt can never describe an employee it did not hire;
 * - immutable: no UPDATE/DELETE for anyone (immutable_row), and app_runtime has neither grant;
 * - ENABLE + FORCE RLS: app_runtime reads its tenant's receipts as an active member, and inserts
 *   only as itself, as an active owner or admin (the roles that hold blueprint.manage and
 *   agent.manage). aicos_worker has no privilege at all.
 */
CREATE TABLE role_hires (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  blueprint_version_id uuid NOT NULL,
  role_key text NOT NULL
    CHECK (length(role_key) <= 300 AND role_key ~ '^[a-z_]+:[A-Za-z0-9._:/-]+$'),
  source_digest text NOT NULL CHECK (source_digest ~ '^sha256:[0-9a-f]{64}$'),
  basis_digest text NOT NULL CHECK (basis_digest ~ '^sha256:[0-9a-f]{64}$'),
  hired_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, blueprint_version_id, role_key),
  UNIQUE (tenant_id, company_id, agent_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, blueprint_version_id) REFERENCES blueprint_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, hired_by) REFERENCES memberships (tenant_id, user_id)
);

-- The receipt must describe the employee's real lineage and the version's real digest. Runs as
-- the inserting role: under RLS it sees exactly the tenant rows the inserter may see, and a row
-- it cannot see fails the check rather than passing it.
CREATE FUNCTION role_hire_lineage() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM agents a
     WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.id = NEW.agent_id
       AND a.blueprint_version_id = NEW.blueprint_version_id AND a.blueprint_key = NEW.role_key
  ) THEN
    RAISE EXCEPTION 'a role hire receipt must match the employee''s blueprint lineage'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM blueprint_versions v
     WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.blueprint_version_id
       AND v.digest = NEW.source_digest
  ) THEN
    RAISE EXCEPTION 'a role hire receipt must name the digest of its blueprint version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION role_hire_lineage() FROM PUBLIC;
CREATE TRIGGER role_hires_lineage BEFORE INSERT ON role_hires
  FOR EACH ROW EXECUTE FUNCTION role_hire_lineage();
CREATE TRIGGER role_hires_immutable BEFORE UPDATE OR DELETE ON role_hires
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE INDEX role_hires_company_idx ON role_hires (tenant_id, company_id, created_at DESC);

ALTER TABLE role_hires ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_hires FORCE ROW LEVEL SECURITY;

CREATE POLICY role_hires_read ON role_hires FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY role_hires_insert ON role_hires FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND hired_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'));

REVOKE ALL ON role_hires FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, agent_id, blueprint_version_id, role_key, source_digest,
          basis_digest, hired_by)
  ON role_hires TO app_runtime;
