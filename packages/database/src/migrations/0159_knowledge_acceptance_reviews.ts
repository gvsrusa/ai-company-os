import { sql, type Kysely } from 'kysely';

/**
 * ADR-0176: a team's review of accepted work after a knowledge correction.
 *
 * `knowledge_acceptance_reviews`: on a row of "Accepted work to revisit" (ADR-0173), a teammate
 * records either "Reviewed: no change needed" with a reason, or "Create follow-up task" (a new
 * backlog task with a human-written title and criteria, created in the same transaction). One
 * immutable row per decision, bound to:
 *
 * - the acceptance transition (its immutable receipt) and the reviewed run that receipt names;
 * - the received version (a committed knowledge receipt of it in that run must exist);
 * - the exact correction shown: the version's direct successor, the lineage head at the time and
 *   whether that head was invalidated, or the version's own invalidation.
 *
 * At most one decision per (version, acceptance, correction): a concurrent second decision fails
 * the unique index, so two teammates never create two follow-ups. A later correction (a new head,
 * or the head invalidated) is a new key, so it is a fresh review; earlier decisions and the
 * acceptance stay as history. The lineage walk and visibility are rechecked by the API; the guard
 * below rechecks the receipt relationship, the direct correction, the head and the order (the
 * acceptance predates the correction), and that a follow-up task was created in this transaction
 * by the decider. Rows are readable only with the version and the head readable (knowledge_items
 * RLS), so a restricted successor hides its decisions too.
 *
 * A new, empty table: existing rows are not changed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The FKs below are validated against FORCE RLS tables; relaxed for the owner inside this
-- migration's transaction only (0105, 0146, 0155).
ALTER TABLE knowledge_items NO FORCE ROW LEVEL SECURITY;
ALTER TABLE task_acceptance_receipts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

CREATE TABLE knowledge_acceptance_reviews (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  knowledge_item_id uuid NOT NULL,
  transition_id uuid NOT NULL,
  task_id uuid NOT NULL,
  reviewed_run_id uuid NOT NULL,
  correction_kind text NOT NULL CHECK (correction_kind IN ('superseded','invalidated')),
  successor_id uuid,
  head_id uuid,
  head_invalidated boolean NOT NULL DEFAULT false,
  outcome text NOT NULL CHECK (outcome IN ('no_change','follow_up')),
  reason text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 2000),
  follow_up_task_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT knowledge_acceptance_reviews_correction CHECK (
    (correction_kind = 'superseded' AND successor_id IS NOT NULL AND head_id IS NOT NULL)
    OR (correction_kind = 'invalidated' AND successor_id IS NULL AND head_id IS NULL
        AND NOT head_invalidated)),
  CONSTRAINT knowledge_acceptance_reviews_outcome CHECK (
    (outcome = 'no_change' AND reason IS NOT NULL AND follow_up_task_id IS NULL)
    OR (outcome = 'follow_up' AND reason IS NULL AND follow_up_task_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, knowledge_item_id)
    REFERENCES knowledge_items (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, successor_id)
    REFERENCES knowledge_items (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, head_id) REFERENCES knowledge_items (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, task_id, transition_id)
    REFERENCES task_acceptance_receipts (tenant_id, task_id, transition_id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, reviewed_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, follow_up_task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
-- One decision per version, acceptance and correction (the head and its invalidation).
CREATE UNIQUE INDEX knowledge_acceptance_reviews_one ON knowledge_acceptance_reviews
  (tenant_id, knowledge_item_id, transition_id, coalesce(head_id, knowledge_item_id), head_invalidated);
CREATE UNIQUE INDEX knowledge_acceptance_reviews_follow_up ON knowledge_acceptance_reviews
  (tenant_id, follow_up_task_id) WHERE follow_up_task_id IS NOT NULL;

ALTER TABLE knowledge_items FORCE ROW LEVEL SECURITY;
ALTER TABLE task_acceptance_receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

-- plpgsql: nothing is planned at create time; the caller's RLS applies when it runs (a version or
-- head the caller cannot read is not found, so the insert fails).
CREATE FUNCTION knowledge_acceptance_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a record; k record; s record; hd record; t record; corrected timestamptz;
BEGIN
  SELECT * INTO a FROM task_acceptance_receipts
   WHERE tenant_id = NEW.tenant_id AND transition_id = NEW.transition_id;
  IF a.transition_id IS NULL OR a.task_id IS DISTINCT FROM NEW.task_id
     OR a.company_id IS DISTINCT FROM NEW.company_id
     OR a.reviewed_run_id IS DISTINCT FROM NEW.reviewed_run_id THEN
    RAISE EXCEPTION 'a review names an acceptance and the run it reviewed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM knowledge_receipts r
                   JOIN agent_runs ar ON ar.tenant_id = r.tenant_id AND ar.id = r.run_id
                  WHERE r.tenant_id = NEW.tenant_id AND r.run_id = NEW.reviewed_run_id
                    AND r.knowledge_item_id = NEW.knowledge_item_id
                    AND ar.task_id = NEW.task_id) THEN
    RAISE EXCEPTION 'the reviewed run has no receipt of this version'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO k FROM knowledge_items WHERE tenant_id = NEW.tenant_id AND id = NEW.knowledge_item_id;
  IF k.id IS NULL OR k.status IS DISTINCT FROM NEW.correction_kind THEN
    RAISE EXCEPTION 'the version is not corrected as the review says' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.correction_kind = 'superseded' THEN
    SELECT * INTO s FROM knowledge_items WHERE tenant_id = NEW.tenant_id AND id = NEW.successor_id;
    SELECT * INTO hd FROM knowledge_items WHERE tenant_id = NEW.tenant_id AND id = NEW.head_id;
    IF k.superseded_by IS DISTINCT FROM NEW.successor_id OR s.id IS NULL OR hd.id IS NULL
       OR hd.superseded_by IS NOT NULL
       OR (hd.status = 'invalidated') IS DISTINCT FROM NEW.head_invalidated THEN
      RAISE EXCEPTION 'the review names the version''s successor and the lineage head now'
        USING ERRCODE = 'check_violation';
    END IF;
    corrected := s.created_at;
  ELSE
    corrected := k.invalidated_at;
  END IF;
  IF corrected IS NULL OR a.created_at >= corrected THEN
    RAISE EXCEPTION 'only an acceptance recorded before the correction is reviewed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.follow_up_task_id IS NOT NULL THEN
    SELECT * INTO t FROM tasks WHERE tenant_id = NEW.tenant_id AND id = NEW.follow_up_task_id;
    -- now() is the transaction's start: the task was created in this transaction.
    IF t.id IS NULL OR t.created_at IS DISTINCT FROM now() OR t.created_by IS DISTINCT FROM NEW.created_by
       OR t.source IS DISTINCT FROM 'human' THEN
      RAISE EXCEPTION 'a follow-up is a task the reviewer created with the decision'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION knowledge_acceptance_review_guard() FROM PUBLIC;
CREATE TRIGGER knowledge_acceptance_reviews_guard BEFORE INSERT ON knowledge_acceptance_reviews
  FOR EACH ROW EXECUTE FUNCTION knowledge_acceptance_review_guard();
CREATE TRIGGER knowledge_acceptance_reviews_immutable BEFORE UPDATE OR DELETE
  ON knowledge_acceptance_reviews FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE knowledge_acceptance_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_acceptance_reviews FORCE ROW LEVEL SECURITY;
REVOKE ALL ON knowledge_acceptance_reviews FROM PUBLIC, app_runtime, aicos_worker;
-- The item subqueries run under knowledge_items RLS: a version or head the reader cannot read
-- hides the decision.
CREATE POLICY knowledge_acceptance_reviews_read ON knowledge_acceptance_reviews FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM knowledge_items k
                      WHERE k.tenant_id = knowledge_acceptance_reviews.tenant_id
                        AND k.id = knowledge_acceptance_reviews.knowledge_item_id)
         AND (head_id IS NULL
              OR EXISTS (SELECT 1 FROM knowledge_items k
                          WHERE k.tenant_id = knowledge_acceptance_reviews.tenant_id
                            AND k.id = knowledge_acceptance_reviews.head_id)));
CREATE POLICY knowledge_acceptance_reviews_insert ON knowledge_acceptance_reviews FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));
GRANT SELECT ON knowledge_acceptance_reviews TO app_runtime;
GRANT INSERT (tenant_id, company_id, knowledge_item_id, transition_id, task_id, reviewed_run_id,
              correction_kind, successor_id, head_id, head_invalidated, outcome, reason,
              follow_up_task_id, created_by)
  ON knowledge_acceptance_reviews TO app_runtime;
`.execute(db);
}
