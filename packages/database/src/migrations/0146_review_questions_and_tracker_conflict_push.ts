import { sql, type Kysely } from 'kysely';

/**
 * ADR-0163: a second opinion during task review, and a browser alert for tracker conflicts.
 *
 * `task_review_questions`: a task's named reviewer asks one teammate about one cited record of the
 * task (a run of the task, or an evidence record of the task, its runs or its pull requests) while
 * they keep the decision. Bound at insert (trigger) to the review it was asked in: the task is in
 * review, the asker is its named reviewer, `review_transition_id` is the task's latest move into
 * review (so a later review, even with the same reviewer, never revives it), and the teammate is
 * an active owner, admin or member other than the reviewer. At most one open question per review,
 * teammate and cited record. A question is final once it leaves `open`:
 *
 * - `answered`: once, by the teammate, while the task is still in that very review with that
 *   reviewer. The answer conveys no authority: nothing reads it to decide the review.
 * - `withdrawn`: by the reviewer.
 * - `ended`: only by the trigger on `tasks`, in the same statement that ends the review (the task
 *   leaves `in_review`) or hands it to another reviewer. It runs as a narrow definer, so it ends the
 *   questions whoever moved the task.
 *
 * Rows are never deleted: the exchange stays in the task's history. Question and answer are plain
 * text; the API keeps them out of events, audit metadata and notifications.
 *
 * Push: `tracker_conflict` joins the kinds a subscription may ask for (up to 13); no existing
 * subscription gains it. Its deliveries are about one stored conflict (`record_type =
 * 'tracker_conflict'`) and its episode is that conflict (`tracker_conflict:<id>`), so one
 * subscription is alerted at most once per conflict (the existing unique (subscription, episode)).
 *
 * A new, empty table; push constraints only widen, so existing rows satisfy them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The FKs below are created on an empty table, but the referenced tables are FORCE RLS;
-- relaxed for the owner inside this migration's transaction only (0105, 0136).
ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE task_transitions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE evidence_records NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

CREATE TABLE task_review_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  review_transition_id uuid NOT NULL,
  reviewer_user_id uuid NOT NULL,
  assignee_user_id uuid NOT NULL,
  run_id uuid,
  evidence_id uuid,
  question text NOT NULL CHECK (length(question) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','withdrawn','ended')),
  answer text CHECK (length(answer) BETWEEN 1 AND 4000),
  answered_at timestamptz,
  end_reason text CHECK (end_reason IN ('withdrawn','review_ended','reviewer_changed')),
  ended_at timestamptz,
  ended_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, review_transition_id)
    REFERENCES task_transitions (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, reviewer_user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, assignee_user_id) REFERENCES memberships (tenant_id, user_id),
  CHECK ((run_id IS NULL) <> (evidence_id IS NULL)),
  CHECK (assignee_user_id <> reviewer_user_id),
  CHECK ((status = 'answered') = (answer IS NOT NULL AND answered_at IS NOT NULL)),
  CHECK ((status IN ('withdrawn','ended')) = (ended_at IS NOT NULL AND end_reason IS NOT NULL)),
  CHECK ((status = 'withdrawn') = (end_reason IS NOT DISTINCT FROM 'withdrawn')),
  CHECK (status <> 'withdrawn' OR ended_by = reviewer_user_id)
);
CREATE UNIQUE INDEX task_review_questions_one_open ON task_review_questions
  (tenant_id, review_transition_id, assignee_user_id, coalesce(run_id, evidence_id))
  WHERE status = 'open';
CREATE INDEX task_review_questions_assignee_open ON task_review_questions (tenant_id, assignee_user_id)
  WHERE status = 'open';
CREATE INDEX task_review_questions_task_idx ON task_review_questions (tenant_id, task_id, created_at);

ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE task_transitions FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE evidence_records FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

-- The task's latest move into review (the review the task is in now, when it is in review).
-- plpgsql, so creating it plans nothing against the FORCE RLS table (the caller's RLS applies).
CREATE FUNCTION task_review_transition(p_tenant uuid, p_task uuid) RETURNS uuid
  LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (SELECT x.id FROM task_transitions x
           WHERE x.tenant_id = p_tenant AND x.task_id = p_task AND x.to_state = 'in_review'
           ORDER BY x.created_at DESC, x.id DESC LIMIT 1);
END $$;
REVOKE ALL ON FUNCTION task_review_transition(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION task_review_transition(uuid, uuid) TO app_runtime;

CREATE FUNCTION task_review_question_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t record; m record; ok boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT state, reviewer_user_id INTO t FROM tasks
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.task_id;
    IF t.state IS DISTINCT FROM 'in_review' OR t.reviewer_user_id IS DISTINCT FROM NEW.reviewer_user_id
       OR task_review_transition(NEW.tenant_id, NEW.task_id) IS DISTINCT FROM NEW.review_transition_id THEN
      RAISE EXCEPTION 'a review question is asked by the named reviewer of the review the task is in'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT role, state INTO m FROM memberships
     WHERE tenant_id = NEW.tenant_id AND user_id = NEW.assignee_user_id;
    IF m.state IS DISTINCT FROM 'active' OR m.role NOT IN ('owner','admin','member') THEN
      RAISE EXCEPTION 'a review question goes to an active teammate who may write'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.evidence_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1 FROM evidence_records e
         WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.evidence_id
           AND ((e.subject_type = 'task' AND e.subject_id = NEW.task_id)
             OR (e.subject_type = 'run' AND e.subject_id IN
                   (SELECT r.id FROM agent_runs r WHERE r.tenant_id = NEW.tenant_id AND r.task_id = NEW.task_id))
             OR (e.subject_type = 'pull_request' AND e.subject_id IN
                   (SELECT p.id FROM pull_requests p WHERE p.tenant_id = NEW.tenant_id AND p.task_id = NEW.task_id)))
      ) INTO ok;
      IF NOT ok THEN
        RAISE EXCEPTION 'cited evidence belongs to the task, its runs or its pull requests'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.status := 'open';
    NEW.answer := NULL; NEW.answered_at := NULL;
    NEW.end_reason := NULL; NEW.ended_at := NULL; NEW.ended_by := NULL;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.review_transition_id, NEW.reviewer_user_id,
      NEW.assignee_user_id, NEW.run_id, NEW.evidence_id, NEW.question, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.review_transition_id,
      OLD.reviewer_user_id, OLD.assignee_user_id, OLD.run_id, OLD.evidence_id, OLD.question, OLD.created_at) THEN
    RAISE EXCEPTION 'a review question keeps its review, people, citation and text'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'open' THEN
    RAISE EXCEPTION 'a % review question is final', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'answered' THEN
    SELECT state, reviewer_user_id INTO t FROM tasks
     WHERE tenant_id = NEW.tenant_id AND id = NEW.task_id;
    IF NEW.assignee_user_id IS DISTINCT FROM auth.current_user_id()
       OR t.state IS DISTINCT FROM 'in_review' OR t.reviewer_user_id IS DISTINCT FROM NEW.reviewer_user_id
       OR task_review_transition(NEW.tenant_id, NEW.task_id) IS DISTINCT FROM NEW.review_transition_id THEN
      RAISE EXCEPTION 'a review question is answered by its teammate while that review is open'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.answered_at := clock_timestamp();
    NEW.end_reason := NULL; NEW.ended_at := NULL; NEW.ended_by := NULL;
  ELSIF NEW.status = 'withdrawn' THEN
    IF NEW.reviewer_user_id IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'only the reviewer who asked withdraws a review question'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.answer := NULL; NEW.answered_at := NULL;
    NEW.end_reason := 'withdrawn'; NEW.ended_by := NEW.reviewer_user_id;
    NEW.ended_at := clock_timestamp();
  ELSIF NEW.status = 'ended' THEN
    IF current_setting('app.definer', true) IS DISTINCT FROM 'review-question-end' THEN
      RAISE EXCEPTION 'a review question ends only with its review' USING ERRCODE = 'check_violation';
    END IF;
    NEW.answer := NULL; NEW.answered_at := NULL; NEW.ended_by := NULL;
    NEW.ended_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION task_review_question_guard() FROM PUBLIC;
CREATE TRIGGER task_review_questions_guard BEFORE INSERT OR UPDATE ON task_review_questions
  FOR EACH ROW EXECUTE FUNCTION task_review_question_guard();
CREATE TRIGGER task_review_questions_no_delete BEFORE DELETE ON task_review_questions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE task_review_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_review_questions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON task_review_questions FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY task_review_questions_read ON task_review_questions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Asked by the named reviewer, as themselves.
CREATE POLICY task_review_questions_insert ON task_review_questions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND reviewer_user_id = auth.current_user_id());
-- Answered by the teammate, or withdrawn by the reviewer; the guard decides which.
CREATE POLICY task_review_questions_update ON task_review_questions FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND auth.current_user_id() IN (assignee_user_id, reviewer_user_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND auth.current_user_id() IN (assignee_user_id, reviewer_user_id));
GRANT SELECT ON task_review_questions TO app_runtime;
GRANT INSERT (tenant_id, company_id, task_id, review_transition_id, reviewer_user_id, assignee_user_id,
              run_id, evidence_id, question)
  ON task_review_questions TO app_runtime;
GRANT UPDATE (status, answer) ON task_review_questions TO app_runtime;

-- The review ended or changed hands: its open questions end in the same statement, whoever moved
-- the task (a narrow definer, as in 0079's run-task-owner).
CREATE POLICY task_review_questions_end ON task_review_questions FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'review-question-end')
  WITH CHECK (current_setting('app.definer', true) = 'review-question-end');
CREATE FUNCTION task_review_questions_end() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM set_config('app.definer', 'review-question-end', true);
  UPDATE public.task_review_questions
     SET status = 'ended',
         end_reason = CASE WHEN NEW.state <> 'in_review' THEN 'review_ended' ELSE 'reviewer_changed' END
   WHERE tenant_id = NEW.tenant_id AND task_id = NEW.id AND status = 'open';
  PERFORM set_config('app.definer', '', true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION task_review_questions_end() FROM PUBLIC;
CREATE TRIGGER tasks_end_review_questions AFTER UPDATE OF state, reviewer_user_id ON tasks
  FOR EACH ROW
  WHEN (OLD.state = 'in_review'
        AND (NEW.state IS DISTINCT FROM OLD.state
             OR NEW.reviewer_user_id IS DISTINCT FROM OLD.reviewer_user_id))
  EXECUTE FUNCTION task_review_questions_end();

-- ------------------------------------------------------------------ push: tracker_conflict
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 13
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready','plan_failed',
                     'rework_requested','capability_question','run_outcome_unknown',
                     'tracker_conflict']::text[]);
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed',
           'rework_requested','capability_question','run_outcome_unknown','tracker_conflict'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_type_check CHECK (record_type IN
  ('task','change_proposal','access_grant','capability_request','approval_request','deployment',
   'consumer_migration','plan_draft','agent_run','tracker_conflict'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind IN ('plan_ready','plan_failed')) = (record_type = 'plan_draft')
  AND (kind = 'run_outcome_unknown') = (record_type = 'agent_run')
  AND (kind <> 'run_outcome_unknown' OR episode ~ '^outcome_unknown:[0-9a-f-]{36}$')
  AND (kind = 'tracker_conflict') = (record_type = 'tracker_conflict')
  AND (kind <> 'tracker_conflict' OR episode = 'tracker_conflict:' || record_id::text)
  AND (kind <> 'rework_requested' OR record_type = 'task')
  AND (kind <> 'rework_requested' OR episode ~ '^rework:[0-9a-f-]{36}$')
  AND (kind <> 'capability_question' OR record_type = 'capability_request')
  AND (kind <> 'capability_question'
       OR episode ~ '^question:[0-9a-f-]{36}:([0-9a-f-]{36}|requester)$'
       OR episode ~ '^stranded:[0-9a-f-]{36}:([0-9a-f-]{36}|requester):([0-9a-f-]{36}|role_cannot_answer|not_a_member|invited)$'));
`.execute(db);
}
