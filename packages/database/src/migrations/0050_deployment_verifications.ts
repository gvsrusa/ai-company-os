import { sql, type Kysely } from 'kysely';

/**
 * Post-release verification of a deployment (ADR-0064).
 *
 * - signals.environment: the environment a signal was reported from, set when it is recorded
 *   (API or webhook), never changed (no UPDATE grant). NULL means "not reported", not "any".
 * - deployment_verification_links: one immutable row per signal or remediation change record a
 *   person links to the exact deployment meant to fix or carry it. The linked record must
 *   belong to the deployment's application (a change record through its signal), and a signal
 *   reported from an environment must match the deployment's environment. Linking changes
 *   nothing about the signal or change record: incident closure keeps its own rules.
 * - deployment_verifications: one immutable row per post-release check — what was checked, when
 *   it was observed (not before the deployment finished, not in the future), the outcome
 *   (verified | failed) and evidence URLs. A correction is a new row naming the row it corrects
 *   (each row is corrected at most once); the corrected row stays as history. Only a deployment
 *   that went live (succeeded, or rolled back after succeeding) can be checked. A deployment
 *   with no uncorrected check is `unknown`: nothing is inferred from timing.
 * - deployment_verification_evidence: evidence records a check cites. Each must be evidence of
 *   a change record linked to the same deployment (the API rejects anything else with 422).
 * - Any active member reads; inserting is recorded as the inserting person (the API additionally
 *   requires `signal.write`). Rows are never updated or deleted.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE signals ADD COLUMN environment text
  CHECK (environment IN ('development','staging','production'));

-- ------------------------------------------------------------------ links
CREATE TABLE deployment_verification_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  deployment_id uuid NOT NULL,
  signal_id uuid,
  change_record_id uuid,
  note text CHECK (length(note) BETWEEN 1 AND 2000),
  linked_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, deployment_id) REFERENCES deployments (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, signal_id) REFERENCES signals (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, change_record_id) REFERENCES change_records (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, linked_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((signal_id IS NULL) <> (change_record_id IS NULL))
);
CREATE UNIQUE INDEX deployment_verification_links_signal
  ON deployment_verification_links (tenant_id, deployment_id, signal_id) WHERE signal_id IS NOT NULL;
CREATE UNIQUE INDEX deployment_verification_links_change
  ON deployment_verification_links (tenant_id, deployment_id, change_record_id) WHERE change_record_id IS NOT NULL;
CREATE INDEX deployment_verification_links_signal_idx
  ON deployment_verification_links (tenant_id, signal_id) WHERE signal_id IS NOT NULL;

CREATE FUNCTION deployment_verification_link_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d_app uuid;
  d_env text;
  s_app uuid;
  s_env text;
BEGIN
  SELECT application_id, environment INTO d_app, d_env FROM deployments
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.deployment_id;
  IF NEW.signal_id IS NOT NULL THEN
    SELECT application_id, environment INTO s_app, s_env FROM signals
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.signal_id;
  ELSE
    SELECT s.application_id, s.environment INTO s_app, s_env
      FROM change_records r JOIN signals s ON s.tenant_id = r.tenant_id AND s.id = r.signal_id
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.id = NEW.change_record_id;
  END IF;
  IF s_app IS DISTINCT FROM d_app THEN
    RAISE EXCEPTION 'a linked record belongs to the deployment''s application' USING ERRCODE = 'check_violation';
  END IF;
  IF s_env IS NOT NULL AND s_env <> d_env THEN
    RAISE EXCEPTION 'a linked record reported from another environment' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deployment_verification_links_guard BEFORE INSERT ON deployment_verification_links
  FOR EACH ROW EXECUTE FUNCTION deployment_verification_link_guard();
CREATE TRIGGER deployment_verification_links_immutable BEFORE UPDATE OR DELETE ON deployment_verification_links
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ checks
CREATE TABLE deployment_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  deployment_id uuid NOT NULL,
  checked text NOT NULL CHECK (length(checked) BETWEEN 1 AND 2000),
  observed_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('verified','failed')),
  evidence_urls text[] NOT NULL DEFAULT '{}' CHECK (cardinality(evidence_urls) <= 10),
  corrects_id uuid,
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, deployment_id, id),
  FOREIGN KEY (tenant_id, company_id, deployment_id) REFERENCES deployments (tenant_id, company_id, id),
  -- A correction names an earlier check of the same deployment.
  FOREIGN KEY (tenant_id, company_id, deployment_id, corrects_id)
    REFERENCES deployment_verifications (tenant_id, company_id, deployment_id, id),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES memberships (tenant_id, user_id),
  CHECK (corrects_id IS DISTINCT FROM id),
  CHECK (observed_at <= created_at + interval '5 minutes')
);
CREATE UNIQUE INDEX deployment_verifications_corrected_once
  ON deployment_verifications (tenant_id, corrects_id) WHERE corrects_id IS NOT NULL;
CREATE INDEX deployment_verifications_deployment_idx
  ON deployment_verifications (tenant_id, deployment_id, observed_at DESC, created_at DESC);

CREATE FUNCTION deployment_verification_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d record;
  u text;
BEGIN
  SELECT status, finished_at INTO d FROM deployments
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.deployment_id;
  IF d.status NOT IN ('succeeded','rolled_back') OR d.finished_at IS NULL THEN
    RAISE EXCEPTION 'only a deployment that went live is verified' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.observed_at < d.finished_at THEN
    RAISE EXCEPTION 'a post-release check is observed after the deployment finished' USING ERRCODE = 'check_violation';
  END IF;
  FOREACH u IN ARRAY NEW.evidence_urls LOOP
    IF length(u) > 500 OR u !~ '^https?://[^[:space:]]+$' THEN
      RAISE EXCEPTION 'evidence URLs are http(s) links' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER deployment_verifications_guard BEFORE INSERT ON deployment_verifications
  FOR EACH ROW EXECUTE FUNCTION deployment_verification_guard();
CREATE TRIGGER deployment_verifications_immutable BEFORE UPDATE OR DELETE ON deployment_verifications
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ evidence cited by a check
CREATE TABLE deployment_verification_evidence (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  verification_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, verification_id, evidence_id),
  FOREIGN KEY (tenant_id, company_id, verification_id) REFERENCES deployment_verifications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id)
);

CREATE FUNCTION deployment_verification_evidence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM deployment_verifications v
        JOIN evidence_records e ON e.tenant_id = v.tenant_id AND e.id = NEW.evidence_id
        JOIN deployment_verification_links l ON l.tenant_id = v.tenant_id
             AND l.deployment_id = v.deployment_id AND l.change_record_id = e.subject_id
       WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.verification_id
         AND e.subject_type = 'change_record') THEN
    RAISE EXCEPTION 'cited evidence is evidence of a change record linked to the deployment'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deployment_verification_evidence_guard BEFORE INSERT ON deployment_verification_evidence
  FOR EACH ROW EXECUTE FUNCTION deployment_verification_evidence_guard();
CREATE TRIGGER deployment_verification_evidence_immutable BEFORE UPDATE OR DELETE ON deployment_verification_evidence
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS
ALTER TABLE deployment_verification_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployment_verification_links FORCE ROW LEVEL SECURITY;
ALTER TABLE deployment_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployment_verifications FORCE ROW LEVEL SECURITY;
ALTER TABLE deployment_verification_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployment_verification_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY deployment_verification_links_read ON deployment_verification_links FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY deployment_verification_links_insert ON deployment_verification_links FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND linked_by = auth.current_user_id());
CREATE POLICY deployment_verifications_read ON deployment_verifications FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY deployment_verifications_insert ON deployment_verifications FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND recorded_by = auth.current_user_id());
CREATE POLICY deployment_verification_evidence_read ON deployment_verification_evidence FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY deployment_verification_evidence_insert ON deployment_verification_evidence FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM deployment_verifications v
                           WHERE v.tenant_id = deployment_verification_evidence.tenant_id
                             AND v.id = deployment_verification_evidence.verification_id
                             AND v.recorded_by = auth.current_user_id()));

REVOKE ALL ON deployment_verification_links, deployment_verifications, deployment_verification_evidence
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON deployment_verification_links, deployment_verifications,
  deployment_verification_evidence TO app_runtime;
`.execute(db);
}
