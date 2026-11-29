import { sql, type Kysely } from 'kysely';

/**
 * ADR-0161: a fresh coding run started from the files of an unpublished terminal attempt.
 *
 * - `run_file_starts`: one row per started run (immutable). It pins the source run of the SAME
 *   task (composite FK), the source's terminal event (sequence and type), the repository and the
 *   source's recorded base commit, and the digest of the ordered manifest the person saw.
 * - `run_file_start_files`: the manifest, one row per final changed path in the source's first
 *   write order: path, content digest and size, the source write it came from, the source
 *   run's artifact, and the started run's own copy of it. The insert trigger checks that the
 *   copy belongs to the started run, the source artifact to the source run, and both hold
 *   exactly the pinned digest and size.
 * - The worker reads only its own run's rows. It rebuilds the working copy from the pinned
 *   base, these files in ordinal order, then the run's own recorded writes.
 *
 * New tables only: nothing existing is changed or backfilled.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE run_file_starts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  source_run_id uuid NOT NULL,
  source_terminal_seq integer NOT NULL CHECK (source_terminal_seq >= 0),
  source_terminal_type text NOT NULL
    CHECK (source_terminal_type IN ('RUN_FAILED','BUDGET_EXHAUSTED','RUN_CANCELLED','RUN_COMPLETED')),
  repository_id uuid NOT NULL,
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  manifest_digest text NOT NULL CHECK (manifest_digest ~ '^sha256:[0-9a-f]{64}$'),
  file_count integer NOT NULL CHECK (file_count BETWEEN 1 AND 200),
  total_bytes integer NOT NULL CHECK (total_bytes BETWEEN 0 AND 8388608),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  UNIQUE (tenant_id, company_id, run_id),
  CHECK (source_run_id <> run_id),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id) REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, source_run_id) REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id)
);
CREATE INDEX run_file_starts_source_idx ON run_file_starts (tenant_id, source_run_id);

CREATE TABLE run_file_start_files (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 199),
  path text NOT NULL CHECK (length(path) BETWEEN 1 AND 1024),
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 0 AND 5242880),
  source_seq integer NOT NULL CHECK (source_seq >= 0),
  source_artifact_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, run_id, ordinal),
  UNIQUE (tenant_id, run_id, path),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES run_file_starts (tenant_id, company_id, run_id),
  FOREIGN KEY (tenant_id, company_id, source_artifact_id) REFERENCES artifacts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, artifact_id) REFERENCES artifacts (tenant_id, company_id, id)
);

-- The copy is the started run's own and the source artifact the source run's, both holding
-- exactly the pinned bytes.
CREATE FUNCTION run_file_start_files_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_source uuid;
BEGIN
  SELECT s.source_run_id INTO v_source FROM run_file_starts s
   WHERE s.tenant_id = NEW.tenant_id AND s.run_id = NEW.run_id;
  IF NOT EXISTS (SELECT 1 FROM artifacts a
                  WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.artifact_id
                    AND a.run_id = NEW.run_id AND a.kind = 'file_content'
                    AND a.sha256 = NEW.sha256 AND a.size_bytes = NEW.size_bytes
                    AND 'sha256:' || encode(sha256(a.bytes), 'hex') = NEW.sha256) THEN
    RAISE EXCEPTION 'run_file_start_files: the copy is not the started run''s artifact with the pinned content'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM artifacts a
                  WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.source_artifact_id
                    AND a.run_id = v_source AND a.sha256 = NEW.sha256
                    AND 'sha256:' || encode(sha256(a.bytes), 'hex') = NEW.sha256) THEN
    RAISE EXCEPTION 'run_file_start_files: the source artifact is not the source run''s with the pinned content'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_file_start_files_check() FROM PUBLIC;
CREATE TRIGGER run_file_start_files_check BEFORE INSERT ON run_file_start_files
  FOR EACH ROW EXECUTE FUNCTION run_file_start_files_check();

CREATE TRIGGER run_file_starts_immutable BEFORE UPDATE OR DELETE ON run_file_starts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER run_file_start_files_immutable BEFORE UPDATE OR DELETE ON run_file_start_files
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_file_starts ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_file_starts FORCE ROW LEVEL SECURITY;
ALTER TABLE run_file_start_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_file_start_files FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_file_starts, run_file_start_files FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY run_file_starts_read ON run_file_starts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_file_starts_insert ON run_file_starts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY run_file_start_files_read ON run_file_start_files FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_file_start_files_insert ON run_file_start_files FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT, INSERT ON run_file_starts, run_file_start_files TO app_runtime;

-- The worker reads the start of its own run only.
CREATE POLICY run_file_starts_worker ON run_file_starts FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
CREATE POLICY run_file_start_files_worker ON run_file_start_files FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
GRANT SELECT ON run_file_starts, run_file_start_files TO aicos_worker;
`.execute(db);
}
