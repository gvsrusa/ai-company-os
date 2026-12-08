/**
 * ADR-0238 (Cowork 23a): produce an editable workbook and independently validate it.
 *
 * A production job is bound to one authorized task, one acceptance criterion of the version
 * reviewed, pinned input revisions (22b's source identity: an artifact or one run-file write, with
 * its digest), the employee (and optional pinned skill version) it is produced for, an execution
 * location and limits. The request and the preview the person confirmed are digested; a lost reply
 * replays the same job and a reused key with another request is refused.
 *
 * - `artifact_production_jobs`: the job, its state (queued → leased → validated |
 *   validation_failed | production_failed), the current attempt and its lease.
 * - `artifact_production_dispatches`: one row per attempt (unique per job and attempt). An attempt
 *   whose lease expired is recorded `lost` when the next one is leased; a completion is accepted
 *   only from the attempt holding the live lease (a late or duplicate completion is `superseded`).
 * - `artifact_production_inputs`: the pinned input revisions (immutable).
 * - `artifact_production_outputs`: immutable output provenance: the artifact holding the bytes,
 *   its digest, media type, producer build, the attempt and any stated conversion loss.
 * - `artifact_production_validations`: the validator's receipt (immutable), recorded apart from
 *   the output: build, outcome, every check and the independently expected values.
 * - `artifact_production_reader_receipts`: what an independent reader showed after opening,
 *   recalculating, editing and reopening the delivered workbook (immutable).
 *
 * Artifacts gain the `workbook` (XLSX) and `workbook_csv` kinds; both are served only through the
 * job's task-scoped download, never through the raw artifact read. Legacy `data_export` rules are
 * unchanged. A validated workbook is offered as task evidence (`artifact_production`).
 */
ALTER TABLE artifacts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE artifacts DROP CONSTRAINT artifacts_kind_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_kind_check
  CHECK (kind IN ('screenshot','test_log','diff','file_content','prototype','data_export',
                  'workbook','workbook_csv')) NOT VALID;
ALTER TABLE artifacts DROP CONSTRAINT artifacts_content_type_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_content_type_check
  CHECK (content_type IN ('image/png','text/plain; charset=utf-8','text/html; charset=utf-8',
                          'text/csv; charset=utf-8',
                          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'))
  NOT VALID;
-- Workbook bytes are only ever XLSX; workbook CSVs only CSV.
ALTER TABLE artifacts ADD CONSTRAINT artifacts_workbook_type CHECK (
  (kind <> 'workbook' OR content_type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  AND (kind <> 'workbook_csv' OR content_type = 'text/csv; charset=utf-8')
  AND (content_type <> 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' OR kind = 'workbook')
) NOT VALID;
ALTER TABLE artifacts FORCE ROW LEVEL SECURITY;

ALTER TABLE evidence_records NO FORCE ROW LEVEL SECURITY;
ALTER TABLE evidence_records DROP CONSTRAINT evidence_records_evidence_type_check;
ALTER TABLE evidence_records ADD CONSTRAINT evidence_records_evidence_type_check
  CHECK (evidence_type IN ('contract_snapshot','declaration','contract_test','ci_check','pull_request',
    'run_artifact','approval','consumer_test','provider_test','verification','publication_observation',
    'artifact_production'))
  NOT VALID;
ALTER TABLE evidence_records FORCE ROW LEVEL SECURITY;

CREATE TABLE artifact_production_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  task_version integer NOT NULL CHECK (task_version > 0),
  criterion_position integer NOT NULL CHECK (criterion_position BETWEEN 0 AND 99),
  criterion text NOT NULL CHECK (char_length(criterion) BETWEEN 1 AND 2000),
  format text NOT NULL CHECK (format IN ('xlsx')),
  agent_id uuid NOT NULL,
  skill_key text CHECK (skill_key ~ '^[a-z][a-z0-9-]{1,62}$'),
  skill_version_id uuid,
  location text NOT NULL CHECK (location IN ('platform_network_denied')),
  producer_build text NOT NULL CHECK (producer_build ~ '^[a-z0-9][a-z0-9._@/-]{0,99}$'),
  validator_build text NOT NULL CHECK (validator_build ~ '^[a-z0-9][a-z0-9._@/-]{0,99}$'),
  limits jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
  spec jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
  preview_sha256 text NOT NULL CHECK (preview_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','leased','validated','validation_failed','production_failed')),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 20),
  lease_owner text CHECK (char_length(lease_owner) BETWEEN 1 AND 200),
  lease_expires_at timestamptz,
  failure_reason text CHECK (failure_reason ~ '^[a-z_]{1,40}$'),
  failure_detail text CHECK (char_length(failure_detail) BETWEEN 1 AND 1000),
  requested_by uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, requested_by, idempotency_key),
  CHECK ((state = 'leased') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((state IN ('validated','validation_failed','production_failed')) = (completed_at IS NOT NULL)),
  CHECK ((state = 'production_failed') = (failure_reason IS NOT NULL)),
  CHECK ((skill_key IS NULL) = (skill_version_id IS NULL)),
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX artifact_production_jobs_task ON artifact_production_jobs (tenant_id, task_id, created_at DESC);

CREATE TABLE artifact_production_dispatches (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  job_id uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 20),
  lease_owner text NOT NULL CHECK (char_length(lease_owner) BETWEEN 1 AND 200),
  leased_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz NOT NULL,
  inputs_rehashed boolean NOT NULL DEFAULT false,
  outcome text CHECK (outcome IN ('completed','failed','lost','superseded')),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, job_id, attempt),
  UNIQUE (tenant_id, company_id, job_id, attempt),
  CHECK ((outcome IS NULL) = (finished_at IS NULL)),
  FOREIGN KEY (tenant_id, company_id, job_id)
    REFERENCES artifact_production_jobs (tenant_id, company_id, id) ON DELETE CASCADE
);

CREATE TABLE artifact_production_inputs (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  job_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 3),
  evidence_id uuid NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('artifact', 'run_file')),
  artifact_id uuid NOT NULL,
  run_id uuid,
  event_seq integer CHECK (event_seq >= 0),
  path text CHECK (char_length(path) BETWEEN 1 AND 1024),
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  mime text NOT NULL CHECK (char_length(mime) BETWEEN 1 AND 200),
  size_bytes integer NOT NULL CHECK (size_bytes >= 0),
  PRIMARY KEY (tenant_id, job_id, ordinal),
  CHECK ((source_kind = 'run_file') = (event_seq IS NOT NULL AND path IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, job_id)
    REFERENCES artifact_production_jobs (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, artifact_id) REFERENCES artifacts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id)
);

CREATE TABLE artifact_production_outputs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  job_id uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 20),
  role text NOT NULL CHECK (role IN ('workbook', 'csv')),
  artifact_id uuid NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  mime text NOT NULL CHECK (mime IN ('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                                     'text/csv; charset=utf-8')),
  producer_build text NOT NULL CHECK (producer_build ~ '^[a-z0-9][a-z0-9._@/-]{0,99}$'),
  conversion_loss text[] NOT NULL DEFAULT '{}' CHECK (cardinality(conversion_loss) <= 10),
  summary jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(summary) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  -- One output per role per job: a duplicate completion cannot add a second.
  UNIQUE (tenant_id, job_id, role),
  CHECK ((role = 'workbook') = (mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')),
  CHECK (role = 'csv' OR cardinality(conversion_loss) = 0),
  FOREIGN KEY (tenant_id, company_id, job_id)
    REFERENCES artifact_production_jobs (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, job_id, attempt)
    REFERENCES artifact_production_dispatches (tenant_id, company_id, job_id, attempt),
  FOREIGN KEY (tenant_id, company_id, artifact_id) REFERENCES artifacts (tenant_id, company_id, id)
);
CREATE TRIGGER artifact_production_outputs_immutable BEFORE UPDATE ON artifact_production_outputs
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE artifact_production_validations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  job_id uuid NOT NULL,
  output_id uuid NOT NULL,
  output_sha256 text NOT NULL CHECK (output_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  validator_build text NOT NULL CHECK (validator_build ~ '^[a-z0-9][a-z0-9._@/-]{0,99}$'),
  outcome text NOT NULL CHECK (outcome IN ('passed', 'failed')),
  checks jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'array'),
  expected jsonb CHECK (jsonb_typeof(expected) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, job_id),
  FOREIGN KEY (tenant_id, company_id, job_id)
    REFERENCES artifact_production_jobs (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, output_id)
    REFERENCES artifact_production_outputs (tenant_id, company_id, id)
);
CREATE TRIGGER artifact_production_validations_immutable BEFORE UPDATE ON artifact_production_validations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE artifact_production_reader_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  job_id uuid NOT NULL,
  output_id uuid NOT NULL,
  output_sha256 text NOT NULL CHECK (output_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  reader text NOT NULL CHECK (char_length(reader) BETWEEN 1 AND 100),
  reader_version text NOT NULL CHECK (char_length(reader_version) BETWEEN 1 AND 100),
  recalculated jsonb NOT NULL CHECK (jsonb_typeof(recalculated) = 'object'),
  edit_reopen jsonb NOT NULL CHECK (jsonb_typeof(edit_reopen) = 'object'),
  outcome text NOT NULL CHECK (outcome IN ('passed', 'failed')),
  mismatches jsonb NOT NULL CHECK (jsonb_typeof(mismatches) = 'array'),
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id, job_id)
    REFERENCES artifact_production_jobs (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, output_id)
    REFERENCES artifact_production_outputs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX artifact_production_reader_receipts_job
  ON artifact_production_reader_receipts (tenant_id, job_id, created_at);
CREATE TRIGGER artifact_production_reader_receipts_immutable
  BEFORE UPDATE ON artifact_production_reader_receipts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE artifact_production_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_dispatches FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_inputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_inputs FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_outputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_outputs FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_validations ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_validations FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_reader_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_production_reader_receipts FORCE ROW LEVEL SECURITY;

CREATE POLICY artifact_production_jobs_runtime ON artifact_production_jobs FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifact_production_dispatches_runtime ON artifact_production_dispatches FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifact_production_inputs_runtime ON artifact_production_inputs FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifact_production_outputs_runtime ON artifact_production_outputs FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifact_production_validations_runtime ON artifact_production_validations
  FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifact_production_reader_receipts_runtime ON artifact_production_reader_receipts
  FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

REVOKE ALL ON artifact_production_jobs, artifact_production_dispatches, artifact_production_inputs,
  artifact_production_outputs, artifact_production_validations, artifact_production_reader_receipts
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, task_id, task_version, criterion_position, criterion,
          format, agent_id, skill_key, skill_version_id, location, producer_build, validator_build,
          limits, spec, preview_sha256, requested_by, idempotency_key, request_sha256),
  UPDATE (state, attempt, lease_owner, lease_expires_at, failure_reason, failure_detail, completed_at)
  ON artifact_production_jobs TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, job_id, attempt, lease_owner, lease_expires_at),
  UPDATE (inputs_rehashed, outcome, finished_at)
  ON artifact_production_dispatches TO app_runtime;
GRANT SELECT, INSERT ON artifact_production_inputs TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, job_id, attempt, role, artifact_id, sha256, size_bytes, mime,
          producer_build, conversion_loss, summary)
  ON artifact_production_outputs TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, job_id, output_id, output_sha256, validator_build, outcome, checks,
          expected)
  ON artifact_production_validations TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, job_id, output_id, output_sha256, reader, reader_version,
          recalculated, edit_reopen, outcome, mismatches, recorded_by)
  ON artifact_production_reader_receipts TO app_runtime;
