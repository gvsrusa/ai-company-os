import { sql, type Kysely } from 'kysely';

/**
 * M4 design + engineering loop (PRD INT-001..003, INT-011, DES-001..004/007/008, LIF-003,
 * WORK-004, RUN-002, SEC-003/004).
 *
 * - connections hold *references* to secrets (e.g. `env:GITHUB_TOKEN`), never secret values.
 * - artifacts: immutable, content-addressed bytes (screenshots, logs, diffs) — ADR-0024.
 * - pull_requests: observed GitHub state with explicit freshness (`observed_at`, `needs_refresh`).
 * - webhook_deliveries: deduplicating inbox, written only through a SECURITY DEFINER function.
 * - design_briefs / design_concepts (immutable) / design_reviews.
 * - tasks gain an optional repository and design brief; the worker may write PRs, artifacts and
 *   evidence for its own run only.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ integrations
CREATE TABLE connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('github')),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  credential_ref text NOT NULL CHECK (credential_ref ~ '^env:[A-Z][A-Z0-9_]{2,63}$'),
  webhook_secret_ref text CHECK (webhook_secret_ref ~ '^env:[A-Z][A-Z0-9_]{2,63}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','failed','revoked')),
  account_login text,
  capabilities text[] NOT NULL DEFAULT '{}',
  last_verified_at timestamptz,
  last_error text CHECK (length(last_error) <= 500),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CHECK (status <> 'active' OR (account_login IS NOT NULL AND last_verified_at IS NOT NULL))
);
CREATE TRIGGER connections_versioned BEFORE UPDATE ON connections FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

ALTER TABLE repositories ADD COLUMN connection_id uuid;
-- NOT VALID: the column is new (all NULL), so there is nothing to validate; new rows ARE
-- checked. A validating scan would run under FORCE RLS, which the migrator refuses (row_security=off).
ALTER TABLE repositories ADD CONSTRAINT repositories_connection_fk
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id) NOT VALID;

-- ------------------------------------------------------------------ artifacts (ADR-0024)
CREATE TABLE artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('screenshot','test_log','diff','file_content','prototype')),
  content_type text NOT NULL CHECK (content_type IN ('image/png','text/plain; charset=utf-8','text/html; charset=utf-8')),
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 0 AND 5242880),
  bytes bytea NOT NULL,
  run_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CHECK (octet_length(bytes) = size_bytes)
);
CREATE TRIGGER artifacts_immutable BEFORE UPDATE OR DELETE ON artifacts FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ design (DES-001..008)
CREATE TABLE design_briefs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  problem text NOT NULL CHECK (length(problem) BETWEEN 1 AND 5000),
  audience text NOT NULL CHECK (length(audience) BETWEEN 1 AND 2000),
  journeys jsonb NOT NULL CHECK (jsonb_typeof(journeys) = 'array'),
  acceptance_criteria jsonb NOT NULL CHECK (jsonb_typeof(acceptance_criteria) = 'array'),
  status text NOT NULL DEFAULT 'exploring' CHECK (status IN ('exploring','approved')),
  approved_concept_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  CHECK ((status = 'approved') = (approved_concept_id IS NOT NULL))
);
CREATE TRIGGER design_briefs_versioned BEFORE UPDATE ON design_briefs FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

CREATE TABLE design_concepts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  brief_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  rationale text NOT NULL CHECK (length(rationale) BETWEEN 1 AND 5000),
  prototype_artifact_id uuid NOT NULL,
  author_type text NOT NULL CHECK (author_type IN ('human','agent')),
  author_id uuid NOT NULL,
  run_id uuid,
  render_status text NOT NULL DEFAULT 'pending' CHECK (render_status IN ('pending','rendered','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, brief_id) REFERENCES design_briefs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, prototype_artifact_id) REFERENCES artifacts (tenant_id, company_id, id)
);
ALTER TABLE design_briefs ADD CONSTRAINT design_briefs_approved_fk
  FOREIGN KEY (tenant_id, company_id, approved_concept_id) REFERENCES design_concepts (tenant_id, company_id, id);

-- Rendered evidence for a concept: one row per viewport (DES-003), with accessibility results.
CREATE TABLE design_renders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  viewport text NOT NULL CHECK (viewport IN ('desktop','narrow')),
  width integer NOT NULL,
  height integer NOT NULL,
  screenshot_artifact_id uuid NOT NULL,
  a11y_critical integer NOT NULL CHECK (a11y_critical >= 0),
  a11y_serious integer NOT NULL CHECK (a11y_serious >= 0),
  a11y_violations jsonb NOT NULL CHECK (jsonb_typeof(a11y_violations) = 'array'),
  renderer text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, concept_id, viewport),
  FOREIGN KEY (tenant_id, company_id, concept_id) REFERENCES design_concepts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, screenshot_artifact_id) REFERENCES artifacts (tenant_id, company_id, id)
);
CREATE TRIGGER design_renders_immutable BEFORE UPDATE OR DELETE ON design_renders FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE design_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  brief_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  reviewer_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved','changes_requested')),
  notes text NOT NULL CHECK (length(notes) BETWEEN 1 AND 5000),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id, brief_id) REFERENCES design_briefs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, concept_id) REFERENCES design_concepts (tenant_id, company_id, id)
);
CREATE TRIGGER design_concepts_immutable BEFORE UPDATE ON design_concepts FOR EACH ROW
  WHEN (OLD.render_status <> 'pending') EXECUTE FUNCTION immutable_row();
CREATE TRIGGER design_reviews_immutable BEFORE UPDATE OR DELETE ON design_reviews FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ engineering links
ALTER TABLE tasks ADD COLUMN repository_id uuid;
ALTER TABLE tasks ADD COLUMN design_brief_id uuid;
ALTER TABLE tasks ADD CONSTRAINT tasks_repository_fk FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id) NOT VALID;
ALTER TABLE tasks ADD CONSTRAINT tasks_design_fk FOREIGN KEY (tenant_id, company_id, design_brief_id) REFERENCES design_briefs (tenant_id, company_id, id) NOT VALID;

CREATE TABLE pull_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  url text NOT NULL CHECK (url ~ '^https://github\\.com/'),
  head_branch text NOT NULL,
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  base_branch text NOT NULL,
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  state text NOT NULL CHECK (state IN ('open','closed','merged')),
  checks_status text NOT NULL DEFAULT 'unknown' CHECK (checks_status IN ('unknown','pending','success','failure','neutral')),
  checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  observed_at timestamptz NOT NULL,
  needs_refresh boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, repository_id, number),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id)
);

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  delivery_id text NOT NULL CHECK (length(delivery_id) BETWEEN 1 AND 100),
  event text NOT NULL CHECK (length(event) BETWEEN 1 AND 100),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, connection_id, delivery_id),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id)
);

-- New evidence and event kinds for engineering work.
ALTER TABLE evidence_records DROP CONSTRAINT evidence_records_subject_type_check;
-- Widened checks (supersets of the previous ones), NOT VALID for the same reason as above.
ALTER TABLE evidence_records ADD CONSTRAINT evidence_records_subject_type_check
  CHECK (subject_type IN ('interface_version','dependency_edge','repository','task','run','capability_request','design_concept','pull_request')) NOT VALID;
ALTER TABLE run_events DROP CONSTRAINT run_events_type_check;
ALTER TABLE run_events ADD CONSTRAINT run_events_type_check CHECK (type IN ('RUN_QUEUED','RUN_STARTED','MODEL_REQUESTED','MODEL_COMPLETED','MODEL_FAILED',
  'TOOL_REQUESTED','TOOL_ALLOWED','TOOL_REJECTED','TOOL_SUCCEEDED','TOOL_FAILED','BUDGET_EXHAUSTED',
  'RUN_CANCELLED','RUN_FAILED','RUN_COMPLETED','WORKSPACE_PREPARED','SANDBOX_EXECUTED','ARTIFACT_RECORDED','PR_OPENED')) NOT VALID;

-- ------------------------------------------------------------------ RLS: members
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['connections','artifacts','design_briefs','design_concepts','design_renders','design_reviews','pull_requests','webhook_deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))$p$,
      t || '_runtime', t);
  END LOOP;
END $$;

REVOKE ALL ON connections, artifacts, design_briefs, design_concepts, design_renders, design_reviews, pull_requests, webhook_deliveries FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT, UPDATE (display_name, credential_ref, webhook_secret_ref, status, account_login, capabilities, last_verified_at, last_error) ON connections TO app_runtime;
GRANT SELECT, INSERT ON artifacts, design_concepts, design_renders, design_reviews TO app_runtime;
GRANT UPDATE (render_status) ON design_concepts TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, approved_concept_id) ON design_briefs TO app_runtime;
GRANT SELECT, UPDATE (state, checks_status, checks, observed_at, needs_refresh, head_sha) ON pull_requests TO app_runtime;
GRANT SELECT ON webhook_deliveries TO app_runtime;
GRANT UPDATE (verification_status, provider_repo_id, default_branch, visibility, observed_at, connection_id, source_system) ON repositories TO app_runtime;
GRANT UPDATE (repository_id, design_brief_id) ON tasks TO app_runtime;

-- ------------------------------------------------------------------ RLS: worker (own run only)
CREATE POLICY artifacts_worker ON artifacts FOR ALL TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY pull_requests_worker ON pull_requests FOR ALL TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND task_id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY evidence_records_worker ON evidence_records FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id()
              AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id())
              AND verifier_id = (SELECT r.agent_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY design_concepts_worker ON design_concepts FOR ALL TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id() AND author_type = 'agent'
              AND author_id = (SELECT r.agent_id FROM agent_runs r WHERE r.id = auth.current_run_id())
              AND brief_id = (SELECT t.design_brief_id FROM tasks t JOIN agent_runs r ON r.task_id = t.id WHERE r.id = auth.current_run_id()));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['repositories','connections','design_briefs'] LOOP
    EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT TO aicos_worker
      USING (tenant_id = auth.current_tenant_id()
             AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()))$p$,
      t || '_worker', t);
  END LOOP;
END $$;
GRANT SELECT ON repositories, connections, design_briefs TO aicos_worker;
GRANT SELECT, INSERT ON artifacts, pull_requests, design_concepts TO aicos_worker;
GRANT INSERT ON evidence_records TO aicos_worker;

-- ------------------------------------------------------------------ webhook intake (definer)
-- Signature verification needs the connection's webhook secret reference before any tenant
-- context exists. These two functions are the only unauthenticated path into tenant data:
-- one reads the minimum needed to verify, the other records a verified delivery idempotently
-- and marks matching pull requests stale. They change nothing else.
CREATE FUNCTION auth.webhook_target(p_connection uuid)
  RETURNS TABLE (tenant_id uuid, company_id uuid, webhook_secret_ref text, status text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'webhook', true);
  RETURN QUERY SELECT c.tenant_id, c.company_id, c.webhook_secret_ref, c.status FROM public.connections c WHERE c.id = p_connection;
  PERFORM set_config('app.definer', '', true);
END $$;

CREATE FUNCTION auth.record_webhook(p_connection uuid, p_delivery text, p_event text, p_sha text, p_summary jsonb,
                                    p_repo_full_name text, p_pr_number integer)
  RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid; v_company uuid; v_inserted integer;
BEGIN
  PERFORM set_config('app.definer', 'webhook', true);
  SELECT c.tenant_id, c.company_id INTO v_tenant, v_company FROM public.connections c WHERE c.id = p_connection AND c.status = 'active';
  IF v_tenant IS NULL THEN RETURN false; END IF;
  INSERT INTO public.webhook_deliveries (tenant_id, company_id, connection_id, delivery_id, event, payload_sha256, summary)
  VALUES (v_tenant, v_company, p_connection, p_delivery, p_event, p_sha, p_summary)
  ON CONFLICT (tenant_id, connection_id, delivery_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 1 AND p_pr_number IS NOT NULL AND p_repo_full_name IS NOT NULL THEN
    UPDATE public.pull_requests pr SET needs_refresh = true
      FROM public.repositories r
     WHERE pr.repository_id = r.id AND pr.tenant_id = v_tenant AND r.connection_id = p_connection
       AND lower(r.owner_name || '/' || r.repo_name) = lower(p_repo_full_name) AND pr.number = p_pr_number;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_inserted = 1;
END $$;

-- Owner-role policies apply only while one of the functions above is executing (the flag is
-- transaction-local, set on entry and cleared on exit), not to ordinary owner connections.
CREATE POLICY connections_webhook ON connections FOR SELECT TO aicos_owner USING (current_setting('app.definer', true) = 'webhook');
CREATE POLICY webhook_deliveries_definer ON webhook_deliveries FOR INSERT TO aicos_owner WITH CHECK (current_setting('app.definer', true) = 'webhook');
-- ON CONFLICT DO NOTHING must read existing rows to detect the duplicate.
CREATE POLICY webhook_deliveries_definer_read ON webhook_deliveries FOR SELECT TO aicos_owner USING (current_setting('app.definer', true) = 'webhook');
CREATE POLICY repositories_definer ON repositories FOR SELECT TO aicos_owner USING (current_setting('app.definer', true) = 'webhook');
CREATE POLICY pull_requests_definer ON pull_requests FOR ALL TO aicos_owner USING (current_setting('app.definer', true) = 'webhook') WITH CHECK (current_setting('app.definer', true) = 'webhook');
REVOKE ALL ON FUNCTION auth.webhook_target(uuid), auth.record_webhook(uuid, text, text, text, jsonb, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.webhook_target(uuid), auth.record_webhook(uuid, text, text, text, jsonb, text, integer) TO app_runtime;
`.execute(db);
}
