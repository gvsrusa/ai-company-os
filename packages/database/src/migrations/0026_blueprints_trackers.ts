import { sql, type Kysely } from 'kysely';

/**
 * Company/department blueprints and external tracker sync (PRD ORG-006, WORK-003, INT-006).
 * ADR-0042.
 *
 * - blueprints: named templates owned by a company, readable (and applicable) by every company of
 *   the same tenant; never across tenants (RLS).
 * - blueprint_versions: immutable captures (content jsonb + sha256 digest), numbered per
 *   blueprint. Content never holds secrets, credential references, worker pools or people.
 * - blueprint_applications: one immutable row per (non-dry-run) apply with its counts.
 * - departments, agents, projects, requirements and tasks gain `blueprint_version_id` and
 *   `blueprint_key`: set when created by an apply, never changed (no UPDATE grant), the key
 *   unique per company, so re-applying a blueprint finds what it created and creates nothing.
 * - tracker_links: one GitHub issue per task with the sync markers (task version and the issue's
 *   updated_at at the last sync), the conflict policy and the `needs_sync` flag set by `issues`
 *   webhooks. `tracker_text_at` records that issue text (untrusted) was copied into the task.
 * - tracker_conflicts: a concurrent change the link's policy did not resolve; at most one open per
 *   link; resolved once by an owner/admin picking a side.
 * - auth.flag_tracker_links: the webhook intake's only new write — flags the links of a recorded
 *   `issues` delivery for sync (flag-gated definer, ADR-0025). Syncing runs as a member.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ blueprints (ORG-006)
CREATE TABLE blueprints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, name),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER blueprints_immutable BEFORE UPDATE OR DELETE ON blueprints
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE blueprint_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  blueprint_id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  captured_from_company_id uuid NOT NULL,
  content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object' AND pg_column_size(content) <= 4194304),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, blueprint_id, number),
  FOREIGN KEY (tenant_id, blueprint_id) REFERENCES blueprints (tenant_id, id),
  FOREIGN KEY (tenant_id, captured_from_company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER blueprint_versions_immutable BEFORE UPDATE OR DELETE ON blueprint_versions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE blueprint_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  blueprint_version_id uuid NOT NULL,
  created_count integer NOT NULL CHECK (created_count >= 0),
  present_count integer NOT NULL CHECK (present_count >= 0),
  kept_count integer NOT NULL CHECK (kept_count >= 0),
  applied_by uuid NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, blueprint_version_id) REFERENCES blueprint_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, applied_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX blueprint_applications_company_idx ON blueprint_applications (tenant_id, company_id, applied_at DESC);
CREATE TRIGGER blueprint_applications_immutable BEFORE UPDATE OR DELETE ON blueprint_applications
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- Objects created by an apply carry the version and a template key unique per company. FORCE
-- RLS would hide rows from the owner's foreign-key validation; relaxed for these statements.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['departments','agents','projects','requirements','tasks'] LOOP
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($a$ALTER TABLE %I
      ADD COLUMN blueprint_version_id uuid,
      ADD COLUMN blueprint_key text CHECK (length(blueprint_key) <= 300 AND blueprint_key ~ '^[a-z_]+:[A-Za-z0-9._:/-]+$'),
      ADD CONSTRAINT %I CHECK ((blueprint_version_id IS NULL) = (blueprint_key IS NULL)),
      ADD CONSTRAINT %I FOREIGN KEY (tenant_id, blueprint_version_id) REFERENCES blueprint_versions (tenant_id, id)$a$,
      t, t || '_blueprint_pair', t || '_blueprint_version_fk');
    EXECUTE format('CREATE UNIQUE INDEX %I ON %I (tenant_id, company_id, blueprint_key) WHERE blueprint_key IS NOT NULL',
      t || '_blueprint_key', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- ------------------------------------------------------------------ tracker links (WORK-003)
CREATE TABLE tracker_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('github_issues')),
  repository_id uuid NOT NULL,
  issue_number integer NOT NULL CHECK (issue_number > 0),
  issue_url text NOT NULL CHECK (issue_url ~ '^https://github\\.com/[^[:space:]]+$' AND length(issue_url) <= 500),
  conflict_policy text NOT NULL DEFAULT 'manual' CHECK (conflict_policy IN ('platform_wins','tracker_wins','manual')),
  needs_sync boolean NOT NULL DEFAULT false,
  last_synced_at timestamptz,
  external_updated_at timestamptz,
  local_version_synced integer CHECK (local_version_synced > 0),
  last_sync_status text CHECK (last_sync_status IN ('in_sync','pushed','pulled','conflict','failed')),
  last_sync_error text CHECK (length(last_sync_error) BETWEEN 1 AND 1000),
  tracker_text_at timestamptz,
  created_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, task_id),
  UNIQUE (tenant_id, repository_id, issue_number),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((last_sync_status = 'failed') = (last_sync_error IS NOT NULL)),
  CHECK ((last_synced_at IS NULL) = (last_sync_status IS NULL))
);
CREATE INDEX tracker_links_flagged_idx ON tracker_links (tenant_id, company_id) WHERE needs_sync;

CREATE FUNCTION tracker_link_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.provider, NEW.repository_id,
      NEW.issue_number, NEW.issue_url, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.provider,
      OLD.repository_id, OLD.issue_number, OLD.issue_url, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a tracker link keeps its task and issue' USING ERRCODE = 'check_violation';
  END IF;
  -- Once issue text entered the task, the task's text stays marked as untrusted.
  IF OLD.tracker_text_at IS NOT NULL AND NEW.tracker_text_at IS DISTINCT FROM OLD.tracker_text_at THEN
    RAISE EXCEPTION 'issue text stays marked once copied into the task' USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER tracker_links_guard BEFORE UPDATE ON tracker_links
  FOR EACH ROW EXECUTE FUNCTION tracker_link_guard();
CREATE TRIGGER tracker_links_no_delete BEFORE DELETE ON tracker_links
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE tracker_conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  link_id uuid NOT NULL,
  task_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('both_changed','closed_in_review','closed_not_cancellable','task_closed')),
  local_snapshot jsonb NOT NULL CHECK (jsonb_typeof(local_snapshot) = 'object'),
  external_snapshot jsonb NOT NULL CHECK (jsonb_typeof(external_snapshot) = 'object'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution text CHECK (resolution IN ('platform','tracker')),
  resolved_by uuid,
  resolved_at timestamptz,
  detected_by uuid NOT NULL,
  detected_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, link_id) REFERENCES tracker_links (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  CHECK ((status = 'resolved') = (resolution IS NOT NULL)),
  CHECK ((status = 'resolved') = (resolved_by IS NOT NULL)),
  CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))
);
CREATE UNIQUE INDEX tracker_conflicts_one_open ON tracker_conflicts (tenant_id, link_id) WHERE status = 'open';
CREATE INDEX tracker_conflicts_link_idx ON tracker_conflicts (tenant_id, link_id, detected_at DESC);

CREATE FUNCTION tracker_conflict_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.link_id, NEW.task_id, NEW.reason, NEW.local_snapshot,
      NEW.external_snapshot, NEW.detected_by, NEW.detected_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.link_id, OLD.task_id, OLD.reason,
      OLD.local_snapshot, OLD.external_snapshot, OLD.detected_by, OLD.detected_at) THEN
    RAISE EXCEPTION 'a tracker conflict keeps what was detected' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'resolved' THEN
    RAISE EXCEPTION 'a resolved tracker conflict cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.resolved_by IS DISTINCT FROM auth.current_user_id() THEN
    RAISE EXCEPTION 'the person resolving is the person in context' USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER tracker_conflicts_guard BEFORE UPDATE ON tracker_conflicts
  FOR EACH ROW EXECUTE FUNCTION tracker_conflict_guard();
CREATE TRIGGER tracker_conflicts_no_delete BEFORE DELETE ON tracker_conflicts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS
ALTER TABLE blueprints ENABLE ROW LEVEL SECURITY;
ALTER TABLE blueprints FORCE ROW LEVEL SECURITY;
ALTER TABLE blueprint_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE blueprint_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE blueprint_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE blueprint_applications FORCE ROW LEVEL SECURITY;
ALTER TABLE tracker_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracker_links FORCE ROW LEVEL SECURITY;
ALTER TABLE tracker_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracker_conflicts FORCE ROW LEVEL SECURITY;

CREATE POLICY blueprints_read ON blueprints FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY blueprints_insert ON blueprints FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY blueprint_versions_read ON blueprint_versions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY blueprint_versions_insert ON blueprint_versions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY blueprint_applications_read ON blueprint_applications FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY blueprint_applications_insert ON blueprint_applications FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND applied_by = auth.current_user_id());

CREATE POLICY tracker_links_read ON tracker_links FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY tracker_links_insert ON tracker_links FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY tracker_links_update ON tracker_links FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY tracker_conflicts_read ON tracker_conflicts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY tracker_conflicts_insert ON tracker_conflicts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND detected_by = auth.current_user_id());
CREATE POLICY tracker_conflicts_update ON tracker_conflicts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

-- The worker reads its own run's task link: issue text in a task is given to the model as
-- untrusted data, never as instructions.
CREATE POLICY tracker_links_worker ON tracker_links FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND task_id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id()));

REVOKE ALL ON blueprints, blueprint_versions, blueprint_applications, tracker_links, tracker_conflicts
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT (tenant_id, company_id, name, description, created_by) ON blueprints TO app_runtime;
GRANT SELECT, INSERT (tenant_id, blueprint_id, number, captured_from_company_id, content, digest, created_by)
  ON blueprint_versions TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, blueprint_version_id, created_count, present_count, kept_count, applied_by)
  ON blueprint_applications TO app_runtime;
GRANT SELECT, INSERT, UPDATE (conflict_policy, needs_sync, last_synced_at, external_updated_at,
  local_version_synced, last_sync_status, last_sync_error, tracker_text_at) ON tracker_links TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, resolution, resolved_by, resolved_at) ON tracker_conflicts TO app_runtime;
GRANT SELECT (id, tenant_id, task_id, tracker_text_at) ON tracker_links TO aicos_worker;

-- ------------------------------------------------------------------ webhook intake (definer)
-- An \`issues\` delivery flags the links of that issue for sync. Runs only for a delivery already
-- recorded (and signature-verified) by auth.record_webhook for this connection, and changes only
-- the flag; the sync itself runs later in a member's context.
CREATE FUNCTION auth.flag_tracker_links(p_connection uuid, p_delivery text, p_repo_full_name text, p_issue_number integer)
  RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count integer := 0;
BEGIN
  PERFORM set_config('app.definer', 'webhook', true);
  IF EXISTS (SELECT 1 FROM public.webhook_deliveries d
              WHERE d.connection_id = p_connection AND d.delivery_id = p_delivery AND d.event = 'issues') THEN
    UPDATE public.tracker_links l SET needs_sync = true
      FROM public.repositories r
     WHERE l.repository_id = r.id AND l.tenant_id = r.tenant_id AND r.connection_id = p_connection
       AND lower(r.owner_name || '/' || r.repo_name) = lower(p_repo_full_name)
       AND l.issue_number = p_issue_number AND NOT l.needs_sync;
    GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_count;
END $$;
CREATE POLICY tracker_links_definer ON tracker_links FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'webhook')
  WITH CHECK (current_setting('app.definer', true) = 'webhook');
REVOKE ALL ON FUNCTION auth.flag_tracker_links(uuid, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.flag_tracker_links(uuid, text, text, integer) TO app_runtime;
`.execute(db);
}
