import { sql, type Kysely } from 'kysely';

/**
 * A reviewed plan repaired against an agreed successor (ADR-0114).
 *
 * - plan_draft_requirement_amendments: a person's decision, while a draft is ready, that the
 *   chosen proposed tasks (task_keys) realize the agreed successor of a requirement the draft was
 *   planned against, instead of that superseded predecessor. It records the predecessor (one of
 *   the draft's own snapshot), the successor as agreed at that moment (id, key, version,
 *   statement), the tasks, the person and the draft version amended. Immutable. The planner's
 *   input snapshot (plan_draft_requirements) is never changed.
 * - At insert (trigger): the draft is ready at exactly that version; the predecessor is in its
 *   snapshot; the successor is the requirement that replaces it (requirements.replaces_id), in the
 *   draft's project, agreed now and matching the recorded key, version and statement; every task
 *   key is a proposed task of the draft, named once.
 * - plan_draft_tasks.requirement_ids may now name, besides the snapshot, a successor an amendment
 *   recorded for that very task. Apply still rechecks every mapped requirement under lock.
 *
 * Only a new table and a replaced trigger function: existing rows are unaffected.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE plan_draft_requirement_amendments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  draft_version integer NOT NULL CHECK (draft_version > 0),
  predecessor_id uuid NOT NULL,
  successor_id uuid NOT NULL,
  successor_key text NOT NULL CHECK (successor_key ~ '^REQ-[1-9][0-9]*$'),
  successor_version integer NOT NULL CHECK (successor_version > 0),
  successor_statement text NOT NULL CHECK (length(successor_statement) BETWEEN 1 AND 2000),
  task_keys text[] NOT NULL CHECK (cardinality(task_keys) BETWEEN 1 AND 100),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CHECK (predecessor_id <> successor_id),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, draft_id, predecessor_id)
    REFERENCES plan_draft_requirements (tenant_id, draft_id, requirement_id),
  FOREIGN KEY (tenant_id, company_id, successor_id)
    REFERENCES requirements (tenant_id, company_id, id)
);
CREATE INDEX plan_draft_requirement_amendments_draft
  ON plan_draft_requirement_amendments (tenant_id, draft_id, created_at, id);

CREATE FUNCTION plan_draft_requirement_amendment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record; s record;
BEGIN
  SELECT status, version, project_id INTO d FROM plan_drafts
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.draft_id;
  IF d.status IS DISTINCT FROM 'ready' OR d.version IS DISTINCT FROM NEW.draft_version THEN
    RAISE EXCEPTION 'a plan is amended only while ready, at its current version'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT project_id, status, version, key, statement, replaces_id INTO s FROM requirements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.successor_id;
  IF s.replaces_id IS DISTINCT FROM NEW.predecessor_id OR s.project_id IS DISTINCT FROM d.project_id
     OR s.status IS DISTINCT FROM 'agreed'
     OR (s.version, s.key, s.statement) IS DISTINCT FROM
        (NEW.successor_version, NEW.successor_key, NEW.successor_statement) THEN
    RAISE EXCEPTION 'an amendment names the agreed successor of the predecessor, as it is'
      USING ERRCODE = 'check_violation';
  END IF;
  IF cardinality(NEW.task_keys) <> (SELECT count(DISTINCT k) FROM unnest(NEW.task_keys) k)
     OR EXISTS (SELECT 1 FROM unnest(NEW.task_keys) k
                 WHERE NOT EXISTS (SELECT 1 FROM plan_draft_tasks t
                                    WHERE t.tenant_id = NEW.tenant_id AND t.draft_id = NEW.draft_id
                                      AND t.key = k)) THEN
    RAISE EXCEPTION 'an amendment names proposed tasks of its draft, each once'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER plan_draft_requirement_amendments_guard
  BEFORE INSERT ON plan_draft_requirement_amendments
  FOR EACH ROW EXECUTE FUNCTION plan_draft_requirement_amendment_guard();
CREATE TRIGGER plan_draft_requirement_amendments_immutable
  BEFORE UPDATE OR DELETE ON plan_draft_requirement_amendments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE plan_draft_requirement_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_draft_requirement_amendments FORCE ROW LEVEL SECURITY;
CREATE POLICY plan_draft_requirement_amendments_read ON plan_draft_requirement_amendments
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY plan_draft_requirement_amendments_insert ON plan_draft_requirement_amendments
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));
-- The planning run writes proposed tasks through the guard below; it sees only its own draft's.
CREATE POLICY plan_draft_requirement_amendments_worker_read ON plan_draft_requirement_amendments
  FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND EXISTS (SELECT 1 FROM plan_drafts d
                      WHERE d.tenant_id = plan_draft_requirement_amendments.tenant_id
                        AND d.id = plan_draft_requirement_amendments.draft_id
                        AND d.planning_run_id = auth.current_run_id()));
REVOKE ALL ON plan_draft_requirement_amendments FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON plan_draft_requirement_amendments TO app_runtime;
GRANT SELECT ON plan_draft_requirement_amendments TO aicos_worker;

-- A proposed task maps to its draft's snapshot, or to a successor amended for that very task.
CREATE OR REPLACE FUNCTION plan_draft_task_requirements_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(NEW.requirement_ids) <> (SELECT count(DISTINCT x) FROM unnest(NEW.requirement_ids) x) THEN
    RAISE EXCEPTION 'a proposed task names each requirement once' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(NEW.requirement_ids) x
              WHERE NOT EXISTS (SELECT 1 FROM plan_draft_requirements r
                                 WHERE r.tenant_id = NEW.tenant_id AND r.draft_id = NEW.draft_id
                                   AND r.requirement_id = x)
                AND NOT EXISTS (SELECT 1 FROM plan_draft_requirement_amendments a
                                 WHERE a.tenant_id = NEW.tenant_id AND a.draft_id = NEW.draft_id
                                   AND a.successor_id = x AND NEW.key = ANY (a.task_keys))) THEN
    RAISE EXCEPTION 'a proposed task maps only to requirements selected for its draft, or a successor amended for it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
`.execute(db);
}
