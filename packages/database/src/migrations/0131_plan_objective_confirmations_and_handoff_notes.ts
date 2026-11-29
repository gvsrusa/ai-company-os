import { sql, type Kysely } from 'kysely';

/**
 * ADR-0148: keep a reviewed plan when its objective changes, and carry the reviewer's question
 * with a plan handoff.
 *
 * - `plan_draft_objective_confirmations`: a person's explicit decision, while a draft is ready,
 *   that the plan as it stands at `draft_version` serves the objective at `to_objective_version`
 *   (the revision it served before was `from_objective_version`: the draft's own snapshot, or the
 *   previous confirmation). It records the objective text that was confirmed, the person and the
 *   time. Immutable. The planner's input snapshot on `plan_drafts` is never changed, so what the
 *   planner saw stays readable. At insert (trigger): the draft is ready at exactly that version;
 *   the objective is the draft's, open (proposed or active), at exactly `to_objective_version`
 *   with exactly the recorded title and description; `from_objective_version` is the revision the
 *   plan serves now; and the draft's project is still linked to the objective and not archived.
 *   A confirmation creates no task and calls no model; apply still rechecks everything.
 * - `plan_review_assignments.note`: an optional plain-text "What needs review?" note written with
 *   the handoff, on the same immutable row (1-1000 characters). Existing assignments have none.
 *
 * A new table and a nullable column: existing rows are unaffected.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE plan_review_assignments
  ADD COLUMN note text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 1000);
GRANT INSERT (note) ON plan_review_assignments TO app_runtime;

-- The FKs below are created on an empty table, but the referenced tables are FORCE RLS;
-- relaxed for the owner inside this migration's transaction only (0105).
ALTER TABLE plan_drafts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

CREATE TABLE plan_draft_objective_confirmations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  draft_version integer NOT NULL CHECK (draft_version > 0),
  from_objective_version integer NOT NULL CHECK (from_objective_version > 0),
  to_objective_version integer NOT NULL CHECK (to_objective_version > 0),
  objective_title text NOT NULL CHECK (length(objective_title) BETWEEN 1 AND 300),
  objective_description text NOT NULL CHECK (length(objective_description) <= 5000),
  confirmed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, draft_id, to_objective_version),
  CHECK (to_objective_version > from_objective_version),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, confirmed_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX plan_draft_objective_confirmations_draft
  ON plan_draft_objective_confirmations (tenant_id, draft_id, to_objective_version DESC);

ALTER TABLE plan_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

CREATE FUNCTION plan_draft_objective_confirmation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record; o record; p record; served integer;
BEGIN
  SELECT status, version, objective_id, objective_version, project_id INTO d FROM plan_drafts
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.draft_id;
  IF d.status IS DISTINCT FROM 'ready' OR d.version IS DISTINCT FROM NEW.draft_version THEN
    RAISE EXCEPTION 'an objective change is confirmed only while the plan is ready, at its current version'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT status, version, title, description INTO o FROM objectives
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = d.objective_id;
  IF o.status NOT IN ('proposed','active') OR o.version IS DISTINCT FROM NEW.to_objective_version
     OR (o.title, o.description) IS DISTINCT FROM (NEW.objective_title, NEW.objective_description) THEN
    RAISE EXCEPTION 'a confirmation names the open objective as it is now'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(max(c.to_objective_version), d.objective_version) INTO served
    FROM plan_draft_objective_confirmations c
   WHERE c.tenant_id = NEW.tenant_id AND c.draft_id = NEW.draft_id;
  IF NEW.from_objective_version IS DISTINCT FROM served THEN
    RAISE EXCEPTION 'a confirmation starts from the objective revision the plan serves now'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT objective_id, status INTO p FROM projects
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = d.project_id;
  IF p.objective_id IS DISTINCT FROM d.objective_id OR p.status = 'archived' THEN
    RAISE EXCEPTION 'a confirmation needs the plan''s project linked to the objective and not archived'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION plan_draft_objective_confirmation_guard() FROM PUBLIC;
CREATE TRIGGER plan_draft_objective_confirmations_guard
  BEFORE INSERT ON plan_draft_objective_confirmations
  FOR EACH ROW EXECUTE FUNCTION plan_draft_objective_confirmation_guard();
CREATE TRIGGER plan_draft_objective_confirmations_immutable
  BEFORE UPDATE OR DELETE ON plan_draft_objective_confirmations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE plan_draft_objective_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_draft_objective_confirmations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON plan_draft_objective_confirmations FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY plan_draft_objective_confirmations_read ON plan_draft_objective_confirmations
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written by the person confirming, as themselves, with planning permission.
CREATE POLICY plan_draft_objective_confirmations_insert ON plan_draft_objective_confirmations
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND confirmed_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));
GRANT SELECT ON plan_draft_objective_confirmations TO app_runtime;
GRANT INSERT (tenant_id, company_id, draft_id, draft_version, from_objective_version,
              to_objective_version, objective_title, objective_description, confirmed_by)
  ON plan_draft_objective_confirmations TO app_runtime;
`.execute(db);
}
