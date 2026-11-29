import { sql, type Kysely } from 'kysely';

/**
 * ADR-0172: answered review questions in My Work, and stranded questions asked of someone else.
 *
 * `task_review_answer_reads`: the reviewer who asked a question marks its answer seen, for
 * themselves only. One row per (question, reader), keyed by the immutable question id, so a repeat
 * (a second tab) changes nothing. Accepted only for an answered question asked by that reader.
 * Rows are immutable; a person reads and writes only their own. Nothing else (opening My Work, a
 * push) writes one. Whether an unseen answer is shown is derived on every read from the question,
 * the task's current review and the reader's current authority; a mark never grants anything.
 *
 * `task_review_questions.replaces_question_id`: "Ask someone else". When the teammate asked can no
 * longer answer (suspended, gone, or in a role that cannot write), the reviewer withdraws the
 * question and asks the same text about the same record of another teammate in one transaction.
 * The successor is a new question (a new id: a fresh notification episode) linked to the one it
 * replaces; the original keeps its assignee, text and history. The database accepts a successor
 * only for a question withdrawn in that same transaction, of the same review, reviewer, citation
 * and text, whose teammate is not an active owner, admin or member, asked of someone else; at most
 * one successor per question. The existing one-open-question rule (0146) still applies, so a
 * duplicate successor fails and the transaction (the withdrawal with it) rolls back.
 *
 * A new, empty table and a nullable column; existing rows satisfy every rule.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The FKs below are validated against FORCE RLS tables; relaxed for the owner inside this
-- migration's transaction only (0105, 0146).
ALTER TABLE task_review_questions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

ALTER TABLE task_review_questions ADD COLUMN replaces_question_id uuid;
ALTER TABLE task_review_questions ADD CONSTRAINT task_review_questions_replaces_fk
  FOREIGN KEY (tenant_id, company_id, task_id, replaces_question_id)
  REFERENCES task_review_questions (tenant_id, company_id, task_id, id);
ALTER TABLE task_review_questions ADD CONSTRAINT task_review_questions_replaces_other
  CHECK (replaces_question_id IS DISTINCT FROM id);
CREATE UNIQUE INDEX task_review_questions_one_successor ON task_review_questions
  (tenant_id, replaces_question_id) WHERE replaces_question_id IS NOT NULL;

CREATE TABLE task_review_answer_reads (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  question_id uuid NOT NULL,
  user_id uuid NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, question_id, user_id),
  FOREIGN KEY (tenant_id, company_id, task_id, question_id)
    REFERENCES task_review_questions (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

ALTER TABLE task_review_questions FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

-- A successor is the same question, withdrawn in this transaction from a teammate who can no
-- longer answer it, asked of another teammate (the 0146 guard checks the review and the teammate).
-- plpgsql: nothing is planned at create time; the caller's RLS applies when it runs.
CREATE FUNCTION task_review_question_successor_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  SELECT role, state INTO m FROM memberships
   WHERE tenant_id = NEW.tenant_id AND user_id = p.assignee_user_id;
  IF m.state = 'active' AND m.role IN ('owner','admin','member') THEN
    RAISE EXCEPTION 'only a question whose teammate can no longer answer is asked of someone else'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION task_review_question_successor_guard() FROM PUBLIC;
CREATE TRIGGER task_review_questions_successor_guard BEFORE INSERT OR UPDATE ON task_review_questions
  FOR EACH ROW EXECUTE FUNCTION task_review_question_successor_guard();
GRANT INSERT (replaces_question_id) ON task_review_questions TO app_runtime;

CREATE FUNCTION task_review_answer_read_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM task_review_questions q
                  WHERE q.tenant_id = NEW.tenant_id AND q.company_id = NEW.company_id
                    AND q.task_id = NEW.task_id AND q.id = NEW.question_id
                    AND q.status = 'answered' AND q.reviewer_user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'only the reviewer who asked marks an answer seen'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seen_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION task_review_answer_read_guard() FROM PUBLIC;
CREATE TRIGGER task_review_answer_reads_guard BEFORE INSERT ON task_review_answer_reads
  FOR EACH ROW EXECUTE FUNCTION task_review_answer_read_guard();
CREATE TRIGGER task_review_answer_reads_immutable BEFORE UPDATE OR DELETE ON task_review_answer_reads
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE task_review_answer_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_review_answer_reads FORCE ROW LEVEL SECURITY;
REVOKE ALL ON task_review_answer_reads FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY task_review_answer_reads_read ON task_review_answer_reads FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id());
CREATE POLICY task_review_answer_reads_insert ON task_review_answer_reads FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
GRANT SELECT ON task_review_answer_reads TO app_runtime;
GRANT INSERT (tenant_id, company_id, task_id, question_id, user_id) ON task_review_answer_reads
  TO app_runtime;
`.execute(db);
}
