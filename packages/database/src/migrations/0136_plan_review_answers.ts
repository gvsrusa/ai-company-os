import { sql, type Kysely } from 'kysely';

/**
 * ADR-0153: "Answer and return" on a plan review handoff that carries a question.
 *
 * - `plan_review_answers`: one immutable answer to the question (the ADR-0148 note) of exactly one
 *   review assignment (`question_revision`), written by that assignment's assignee and bound to
 *   the draft version they reviewed. It is committed together with the handoff that returns the
 *   plan (`return_revision`, always the next revision), so an answer never exists without its
 *   return and a question is answered at most once. At insert (trigger): the draft is ready at
 *   exactly `draft_version`; the question assignment has a note and names the person answering;
 *   the return assignment is the draft's latest, at the same draft version, made by that person
 *   and from them. Rows are never updated or deleted. The text is plain and stays out of events,
 *   audit metadata, notifications and planner input (the API never copies it there).
 *
 * A new, empty table: existing rows are unaffected.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The FKs below are created on an empty table, but the referenced tables are FORCE RLS;
-- relaxed for the owner inside this migration's transaction only (0105).
ALTER TABLE plan_drafts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE plan_review_assignments NO FORCE ROW LEVEL SECURITY;

CREATE TABLE plan_review_answers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  question_revision integer NOT NULL CHECK (question_revision > 0),
  return_revision integer NOT NULL,
  draft_version integer NOT NULL CHECK (draft_version > 0),
  answer text NOT NULL CHECK (length(answer) BETWEEN 1 AND 2000),
  answered_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, draft_id, question_revision),
  UNIQUE (tenant_id, draft_id, return_revision),
  CHECK (return_revision = question_revision + 1),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, draft_id, question_revision)
    REFERENCES plan_review_assignments (tenant_id, draft_id, revision),
  FOREIGN KEY (tenant_id, draft_id, return_revision)
    REFERENCES plan_review_assignments (tenant_id, draft_id, revision),
  FOREIGN KEY (tenant_id, answered_by) REFERENCES memberships (tenant_id, user_id)
);

ALTER TABLE plan_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE plan_review_assignments FORCE ROW LEVEL SECURITY;

CREATE FUNCTION plan_review_answer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record; q record; r record; latest integer;
BEGIN
  SELECT status, version INTO d FROM plan_drafts
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.draft_id;
  IF d.status IS DISTINCT FROM 'ready' OR d.version IS DISTINCT FROM NEW.draft_version THEN
    RAISE EXCEPTION 'a review question is answered only while the plan is ready, at its current version'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT note, assignee_id INTO q FROM plan_review_assignments
   WHERE tenant_id = NEW.tenant_id AND draft_id = NEW.draft_id AND revision = NEW.question_revision;
  IF q.note IS NULL OR q.assignee_id IS DISTINCT FROM NEW.answered_by THEN
    RAISE EXCEPTION 'only the teammate a question was handed to answers it'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT draft_version, assigned_by, previous_assignee_id INTO r FROM plan_review_assignments
   WHERE tenant_id = NEW.tenant_id AND draft_id = NEW.draft_id AND revision = NEW.return_revision;
  SELECT max(revision) INTO latest FROM plan_review_assignments
   WHERE tenant_id = NEW.tenant_id AND draft_id = NEW.draft_id;
  IF latest IS DISTINCT FROM NEW.return_revision OR r.draft_version IS DISTINCT FROM NEW.draft_version
     OR r.assigned_by IS DISTINCT FROM NEW.answered_by
     OR r.previous_assignee_id IS DISTINCT FROM NEW.answered_by THEN
    RAISE EXCEPTION 'an answer is committed with the handoff that returns the plan'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION plan_review_answer_guard() FROM PUBLIC;
CREATE TRIGGER plan_review_answers_guard BEFORE INSERT ON plan_review_answers
  FOR EACH ROW EXECUTE FUNCTION plan_review_answer_guard();
CREATE TRIGGER plan_review_answers_immutable BEFORE UPDATE OR DELETE ON plan_review_answers
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE plan_review_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_review_answers FORCE ROW LEVEL SECURITY;
REVOKE ALL ON plan_review_answers FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY plan_review_answers_read ON plan_review_answers FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written by the person answering, as themselves, with planning permission.
CREATE POLICY plan_review_answers_insert ON plan_review_answers FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND answered_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));
GRANT SELECT ON plan_review_answers TO app_runtime;
GRANT INSERT (tenant_id, company_id, draft_id, question_revision, return_revision, draft_version,
              answer, answered_by)
  ON plan_review_answers TO app_runtime;
`.execute(db);
}
