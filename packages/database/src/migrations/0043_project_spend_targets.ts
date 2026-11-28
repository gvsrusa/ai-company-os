import { sql, type Kysely } from 'kysely';

/**
 * Project spend targets (ADR-0051). One advisory monthly target per project, in integer
 * micro-dollars, compared with the recorded run cost of the UTC calendar month. A target never
 * blocks a run; it only labels the month's spend in Operations → Usage.
 *
 * - The row keeps its scope (tenant, company, project, creator); a cleared target is stored as
 *   NULL, so the version only ever grows and a stale If-Match is always detectable.
 * - Every update is a new version (the API writes only on a person's PUT). Rows are never
 *   deleted.
 * - Any active member reads targets; only owners and admins write them (also checked by the API).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE project_spend_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  monthly_target_micros bigint CHECK (monthly_target_micros >= 0),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id)
);

CREATE FUNCTION project_spend_target_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a project spend target keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER project_spend_targets_guard BEFORE UPDATE ON project_spend_targets
  FOR EACH ROW EXECUTE FUNCTION project_spend_target_guard();
CREATE TRIGGER project_spend_targets_no_delete BEFORE DELETE ON project_spend_targets
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE project_spend_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_spend_targets FORCE ROW LEVEL SECURITY;
CREATE POLICY project_spend_targets_read ON project_spend_targets FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY project_spend_targets_insert ON project_spend_targets FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND created_by = auth.current_user_id() AND updated_by = auth.current_user_id());
CREATE POLICY project_spend_targets_update ON project_spend_targets FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());

REVOKE ALL ON project_spend_targets FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (monthly_target_micros, updated_by) ON project_spend_targets TO app_runtime;
`.execute(db);
}
