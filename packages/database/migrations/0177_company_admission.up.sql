/**
 * ADR-0194: pause and resume admission of new task runs for one company.
 *
 * - `company_admission_decisions`: an append-only record of pause and resume decisions. The latest
 *   row (highest `generation`) is the company's admission state; a company with no row admits
 *   runs (every existing company). `generation` is the compare-and-set token (If-Match; "0" while
 *   no decision exists): the database accepts a row only as the next generation of its company and
 *   only when it changes the state.
 * - Serialization with run admission: the guard locks the company row FOR NO KEY UPDATE before
 *   reading the latest generation. Every run admission takes FOR SHARE on the same row and then
 *   reads the latest decision in a later statement, so a start either commits before the pause
 *   (and is reported as in flight) or waits for it and is refused. Already-admitted runs are not
 *   cancelled by a pause.
 * - `companies.status = 'paused'` remains a descriptive label; it does not stop admission.
 * - Writes need an active owner or admin writing as themselves; every active member reads.
 *   Rows are never updated or deleted.
 * - Deferred starts (task_run_intents) refused by a pause fail with `company_paused`; a resume
 *   does not revive them, so delayed work needs fresh authorization.
 *
 * The FKs are declared on an empty table, but the referenced tables are FORCE RLS; relaxed for the
 * owner inside this migration's transaction only (0105, 0125, 0175).
 */
ALTER TABLE companies NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

CREATE TABLE company_admission_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  paused boolean NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  decided_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, company_id, generation),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX company_admission_decisions_latest
  ON company_admission_decisions (tenant_id, company_id, generation DESC);

ALTER TABLE companies FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

CREATE FUNCTION company_admission_decision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_latest record; v_found boolean;
BEGIN
  PERFORM 1 FROM public.companies c
   WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.company_id FOR NO KEY UPDATE;
  SELECT d.generation, d.paused INTO v_latest FROM public.company_admission_decisions d
   WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id
   ORDER BY d.generation DESC LIMIT 1;
  IF NEW.generation IS DISTINCT FROM coalesce(v_latest.generation, 0) + 1 THEN
    RAISE EXCEPTION 'an admission decision is the next generation of its company'
      USING ERRCODE = 'unique_violation';
  END IF;
  IF NEW.paused = coalesce(v_latest.paused, false) THEN
    RAISE EXCEPTION 'an admission decision changes the company''s admission state'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION company_admission_decision_guard() FROM PUBLIC;
CREATE TRIGGER company_admission_decisions_guard BEFORE INSERT ON company_admission_decisions
  FOR EACH ROW EXECUTE FUNCTION company_admission_decision_guard();
CREATE TRIGGER company_admission_decisions_immutable
  BEFORE UPDATE OR DELETE ON company_admission_decisions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE company_admission_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_admission_decisions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON company_admission_decisions FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY company_admission_decisions_read ON company_admission_decisions
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY company_admission_decisions_write ON company_admission_decisions
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND decided_by = auth.current_user_id());
GRANT SELECT ON company_admission_decisions TO app_runtime;
GRANT INSERT (tenant_id, company_id, generation, paused, reason, decided_by)
  ON company_admission_decisions TO app_runtime;

ALTER TABLE task_run_intents DROP CONSTRAINT task_run_intents_failure_code_check;
ALTER TABLE task_run_intents ADD CONSTRAINT task_run_intents_failure_code_check
  CHECK (failure_code IN ('expired','task_changed','author_not_allowed','not_ready',
                          'source_unavailable','publish_gate_unavailable','company_paused'));
