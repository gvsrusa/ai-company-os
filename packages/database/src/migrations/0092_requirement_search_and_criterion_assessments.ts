import { sql, type Kysely } from 'kysely';

/**
 * Requirements in the tenant search, and per-criterion assessments on acceptance receipts
 * (ADR-0105).
 *
 * - requirements (tenant_id, seq): the palette finds `REQ-n` across every project of the tenant;
 *   the existing unique keys lead with the project.
 * - task_acceptance_criterion_assessments: optional, one immutable row per acceptance criterion of
 *   a recorded human acceptance, written in the acceptance's transaction. It is bound to the
 *   criterion's position and text in the receipt's frozen criteria (checked on insert), and says
 *   whether the reviewer recorded it as supported by evidence or left it unassessed. When an
 *   acceptance records any, it records every criterion (checked at commit).
 * - task_acceptance_criterion_evidence: which of that same acceptance's citations support a
 *   criterion. Its foreign key is the citation on the same transition, so only an immutable
 *   citation of the same receipt can be named; one citation may support several criteria. A
 *   supported criterion names at least one, an unassessed one none (checked at commit).
 *
 * Both tables are new and empty: nothing existing is rewritten. Receipts without assessments
 * (every earlier one, and workflow acceptances) read as "criterion assessment not recorded".
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE INDEX requirements_tenant_seq ON requirements (tenant_id, seq);

CREATE TABLE task_acceptance_criterion_assessments (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  transition_id uuid NOT NULL,
  -- Zero-based position in the receipt's acceptance_criteria array.
  position integer NOT NULL CHECK (position BETWEEN 0 AND 99),
  criterion text NOT NULL CHECK (length(criterion) BETWEEN 1 AND 2000),
  assessment text NOT NULL CHECK (assessment IN ('supported','unassessed')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transition_id, position),
  FOREIGN KEY (tenant_id, transition_id) REFERENCES task_acceptance_receipts (tenant_id, transition_id),
  FOREIGN KEY (tenant_id, company_id, task_id, transition_id)
    REFERENCES task_transitions (tenant_id, company_id, task_id, id)
);

CREATE TABLE task_acceptance_criterion_evidence (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  transition_id uuid NOT NULL,
  position integer NOT NULL,
  evidence_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transition_id, position, evidence_id),
  FOREIGN KEY (tenant_id, transition_id, position)
    REFERENCES task_acceptance_criterion_assessments (tenant_id, transition_id, position),
  -- Only a citation of the same acceptance (and so of the same receipt).
  FOREIGN KEY (tenant_id, transition_id, evidence_id)
    REFERENCES task_transition_evidence (tenant_id, transition_id, evidence_id),
  FOREIGN KEY (tenant_id, company_id, task_id, transition_id)
    REFERENCES task_transitions (tenant_id, company_id, task_id, id)
);

-- An assessment belongs to a reviewed acceptance's receipt written in this transaction, by its
-- reviewer, and names a criterion by the position and text the receipt froze.
CREATE FUNCTION task_acceptance_criterion_assessment_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM task_acceptance_receipts r
                  WHERE r.tenant_id = NEW.tenant_id AND r.transition_id = NEW.transition_id
                    AND r.task_id = NEW.task_id AND r.company_id = NEW.company_id
                    AND r.source = 'review' AND r.reviewer_id = NEW.created_by
                    AND r.created_at = now()
                    AND r.acceptance_criteria ->> NEW.position = NEW.criterion) THEN
    RAISE EXCEPTION 'a criterion assessment names a criterion of a receipt its reviewer wrote in this transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER task_acceptance_criterion_assessments_check
  BEFORE INSERT ON task_acceptance_criterion_assessments
  FOR EACH ROW EXECUTE FUNCTION task_acceptance_criterion_assessment_check();

CREATE FUNCTION task_acceptance_criterion_evidence_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM task_acceptance_criterion_assessments a
                  WHERE a.tenant_id = NEW.tenant_id AND a.transition_id = NEW.transition_id
                    AND a.position = NEW.position AND a.assessment = 'supported'
                    AND a.created_by = NEW.created_by AND a.created_at = now()) THEN
    RAISE EXCEPTION 'only a supported criterion assessed in this transaction names evidence'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER task_acceptance_criterion_evidence_check
  BEFORE INSERT ON task_acceptance_criterion_evidence
  FOR EACH ROW EXECUTE FUNCTION task_acceptance_criterion_evidence_check();

-- At commit: an acceptance that assesses any criterion assesses all of them, and every supported
-- criterion names evidence.
CREATE FUNCTION task_acceptance_criterion_assessments_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  expected integer;
  got integer;
BEGIN
  SELECT jsonb_array_length(r.acceptance_criteria) INTO expected FROM task_acceptance_receipts r
   WHERE r.tenant_id = NEW.tenant_id AND r.transition_id = NEW.transition_id;
  SELECT count(*) INTO got FROM task_acceptance_criterion_assessments a
   WHERE a.tenant_id = NEW.tenant_id AND a.transition_id = NEW.transition_id;
  IF got IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'an acceptance that assesses criteria assesses every one (% of %)', got, expected
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.assessment = 'supported' AND NOT EXISTS (
       SELECT 1 FROM task_acceptance_criterion_evidence e
        WHERE e.tenant_id = NEW.tenant_id AND e.transition_id = NEW.transition_id
          AND e.position = NEW.position) THEN
    RAISE EXCEPTION 'a supported criterion names the evidence that supports it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER task_acceptance_criterion_assessments_complete
  AFTER INSERT ON task_acceptance_criterion_assessments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION task_acceptance_criterion_assessments_complete();

CREATE TRIGGER task_acceptance_criterion_assessments_immutable
  BEFORE UPDATE OR DELETE ON task_acceptance_criterion_assessments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER task_acceptance_criterion_evidence_immutable
  BEFORE UPDATE OR DELETE ON task_acceptance_criterion_evidence
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE task_acceptance_criterion_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_acceptance_criterion_assessments FORCE ROW LEVEL SECURITY;
CREATE POLICY task_acceptance_criterion_assessments_read ON task_acceptance_criterion_assessments
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY task_acceptance_criterion_assessments_insert ON task_acceptance_criterion_assessments
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
REVOKE ALL ON task_acceptance_criterion_assessments FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON task_acceptance_criterion_assessments TO app_runtime;

ALTER TABLE task_acceptance_criterion_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_acceptance_criterion_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY task_acceptance_criterion_evidence_read ON task_acceptance_criterion_evidence
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY task_acceptance_criterion_evidence_insert ON task_acceptance_criterion_evidence
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
REVOKE ALL ON task_acceptance_criterion_evidence FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON task_acceptance_criterion_evidence TO app_runtime;
`.execute(db);
}
