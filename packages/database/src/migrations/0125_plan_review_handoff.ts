import { sql, type Kysely } from 'kysely';

/**
 * ADR-0139: hand a ready plan to a teammate for review.
 *
 * - `plan_review_assignments`: an append-only record of who a ready plan draft's queue item
 *   waits for. The latest row (highest `revision`) names the assignee; with no row the item is
 *   routed as before (ADR-0095: the creator while they may apply plans, else owners and admins).
 *   Each row records the handoff actor, the recipient, the recipient before it (null when the
 *   item was with owners and admins), the draft version it was made at and its revision, all in
 *   one insert. The database accepts a row only while the draft is ready, at its current
 *   version, as the next revision (so two racing handoffs cannot both stand), and only for an
 *   active member whose role may apply plans (owner, admin, member). Authorship (`created_by`)
 *   and apply permission (`task.write`) are not changed by it. Rows are never updated or deleted.
 * - `plan_draft_queue_dismissals.assignment_revision`: a dismissal is bound to the assignment
 *   episode it was made in (0 = before any handoff), so a dismissal made before a handoff never
 *   hides the item a later handoff brings back. Existing dismissals keep revision 0, which is the
 *   revision of every existing draft.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The FKs below are created on an empty table, but the referenced tables are FORCE RLS;
-- relaxed for the owner inside this migration's transaction only (0105).
ALTER TABLE plan_drafts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

CREATE TABLE plan_review_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  draft_version integer NOT NULL CHECK (draft_version > 0),
  revision integer NOT NULL CHECK (revision > 0),
  assignee_id uuid NOT NULL,
  previous_assignee_id uuid,
  assigned_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, draft_id, revision),
  CHECK (previous_assignee_id IS NULL OR assignee_id <> previous_assignee_id),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, assignee_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, previous_assignee_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, assigned_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX plan_review_assignments_latest
  ON plan_review_assignments (tenant_id, draft_id, revision DESC);

ALTER TABLE plan_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

-- Only a ready draft at its current version, as the next revision, to an eligible member.
CREATE FUNCTION plan_review_assignment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record; latest integer; m record;
BEGIN
  SELECT status, version INTO d FROM plan_drafts
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.draft_id;
  IF d.status IS DISTINCT FROM 'ready' OR d.version IS DISTINCT FROM NEW.draft_version THEN
    RAISE EXCEPTION 'a plan review is handed off only while the draft is ready, at its current version'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT max(revision) INTO latest FROM plan_review_assignments
   WHERE tenant_id = NEW.tenant_id AND draft_id = NEW.draft_id;
  IF NEW.revision IS DISTINCT FROM coalesce(latest, 0) + 1 THEN
    RAISE EXCEPTION 'a plan review handoff is the next revision of its draft'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT role, state INTO m FROM memberships
   WHERE tenant_id = NEW.tenant_id AND user_id = NEW.assignee_id;
  IF m.state IS DISTINCT FROM 'active' OR m.role NOT IN ('owner','admin','member') THEN
    RAISE EXCEPTION 'a plan review is handed only to an active member who may apply plans'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION plan_review_assignment_guard() FROM PUBLIC;
CREATE TRIGGER plan_review_assignments_guard BEFORE INSERT ON plan_review_assignments
  FOR EACH ROW EXECUTE FUNCTION plan_review_assignment_guard();
CREATE TRIGGER plan_review_assignments_immutable BEFORE UPDATE OR DELETE ON plan_review_assignments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE plan_review_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_review_assignments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON plan_review_assignments FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY plan_review_assignments_read ON plan_review_assignments FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written by the person handing off, as themselves (the API decides whether they may).
CREATE POLICY plan_review_assignments_write ON plan_review_assignments FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND assigned_by = auth.current_user_id());
GRANT SELECT ON plan_review_assignments TO app_runtime;
GRANT INSERT (tenant_id, company_id, draft_id, draft_version, revision, assignee_id,
              previous_assignee_id, assigned_by)
  ON plan_review_assignments TO app_runtime;

-- ------------------------------------------------------------------ dismissals per episode
ALTER TABLE plan_draft_queue_dismissals
  ADD COLUMN assignment_revision integer NOT NULL DEFAULT 0 CHECK (assignment_revision >= 0);
ALTER TABLE plan_draft_queue_dismissals DROP CONSTRAINT plan_draft_queue_dismissals_pkey;
ALTER TABLE plan_draft_queue_dismissals
  ADD PRIMARY KEY (tenant_id, draft_id, user_id, draft_version, assignment_revision);

CREATE OR REPLACE FUNCTION plan_draft_queue_dismissal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM plan_drafts d
                  WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id
                    AND d.id = NEW.draft_id AND d.version = NEW.draft_version
                    AND d.status IN ('ready','failed')) THEN
    RAISE EXCEPTION 'a plan can be dismissed from the queue only at its current version while ready or failed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.assignment_revision IS DISTINCT FROM
     (SELECT coalesce(max(a.revision), 0) FROM plan_review_assignments a
       WHERE a.tenant_id = NEW.tenant_id AND a.draft_id = NEW.draft_id) THEN
    RAISE EXCEPTION 'a plan can be dismissed from the queue only in its current review assignment'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.dismissed_at := now();
  RETURN NEW;
END $$;
`.execute(db);
}
