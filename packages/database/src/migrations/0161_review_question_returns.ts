import { sql, type Kysely } from 'kysely';

/**
 * ADR-0178: "Return to reviewer". The teammate asked a review question may be the wrong person to
 * answer it even while they can still answer. The current assignee of an open question of the
 * review the task is in now returns it with a short reason, once; the question stays open (it
 * still ends with its review) but can no longer be answered, and the reviewer may ask the same
 * question about the same record of someone else ("Ask someone else", 0155), which needed the
 * teammate to have lost eligibility until now.
 *
 * - `return_reason` / `returned_at`: set together, once, only by the question's assignee (as
 *   themselves), only while it is open and the task is still in that very review with that
 *   reviewer. Never changed or cleared afterwards. A returned question cannot be answered.
 * - The successor guard (0155) also accepts a question returned by its teammate: the same review,
 *   reviewer, citation and text, withdrawn in the same transaction, asked of someone else; still
 *   at most one successor per question.
 *
 * The reason is plain text kept on the question (the authenticated discussion); the API keeps it
 * out of events, audit metadata, My Work rows and notifications.
 *
 * Two nullable columns on an existing table; every existing row has neither, which satisfies the
 * new check. plpgsql only: nothing is planned against FORCE RLS tables at create time.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE task_review_questions
  ADD COLUMN return_reason text CHECK (length(return_reason) BETWEEN 1 AND 500),
  ADD COLUMN returned_at timestamptz;
ALTER TABLE task_review_questions ADD CONSTRAINT task_review_questions_return_pair
  CHECK ((return_reason IS NULL) = (returned_at IS NULL));

CREATE FUNCTION task_review_question_return_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.return_reason := NULL; NEW.returned_at := NULL;
    RETURN NEW;
  END IF;
  IF (NEW.return_reason, NEW.returned_at) IS DISTINCT FROM (OLD.return_reason, OLD.returned_at) THEN
    IF OLD.return_reason IS NOT NULL OR NEW.return_reason IS NULL THEN
      RAISE EXCEPTION 'a review question is returned once and stays returned'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT state, reviewer_user_id INTO t FROM tasks
     WHERE tenant_id = NEW.tenant_id AND id = NEW.task_id;
    IF OLD.status <> 'open' OR NEW.status <> 'open'
       OR NEW.assignee_user_id IS DISTINCT FROM auth.current_user_id()
       OR t.state IS DISTINCT FROM 'in_review' OR t.reviewer_user_id IS DISTINCT FROM NEW.reviewer_user_id
       OR task_review_transition(NEW.tenant_id, NEW.task_id) IS DISTINCT FROM NEW.review_transition_id THEN
      RAISE EXCEPTION 'a review question is returned by its teammate while it is open in that review'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.returned_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.return_reason IS NOT NULL AND NEW.status = 'answered' THEN
    RAISE EXCEPTION 'a returned review question is not answered' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION task_review_question_return_guard() FROM PUBLIC;
CREATE TRIGGER task_review_questions_return_guard BEFORE INSERT OR UPDATE ON task_review_questions
  FOR EACH ROW EXECUTE FUNCTION task_review_question_return_guard();
GRANT UPDATE (return_reason) ON task_review_questions TO app_runtime;

-- 0155's successor guard, also accepting a question its teammate returned.
CREATE OR REPLACE FUNCTION task_review_question_successor_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record; m record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.replaces_question_id IS DISTINCT FROM OLD.replaces_question_id THEN
      RAISE EXCEPTION 'a review question keeps the question it replaces'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.replaces_question_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO p FROM task_review_questions
   WHERE tenant_id = NEW.tenant_id AND id = NEW.replaces_question_id;
  IF p.id IS NULL OR p.status IS DISTINCT FROM 'withdrawn' OR p.ended_at < now()
     OR p.task_id IS DISTINCT FROM NEW.task_id
     OR p.review_transition_id IS DISTINCT FROM NEW.review_transition_id
     OR p.reviewer_user_id IS DISTINCT FROM NEW.reviewer_user_id
     OR p.run_id IS DISTINCT FROM NEW.run_id OR p.evidence_id IS DISTINCT FROM NEW.evidence_id
     OR p.question IS DISTINCT FROM NEW.question
     OR p.assignee_user_id = NEW.assignee_user_id THEN
    RAISE EXCEPTION 'a successor asks the same question, withdrawn in this transaction, of someone else'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p.return_reason IS NOT NULL THEN RETURN NEW; END IF;
  SELECT role, state INTO m FROM memberships
   WHERE tenant_id = NEW.tenant_id AND user_id = p.assignee_user_id;
  IF m.state = 'active' AND m.role IN ('owner','admin','member') THEN
    RAISE EXCEPTION 'only a question whose teammate can no longer answer is asked of someone else'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
`.execute(db);
}
