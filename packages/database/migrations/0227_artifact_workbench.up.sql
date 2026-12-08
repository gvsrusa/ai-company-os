/**
 * ADR-0233 addendum (Cowork 22d): a personal artifact workbench per person and project.
 *
 * - `artifact_workbenches`: one layout per (tenant, project, person) with a layout revision every
 *   update compares (If-Match), split mode and the active tab of each pane.
 * - `artifact_workbench_tabs`: pinned or unpinned tabs in order. A tab is addressed by its own ID
 *   and holds the full 22a criterion selection (task, position, criterion text, task version or
 *   transition, evidence) plus the source identity it resolved to when it was opened, so two tabs of
 *   the same file name at distinct revisions are distinct tabs. The selection is re-authorized on
 *   every read; nothing is served from the stored identity alone.
 * - `artifact_workbench_drafts`: at most one bounded personal draft buffer per tab (the base edit
 *   revision it started from and its digest, the head seen when it was stored, its own digest).
 * - `artifact_workbench_snapshots`: immutable, named references to one source (revision 0) or one
 *   22c successor revision. Bytes are never copied: a snapshot points at the reviewed source
 *   artifact or the 0219 successor row and is re-read and re-hashed on every use.
 * - `artifact_workbench_restores`: content-free restore receipts binding the snapshot, the
 *   historical revision and digest, the head checked with If-Match and the new 22c successor (or
 *   that the bytes already equalled the head), with the idempotency key and request digest.
 *
 * Retention: tabs, drafts and snapshots cascade with the source artifact (and snapshots of a
 * successor with its edit revision), so deleting a source removes them everywhere, including in a
 * restored backup once its foreign keys hold again. `artifact_workbench_purge` (owner-run)
 * deletes drafts untouched for 30 days, layouts unused for 30 days, and restore receipts after 90
 * days. All tables: ENABLE+FORCE RLS on the current tenant, active membership and the person.
 */
CREATE TABLE artifact_workbenches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  split text NOT NULL DEFAULT 'single' CHECK (split IN ('single', 'split')),
  active_primary uuid,
  active_secondary uuid,
  last_used_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, project_id, id),
  UNIQUE (tenant_id, project_id, user_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE artifact_workbench_tabs (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  workbench_id uuid NOT NULL,
  user_id uuid NOT NULL,
  tab_id uuid NOT NULL,
  ord integer NOT NULL CHECK (ord BETWEEN 0 AND 11),
  pane text NOT NULL CHECK (pane IN ('primary', 'secondary')),
  pinned boolean NOT NULL DEFAULT false,
  task_id uuid NOT NULL,
  sel_position integer NOT NULL CHECK (sel_position BETWEEN 0 AND 99),
  sel_criterion text NOT NULL CHECK (char_length(sel_criterion) BETWEEN 1 AND 2000),
  sel_task_version integer CHECK (sel_task_version > 0),
  sel_transition_id uuid,
  evidence_id uuid,
  source_kind text NOT NULL CHECK (source_kind IN ('artifact', 'run_file')),
  artifact_id uuid NOT NULL,
  event_seq integer CHECK (event_seq >= 0),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  selected_revision integer NOT NULL DEFAULT 0 CHECK (selected_revision BETWEEN 0 AND 100000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, workbench_id, tab_id),
  UNIQUE (tenant_id, workbench_id, ord) DEFERRABLE INITIALLY DEFERRED,
  CHECK ((sel_task_version IS NULL) <> (sel_transition_id IS NULL)),
  CHECK (sel_transition_id IS NOT NULL OR evidence_id IS NOT NULL),
  CHECK ((source_kind = 'run_file') = (event_seq IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, project_id, workbench_id)
    REFERENCES artifact_workbenches (tenant_id, company_id, project_id, id) ON DELETE CASCADE,
  -- The tab's task is in the workbench's project: one composite scope.
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, artifact_id)
    REFERENCES artifacts (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE artifact_workbench_drafts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  workbench_id uuid NOT NULL,
  tab_id uuid NOT NULL,
  user_id uuid NOT NULL,
  base_revision integer NOT NULL CHECK (base_revision BETWEEN 0 AND 100000),
  base_sha256 text NOT NULL CHECK (base_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  head_revision integer NOT NULL CHECK (head_revision >= base_revision),
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 0 AND 262144),
  bytes bytea NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, workbench_id, tab_id),
  CHECK (octet_length(bytes) = size_bytes),
  FOREIGN KEY (tenant_id, workbench_id, tab_id)
    REFERENCES artifact_workbench_tabs (tenant_id, workbench_id, tab_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE artifact_workbench_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  task_id uuid NOT NULL,
  sel_position integer NOT NULL CHECK (sel_position BETWEEN 0 AND 99),
  sel_criterion text NOT NULL CHECK (char_length(sel_criterion) BETWEEN 1 AND 2000),
  sel_task_version integer CHECK (sel_task_version > 0),
  sel_transition_id uuid,
  evidence_id uuid,
  source_kind text NOT NULL CHECK (source_kind IN ('artifact', 'run_file')),
  artifact_id uuid NOT NULL,
  event_seq integer CHECK (event_seq >= 0),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  -- Revision 0 is the source itself (no document); a successor names its 0219 document.
  document_id uuid,
  revision integer NOT NULL CHECK (revision BETWEEN 0 AND 100000),
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 0 AND 262144),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((sel_task_version IS NULL) <> (sel_transition_id IS NULL)),
  CHECK (sel_transition_id IS NOT NULL OR evidence_id IS NOT NULL),
  CHECK ((source_kind = 'run_file') = (event_seq IS NOT NULL)),
  CHECK ((revision = 0) = (document_id IS NULL)),
  CHECK (revision > 0 OR sha256 = source_sha256),
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, artifact_id)
    REFERENCES artifacts (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id, revision)
    REFERENCES artifact_edit_revisions (tenant_id, document_id, revision) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX artifact_workbench_snapshots_owner
  ON artifact_workbench_snapshots (tenant_id, project_id, user_id, created_at DESC);

CREATE TABLE artifact_workbench_restores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  user_id uuid NOT NULL,
  historical_revision integer NOT NULL CHECK (historical_revision >= 0),
  historical_sha256 text NOT NULL CHECK (historical_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  checked_head integer NOT NULL CHECK (checked_head >= 0),
  checked_head_sha256 text NOT NULL CHECK (checked_head_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  outcome text NOT NULL CHECK (outcome IN ('restored', 'unchanged')),
  document_id uuid,
  successor_revision integer,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, idempotency_key),
  CHECK ((outcome = 'restored') = (successor_revision IS NOT NULL)),
  CHECK (successor_revision IS NULL OR (document_id IS NOT NULL
                                        AND successor_revision = checked_head + 1)),
  CHECK (outcome <> 'unchanged' OR historical_sha256 = checked_head_sha256),
  FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES artifact_workbench_snapshots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id, successor_revision)
    REFERENCES artifact_edit_revisions (tenant_id, document_id, revision) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

ALTER TABLE artifact_workbenches ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbenches FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbench_tabs ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbench_tabs FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbench_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbench_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbench_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbench_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbench_restores ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_workbench_restores FORCE ROW LEVEL SECURITY;

-- Personal: the runtime sees and writes only the current person's rows of the current tenant.
CREATE POLICY artifact_workbenches_own ON artifact_workbenches FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
CREATE POLICY artifact_workbench_tabs_own ON artifact_workbench_tabs FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
CREATE POLICY artifact_workbench_drafts_own ON artifact_workbench_drafts FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
CREATE POLICY artifact_workbench_snapshots_own ON artifact_workbench_snapshots FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
CREATE POLICY artifact_workbench_restores_own ON artifact_workbench_restores FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());

-- Owner-run maintenance only inside `artifact_workbench_purge`; never with a tenant context.
CREATE POLICY artifact_workbenches_maintenance ON artifact_workbenches FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'artifact-workbench-maintenance');
CREATE POLICY artifact_workbench_drafts_maintenance ON artifact_workbench_drafts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'artifact-workbench-maintenance');
CREATE POLICY artifact_workbench_tabs_maintenance ON artifact_workbench_tabs FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'artifact-workbench-maintenance');
CREATE POLICY artifact_workbench_restores_maintenance ON artifact_workbench_restores FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'artifact-workbench-maintenance');

REVOKE ALL ON artifact_workbenches, artifact_workbench_tabs, artifact_workbench_drafts,
  artifact_workbench_snapshots, artifact_workbench_restores FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, user_id, split, active_primary, active_secondary),
  UPDATE (revision, split, active_primary, active_secondary, last_used_at)
  ON artifact_workbenches TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, project_id, workbench_id, user_id, tab_id, ord, pane, pinned,
          task_id, sel_position, sel_criterion, sel_task_version, sel_transition_id, evidence_id,
          source_kind, artifact_id, event_seq, source_sha256, selected_revision),
  UPDATE (ord, pane, pinned, selected_revision)
  ON artifact_workbench_tabs TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, workbench_id, tab_id, user_id, base_revision, base_sha256,
          head_revision, sha256, size_bytes, bytes),
  UPDATE (base_revision, base_sha256, head_revision, sha256, size_bytes, bytes, revision, updated_at)
  ON artifact_workbench_drafts TO app_runtime;
-- Snapshots and restore receipts are immutable for the runtime.
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, user_id, name, task_id, sel_position, sel_criterion,
          sel_task_version, sel_transition_id, evidence_id, source_kind, artifact_id, event_seq,
          source_sha256, document_id, revision, sha256, size_bytes)
  ON artifact_workbench_snapshots TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, snapshot_id, user_id, historical_revision, historical_sha256,
          checked_head, checked_head_sha256, outcome, document_id, successor_revision,
          idempotency_key, request_sha256)
  ON artifact_workbench_restores TO app_runtime;

/*
 * Owner-run retention for one tenant (DECISIONS §2 terms): drafts untouched for 30 days, layouts
 * (and their tabs) unused for 30 days, and content-free restore receipts after 90 days. Snapshots
 * are references and go with their source. Returns the number of rows removed.
 */
CREATE FUNCTION public.artifact_workbench_purge(p_tenant uuid) RETURNS integer
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_drafts integer; v_layouts integer; v_receipts integer;
BEGIN
  PERFORM set_config('app.definer', 'artifact-workbench-maintenance', true);
  DELETE FROM public.artifact_workbench_drafts
   WHERE tenant_id = p_tenant AND updated_at < now() - interval '30 days';
  GET DIAGNOSTICS v_drafts = ROW_COUNT;
  DELETE FROM public.artifact_workbenches
   WHERE tenant_id = p_tenant AND last_used_at < now() - interval '30 days';
  GET DIAGNOSTICS v_layouts = ROW_COUNT;
  DELETE FROM public.artifact_workbench_restores
   WHERE tenant_id = p_tenant AND created_at < now() - interval '90 days';
  GET DIAGNOSTICS v_receipts = ROW_COUNT;
  PERFORM set_config('app.definer', '', true);
  RETURN v_drafts + v_layouts + v_receipts;
END;
$$;
REVOKE ALL ON FUNCTION public.artifact_workbench_purge(uuid) FROM PUBLIC;
