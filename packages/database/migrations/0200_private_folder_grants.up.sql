/**
 * ADR-0219: private folder roots, project read grants, bounded reads and pinned revisions.
 *
 * - `folder_roots`: a root an enrolled installation registered with an opaque handle (a UUID it
 *   configured locally), a display label and a root generation. The host path never leaves the
 *   installation. A handle is held by one active root per tenant; when the installation that held
 *   it is revoked, a new installation that registers the same handle replaces the old root, and
 *   every grant of the old root stops working (`status = 'replaced'`).
 * - `project_folder_grants`: owners and admins grant one project read access to one root, and
 *   revoke it, each change the next `version` (the If-Match token). 09 grants reading only.
 * - `folder_reads`: a person's bounded request to the root's installation (a manifest of a
 *   directory, a preview of one file, or the pinned revision of a task's source). It is also the
 *   job: only the target installation leases, renews and answers it, with a 60-second lease, at
 *   most 3 attempts and a 5-minute deadline. Results hold metadata only (names, sizes, digests);
 *   preview bytes are never stored here. A read is visible to the person who asked only.
 * - `folder_manifests`: immutable listings (entry IDs minted here) of one root generation; an
 *   unpinned manifest is purged 30 days after its last use.
 * - `task_folder_pins`: an authorized writer attaches the exact reviewed revision (read, entry,
 *   digest) to a task, once per idempotency key. Pins are immutable.
 *
 * Installations report through `auth.folder_root_register`, `auth.folder_read_lease` and
 * `auth.folder_read_report`, which resolve the credential with `public.worker_pool_principal`
 * (ADR-0195): a shared pool token is refused, and a read answers only to its target installation.
 * No login role writes these tables directly except grants, reads and pins under RLS.
 */

-- ------------------------------------------------------------------ roots
CREATE TABLE folder_roots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  handle uuid NOT NULL,
  generation integer NOT NULL CHECK (generation >= 1),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 80 AND label !~ '[[:cntrl:]]'
                             AND label = btrim(label)),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','replaced')),
  registered_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  reported_at timestamptz NOT NULL DEFAULT now(),
  replaced_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, installation_id, handle),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  CHECK ((status = 'replaced') = (replaced_at IS NOT NULL))
);
CREATE UNIQUE INDEX folder_roots_active_handle ON folder_roots (tenant_id, handle)
  WHERE status = 'active';
CREATE INDEX folder_roots_company ON folder_roots (tenant_id, company_id, registered_at);

-- Identity never changes; a generation only grows; replacement is terminal.
CREATE FUNCTION folder_root_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.installation_id, NEW.handle,
      NEW.registered_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.installation_id,
                       OLD.handle, OLD.registered_at) THEN
    RAISE EXCEPTION 'a folder root keeps its installation and handle' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.generation < OLD.generation THEN
    RAISE EXCEPTION 'a folder root generation never decreases' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'replaced' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a replaced folder root cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION folder_root_guard() FROM PUBLIC;
CREATE TRIGGER folder_roots_guard BEFORE UPDATE ON folder_roots
  FOR EACH ROW EXECUTE FUNCTION folder_root_guard();
CREATE TRIGGER folder_roots_no_delete BEFORE DELETE ON folder_roots
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ project grants
CREATE TABLE project_folder_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  root_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- 09 grants reading only; staging and publishing are later, separate permissions.
  read_allowed boolean NOT NULL DEFAULT true CHECK (read_allowed),
  granted_by uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, project_id, id),
  UNIQUE (tenant_id, project_id, root_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, root_id) REFERENCES folder_roots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, granted_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX project_folder_grants_root ON project_folder_grants (tenant_id, root_id);

-- A grant keeps its project and root; every change of its state is the next version.
CREATE FUNCTION project_folder_grant_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.root_id, NEW.read_allowed)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.root_id,
                       OLD.read_allowed) THEN
    RAISE EXCEPTION 'a folder grant keeps its project and root' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW IS DISTINCT FROM OLD AND NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'a folder grant change is the next version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION project_folder_grant_guard() FROM PUBLIC;
CREATE TRIGGER project_folder_grants_guard BEFORE UPDATE ON project_folder_grants
  FOR EACH ROW EXECUTE FUNCTION project_folder_grant_guard();
CREATE TRIGGER project_folder_grants_no_delete BEFORE DELETE ON project_folder_grants
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ manifests
CREATE TABLE folder_manifests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  root_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation >= 1),
  -- The directory listed, relative to the root ('' for the root itself).
  directory text NOT NULL CHECK (length(directory) <= 300),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  entries jsonb NOT NULL CHECK (jsonb_typeof(entries) = 'array' AND jsonb_array_length(entries) <= 100
                                AND octet_length(entries::text) <= 131072),
  truncated boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, root_id, id),
  FOREIGN KEY (tenant_id, company_id, root_id) REFERENCES folder_roots (tenant_id, company_id, id)
);
CREATE INDEX folder_manifests_last_used ON folder_manifests (tenant_id, last_used_at);

-- Immutable except the time of last use (retention).
CREATE FUNCTION folder_manifest_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.root_id, NEW.generation, NEW.directory,
      NEW.digest, NEW.entries, NEW.truncated, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.root_id, OLD.generation,
                       OLD.directory, OLD.digest, OLD.entries, OLD.truncated, OLD.created_at)
     OR NEW.last_used_at < OLD.last_used_at THEN
    RAISE EXCEPTION 'a folder manifest is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION folder_manifest_guard() FROM PUBLIC;
CREATE TRIGGER folder_manifests_guard BEFORE UPDATE ON folder_manifests
  FOR EACH ROW EXECUTE FUNCTION folder_manifest_guard();

-- ------------------------------------------------------------------ pins and reads
CREATE TABLE task_folder_pins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  grant_version integer NOT NULL,
  root_id uuid NOT NULL,
  root_generation integer NOT NULL,
  installation_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  read_id uuid NOT NULL,
  manifest_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 300),
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  pinned_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, task_id, idempotency_key),
  UNIQUE (tenant_id, task_id, read_id),
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, project_id, grant_id) REFERENCES project_folder_grants (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, root_id, manifest_id) REFERENCES folder_manifests (tenant_id, root_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, pinned_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX task_folder_pins_task ON task_folder_pins (tenant_id, task_id, created_at);
CREATE TRIGGER task_folder_pins_immutable BEFORE UPDATE OR DELETE ON task_folder_pins
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE folder_reads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  grant_version integer NOT NULL,
  root_id uuid NOT NULL,
  root_generation integer NOT NULL,
  pool_id uuid NOT NULL,
  target_installation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('manifest','preview','pinned')),
  -- The manifest and entry the request names (a directory to list, or a file to preview), and
  -- the relative path the database resolved from that entry ('' lists the root).
  manifest_id uuid,
  entry_id uuid,
  target_path text NOT NULL CHECK (length(target_path) <= 300),
  pin_id uuid,
  expected_digest text CHECK (expected_digest ~ '^sha256:[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','leased','completed','failed','expired','cancelled')),
  outcome text CHECK (outcome IN ('ready','truncated','empty','changed','unsupported','refused',
                                  'missing','expired','revoked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  lease_id uuid,
  lease_expires_at timestamptz,
  leased_at timestamptz,
  -- Metadata only (manifest ID, entry name, size, digest, truncation); never file content.
  result jsonb CHECK (result IS NULL OR (jsonb_typeof(result) = 'object'
                                         AND octet_length(result::text) <= 4096)),
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id, grant_id) REFERENCES project_folder_grants (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, root_id) REFERENCES folder_roots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, root_id, manifest_id) REFERENCES folder_manifests (tenant_id, root_id, id),
  FOREIGN KEY (tenant_id, pool_id, target_installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, pin_id) REFERENCES task_folder_pins (tenant_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id),
  CHECK ((status = 'leased') = (lease_expires_at IS NOT NULL)),
  CHECK (status <> 'leased' OR (lease_id IS NOT NULL AND leased_at IS NOT NULL AND attempts >= 1)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (finished_at IS NOT NULL)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (outcome IS NOT NULL)),
  CHECK (kind <> 'pinned' OR (pin_id IS NOT NULL AND expected_digest IS NOT NULL)),
  CHECK (kind <> 'preview' OR (manifest_id IS NOT NULL AND entry_id IS NOT NULL)),
  CHECK ((manifest_id IS NULL) = (entry_id IS NULL))
);
CREATE INDEX folder_reads_open ON folder_reads (tenant_id, target_installation_id, created_at)
  WHERE status IN ('queued','leased');
CREATE INDEX folder_reads_created ON folder_reads (tenant_id, created_at);

ALTER TABLE task_folder_pins ADD CONSTRAINT task_folder_pins_read_fk
  FOREIGN KEY (tenant_id, read_id) REFERENCES folder_reads (tenant_id, id);

-- A read keeps its request; a finished read is final; attempts only grow.
CREATE FUNCTION folder_read_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.actor_id, NEW.grant_id,
      NEW.grant_version, NEW.root_id, NEW.root_generation, NEW.pool_id,
      NEW.target_installation_id, NEW.kind, NEW.manifest_id, NEW.entry_id, NEW.target_path,
      NEW.pin_id, NEW.expected_digest, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.actor_id,
                       OLD.grant_id, OLD.grant_version, OLD.root_id, OLD.root_generation,
                       OLD.pool_id, OLD.target_installation_id, OLD.kind, OLD.manifest_id,
                       OLD.entry_id, OLD.target_path, OLD.pin_id, OLD.expected_digest,
                       OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a folder read keeps its request' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed','failed','expired','cancelled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a finished folder read is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'folder read attempts only grow' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION folder_read_guard() FROM PUBLIC;
CREATE TRIGGER folder_reads_guard BEFORE UPDATE ON folder_reads
  FOR EACH ROW EXECUTE FUNCTION folder_read_guard();

/*
 * A pin attaches the exact revision its own read reviewed: a completed preview of the pinning
 * person, of the task's project, under the grant version, root generation and installation the
 * read was answered under, which must all still be current. Checked here so that no path around
 * the API can attach another revision.
 */
CREATE FUNCTION task_folder_pin_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record; g record; o record;
BEGIN
  SELECT * INTO r FROM folder_reads x WHERE x.tenant_id = NEW.tenant_id AND x.id = NEW.read_id;
  IF r.id IS NULL OR r.actor_id <> NEW.pinned_by OR r.kind <> 'preview'
     OR r.status <> 'completed' OR r.outcome NOT IN ('ready','truncated')
     OR r.project_id <> NEW.project_id OR r.grant_id <> NEW.grant_id
     OR r.grant_version <> NEW.grant_version OR r.root_id <> NEW.root_id
     OR r.root_generation <> NEW.root_generation OR r.manifest_id <> NEW.manifest_id
     OR r.entry_id <> NEW.entry_id OR r.target_installation_id <> NEW.installation_id
     OR r.result->>'digest' IS DISTINCT FROM NEW.digest
     OR (r.result->>'sizeBytes')::bigint IS DISTINCT FROM NEW.size_bytes
     OR r.target_path <> NEW.name THEN
    RAISE EXCEPTION 'a folder pin attaches the revision its own read reviewed'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO g FROM project_folder_grants x
   WHERE x.tenant_id = NEW.tenant_id AND x.id = NEW.grant_id;
  SELECT f.status, f.generation, i.status AS installation_status INTO o
    FROM folder_roots f JOIN worker_installations i
      ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
   WHERE f.tenant_id = NEW.tenant_id AND f.id = NEW.root_id;
  IF g.id IS NULL OR g.revoked_at IS NOT NULL OR g.version <> NEW.grant_version
     OR o.status IS DISTINCT FROM 'active' OR o.generation <> NEW.root_generation
     OR o.installation_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'a folder pin needs the grant, root and installation it reviewed under'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION task_folder_pin_check() FROM PUBLIC;
CREATE TRIGGER task_folder_pins_check BEFORE INSERT ON task_folder_pins
  FOR EACH ROW EXECUTE FUNCTION task_folder_pin_check();

-- ------------------------------------------------------------------ privileges and RLS
ALTER TABLE folder_roots ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_roots FORCE ROW LEVEL SECURITY;
ALTER TABLE project_folder_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_folder_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_manifests FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_reads FORCE ROW LEVEL SECURITY;
ALTER TABLE task_folder_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_folder_pins FORCE ROW LEVEL SECURITY;
REVOKE ALL ON folder_roots, project_folder_grants, folder_manifests, folder_reads, task_folder_pins
  FROM PUBLIC, app_runtime, aicos_worker;

-- Owners and admins see every root of the tenant; others only roots granted to a project now.
CREATE POLICY folder_roots_read ON folder_roots FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND ((SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              OR (status = 'active' AND EXISTS (
                    SELECT 1 FROM project_folder_grants g
                     WHERE g.tenant_id = folder_roots.tenant_id AND g.root_id = folder_roots.id
                       AND g.revoked_at IS NULL))));
GRANT SELECT ON folder_roots TO app_runtime;

CREATE POLICY project_folder_grants_read ON project_folder_grants FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY project_folder_grants_create ON project_folder_grants FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND granted_by = auth.current_user_id() AND revoked_at IS NULL AND version = 1);
CREATE POLICY project_folder_grants_change ON project_folder_grants FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND (revoked_by IS NULL OR revoked_by = auth.current_user_id())
              AND (revoked_at IS NOT NULL OR granted_by = auth.current_user_id()));
GRANT SELECT ON project_folder_grants TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, root_id, granted_by)
  ON project_folder_grants TO app_runtime;
GRANT UPDATE (version, granted_by, granted_at, revoked_at, revoked_by)
  ON project_folder_grants TO app_runtime;

-- A manifest is visible with its root.
CREATE POLICY folder_manifests_read ON folder_manifests FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM folder_roots r WHERE r.tenant_id = folder_manifests.tenant_id
                                                    AND r.id = folder_manifests.root_id));
CREATE POLICY folder_manifests_use ON folder_manifests FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM folder_roots r WHERE r.tenant_id = folder_manifests.tenant_id
                                                    AND r.id = folder_manifests.root_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON folder_manifests TO app_runtime;
GRANT UPDATE (last_used_at) ON folder_manifests TO app_runtime;

-- A read belongs to the person who asked: nobody else sees its disposition or result.
CREATE POLICY folder_reads_own ON folder_reads FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND actor_id = auth.current_user_id());
CREATE POLICY folder_reads_request ON folder_reads FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id() AND status = 'queued' AND attempts = 0
              AND expires_at <= now() + interval '5 minutes'
              AND EXISTS (SELECT 1 FROM project_folder_grants g
                           WHERE g.tenant_id = folder_reads.tenant_id
                             AND g.id = folder_reads.grant_id AND g.revoked_at IS NULL
                             AND g.version = folder_reads.grant_version));
GRANT SELECT ON folder_reads TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, actor_id, grant_id, grant_version, root_id,
              root_generation, pool_id, target_installation_id, kind, manifest_id, entry_id,
              target_path, pin_id, expected_digest, expires_at)
  ON folder_reads TO app_runtime;

CREATE POLICY task_folder_pins_read ON task_folder_pins FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY task_folder_pins_create ON task_folder_pins FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND pinned_by = auth.current_user_id());
GRANT SELECT ON task_folder_pins TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, task_id, grant_id, grant_version, root_id,
              root_generation, installation_id, pool_id, read_id, manifest_id, entry_id, name,
              size_bytes, digest, idempotency_key, pinned_by)
  ON task_folder_pins TO app_runtime;

-- Definer access (installation credential, no tenant context).
CREATE POLICY folder_roots_definer ON folder_roots FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-transport')
  WITH CHECK (current_setting('app.definer', true) = 'folder-transport');
CREATE POLICY project_folder_grants_definer ON project_folder_grants FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-transport');
CREATE POLICY folder_manifests_definer ON folder_manifests FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-transport')
  WITH CHECK (current_setting('app.definer', true) = 'folder-transport');
CREATE POLICY folder_reads_definer ON folder_reads FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-transport')
  WITH CHECK (current_setting('app.definer', true) = 'folder-transport');
CREATE POLICY task_folder_pins_definer ON task_folder_pins FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-transport');
CREATE POLICY worker_installations_folder_definer ON worker_installations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'folder-transport');

-- ------------------------------------------------------------------ installation functions
/*
 * Registers (or re-reports) one locally configured root of the calling installation. Outcomes:
 * registered, updated, unchanged, stale_generation (a lower generation than recorded),
 * handle_taken (another active installation holds the handle), installation_required (shared
 * pool token), wrong_installation (another installation's path). No row: no active credential.
 */
CREATE FUNCTION auth.folder_root_register(p_token_sha256 text, p_installation_id uuid,
                                          p_handle uuid, p_generation integer, p_label text)
  RETURNS TABLE (outcome text, root_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  v_id uuid; v_status text; v_generation integer; v_label text;
  v_other uuid; v_other_status text;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL OR p_handle IS NULL
     OR p_generation IS NULL OR p_generation < 1 OR p_label IS NULL
     OR length(p_label) NOT BETWEEN 1 AND 80 OR p_label ~ '[[:cntrl:]]'
     OR p_label <> btrim(p_label) THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::uuid;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::uuid;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'folder-transport', true);
  -- Serialize registrations of one handle in the tenant.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_tenant::text || ':' || p_handle::text, 2190));
  SELECT f.id, f.status, f.generation, f.label INTO v_id, v_status, v_generation, v_label
    FROM public.folder_roots f
   WHERE f.tenant_id = v_tenant AND f.installation_id = v_inst AND f.handle = p_handle
   FOR UPDATE;
  IF v_id IS NOT NULL THEN
    IF v_status <> 'active' THEN
      PERFORM set_config('app.definer', '', true);
      RETURN QUERY SELECT 'handle_taken'::text, NULL::uuid;
      RETURN;
    ELSIF p_generation < v_generation THEN
      PERFORM set_config('app.definer', '', true);
      RETURN QUERY SELECT 'stale_generation'::text, v_id;
      RETURN;
    ELSIF p_generation = v_generation AND p_label = v_label THEN
      UPDATE public.folder_roots f SET reported_at = now() WHERE f.id = v_id;
      PERFORM set_config('app.definer', '', true);
      RETURN QUERY SELECT 'unchanged'::text, v_id;
      RETURN;
    END IF;
    UPDATE public.folder_roots f
       SET generation = p_generation, label = p_label, updated_at = now(), reported_at = now()
     WHERE f.id = v_id;
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'updated'::text, v_id;
    RETURN;
  END IF;
  SELECT f.id, i.status INTO v_other, v_other_status
    FROM public.folder_roots f
    JOIN public.worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
   WHERE f.tenant_id = v_tenant AND f.handle = p_handle AND f.status = 'active'
   FOR UPDATE OF f;
  IF v_other IS NOT NULL THEN
    IF v_other_status = 'active' THEN
      PERFORM set_config('app.definer', '', true);
      RETURN QUERY SELECT 'handle_taken'::text, NULL::uuid;
      RETURN;
    END IF;
    -- The installation that held the handle is revoked: this one replaces it, and the old
    -- root's grants stop working.
    UPDATE public.folder_roots f SET status = 'replaced', replaced_at = now() WHERE f.id = v_other;
  END IF;
  INSERT INTO public.folder_roots (tenant_id, company_id, pool_id, installation_id, handle,
                                   generation, label)
  VALUES (v_tenant, v_company, v_pool, v_inst, p_handle, p_generation, p_label)
  RETURNING id INTO v_id;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'registered'::text, v_id;
END $$;

-- Whether a read's grant, root and installation are what it was requested under.
CREATE FUNCTION public.folder_read_current(p_tenant uuid, p_read uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.folder_reads r
      JOIN public.project_folder_grants g ON g.tenant_id = r.tenant_id AND g.id = r.grant_id
      JOIN public.folder_roots f ON f.tenant_id = r.tenant_id AND f.id = r.root_id
      JOIN public.worker_installations i
        ON i.tenant_id = r.tenant_id AND i.id = r.target_installation_id
     WHERE r.tenant_id = p_tenant AND r.id = p_read
       AND g.revoked_at IS NULL AND g.version = r.grant_version
       AND f.status = 'active' AND f.installation_id = r.target_installation_id
       AND i.status = 'active'
       AND (r.kind = 'pinned' OR f.generation = r.root_generation));
END $$;
REVOKE ALL ON FUNCTION public.folder_read_current(uuid, uuid) FROM PUBLIC;

/*
 * Leases the oldest open read targeted at the calling installation (exact installation, never
 * the shared pool token). Reads past their deadline expire; reads whose grant, root or
 * installation changed are cancelled as revoked. Outcomes: leased (with the read), none,
 * installation_required, wrong_installation. No row: no active credential.
 */
CREATE FUNCTION auth.folder_read_lease(p_token_sha256 text, p_installation_id uuid)
  RETURNS TABLE (outcome text, read_id uuid, lease_id uuid, kind text, input jsonb,
                 attempt integer, lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  v_read uuid;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::uuid, NULL::uuid, NULL::text,
                        NULL::jsonb, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::uuid, NULL::uuid, NULL::text,
                        NULL::jsonb, NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'folder-transport', true);
  UPDATE public.folder_reads r
     SET status = 'expired', outcome = 'expired', lease_expires_at = NULL, finished_at = now(),
         reason = 'The installation did not answer before the read expired.'
   WHERE r.tenant_id = v_tenant AND r.target_installation_id = v_inst
     AND (r.status = 'queued' OR r.status = 'leased')
     AND (r.expires_at <= now()
          OR (r.status = 'leased' AND r.lease_expires_at <= now() AND r.attempts >= 3));
  UPDATE public.folder_reads r
     SET status = 'cancelled', outcome = 'revoked', lease_expires_at = NULL, finished_at = now(),
         reason = 'The grant, folder or installation changed after the read was requested.'
   WHERE r.tenant_id = v_tenant AND r.target_installation_id = v_inst
     AND (r.status = 'queued' OR (r.status = 'leased' AND r.lease_expires_at <= now()))
     AND NOT public.folder_read_current(v_tenant, r.id);
  SELECT c.id INTO v_read FROM public.folder_reads c
   WHERE c.tenant_id = v_tenant AND c.target_installation_id = v_inst
     AND (c.status = 'queued'
          OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3))
     AND c.expires_at > now()
   ORDER BY c.created_at, c.id
   LIMIT 1
   FOR UPDATE SKIP LOCKED;
  IF v_read IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::jsonb,
                        NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE public.folder_reads r
       SET status = 'leased', attempts = r.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = LEAST(now() + interval '60 seconds', r.expires_at), leased_at = now()
      FROM public.folder_roots f
     WHERE r.id = v_read AND f.tenant_id = r.tenant_id AND f.id = r.root_id
    RETURNING 'leased'::text, r.id, r.lease_id, r.kind,
              jsonb_build_object('readId', r.id, 'tenantId', r.tenant_id, 'kind', r.kind,
                                 'handle', f.handle, 'generation', r.root_generation,
                                 'path', r.target_path, 'expectedDigest', r.expected_digest),
              r.attempts, r.lease_expires_at;
  PERFORM set_config('app.definer', '', true);
END $$;

-- Purges reads and manifests unused for 30 days that no pin relies on (DECISIONS §2).
CREATE FUNCTION public.folder_retention_purge(p_tenant uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM public.folder_reads r
   WHERE r.tenant_id = p_tenant AND r.created_at < now() - interval '30 days'
     AND r.status IN ('completed','failed','expired','cancelled')
     AND NOT EXISTS (SELECT 1 FROM public.task_folder_pins p
                      WHERE p.tenant_id = r.tenant_id AND p.read_id = r.id);
  DELETE FROM public.folder_manifests m
   WHERE m.tenant_id = p_tenant AND m.last_used_at < now() - interval '30 days'
     AND NOT EXISTS (SELECT 1 FROM public.task_folder_pins p
                      WHERE p.tenant_id = m.tenant_id AND p.manifest_id = m.id)
     AND NOT EXISTS (SELECT 1 FROM public.folder_reads r
                      WHERE r.tenant_id = m.tenant_id AND r.manifest_id = m.id);
END $$;
REVOKE ALL ON FUNCTION public.folder_retention_purge(uuid) FROM PUBLIC;

/*
 * Renews, completes or fails a read the calling installation holds. Completion carries metadata
 * only. A manifest completion records the immutable manifest (entry IDs minted here). Outcomes:
 * accepted, not_found, wrong_installation, finished, lease_lost, revoked, invalid,
 * installation_required. No row: no active credential.
 */
CREATE FUNCTION auth.folder_read_report(p_token_sha256 text, p_installation_id uuid,
    p_read_id uuid, p_lease_id uuid, p_action text, p_result jsonb, p_outcome text,
    p_reason text)
  RETURNS TABLE (outcome text, lease_expires_at timestamptz, manifest_id uuid, read_outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  v_read_outcome text;
  r record;
  v_entries jsonb;
  v_manifest uuid;
  v_digest text;
  v_outcome text;
  v_expires timestamptz;
  v_entry jsonb;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL OR p_read_id IS NULL
     OR p_action IS NULL OR p_action NOT IN ('renew','complete','fail') THEN
    RETURN;
  END IF;
  SELECT x.pool_id, x.tenant_id, x.company_id, x.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) x;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::timestamptz, NULL::uuid, NULL::text;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::timestamptz, NULL::uuid, NULL::text;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'folder-transport', true);
  SELECT * INTO r FROM public.folder_reads x
   WHERE x.tenant_id = v_tenant AND x.id = p_read_id FOR UPDATE;
  IF r.id IS NULL THEN
    v_outcome := 'not_found';
  ELSIF r.target_installation_id <> v_inst THEN
    v_outcome := 'wrong_installation';
  ELSIF r.status IN ('completed','failed','expired','cancelled') THEN
    v_outcome := 'finished';
  ELSIF r.status <> 'leased' OR r.lease_id IS DISTINCT FROM p_lease_id
        OR r.lease_expires_at <= now() THEN
    v_outcome := 'lease_lost';
  ELSIF r.expires_at <= now() THEN
    UPDATE public.folder_reads x
       SET status = 'expired', outcome = 'expired', lease_expires_at = NULL, finished_at = now(),
           reason = 'The installation answered after the read expired.'
     WHERE x.id = r.id;
    v_outcome := 'finished';
  ELSIF NOT public.folder_read_current(v_tenant, r.id) THEN
    UPDATE public.folder_reads x
       SET status = 'cancelled', outcome = 'revoked', lease_expires_at = NULL,
           finished_at = now(),
           reason = 'The grant, folder or installation changed before the answer arrived.'
     WHERE x.id = r.id;
    v_outcome := 'revoked';
  ELSIF p_action = 'renew' THEN
    UPDATE public.folder_reads x
       SET lease_expires_at = LEAST(now() + interval '60 seconds', x.expires_at)
     WHERE x.id = r.id RETURNING x.lease_expires_at INTO v_expires;
    v_outcome := 'accepted';
  ELSIF p_action = 'fail' THEN
    IF p_outcome IS NULL OR p_outcome NOT IN ('changed','unsupported','refused','missing','expired')
       OR p_reason IS NULL OR length(p_reason) NOT BETWEEN 1 AND 300 THEN
      v_outcome := 'invalid';
    ELSE
      UPDATE public.folder_reads x
         SET status = 'failed', outcome = p_outcome, reason = p_reason, lease_expires_at = NULL,
             finished_at = now()
       WHERE x.id = r.id;
      v_outcome := 'accepted';
    END IF;
  ELSIF r.kind = 'manifest' THEN
    -- {directory, truncated, entries: [{name, kind, sizeBytes}]}: names relative to the root,
    -- inside the directory listed, at most 100.
    IF p_result IS NULL OR jsonb_typeof(p_result) <> 'object'
       OR jsonb_typeof(p_result->'entries') IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_result->'entries') > 100
       OR jsonb_typeof(p_result->'truncated') IS DISTINCT FROM 'boolean'
       OR p_result->>'directory' IS DISTINCT FROM r.target_path
       OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(p_result->'entries') e(v)
          WHERE jsonb_typeof(e.v) <> 'object'
             OR (SELECT count(*) FROM jsonb_object_keys(e.v)) <> 3
             OR jsonb_typeof(e.v->'name') IS DISTINCT FROM 'string'
             OR length(e.v->>'name') NOT BETWEEN 1 AND 300
             OR e.v->>'name' ~ '[[:cntrl:]\\]' OR e.v->>'name' LIKE '/%'
             OR ('/' || (e.v->>'name') || '/') LIKE '%/../%'
             OR ('/' || (e.v->>'name') || '/') LIKE '%/./%'
             OR e.v->>'name' LIKE '%//%' OR e.v->>'name' LIKE '%/'
             OR (r.target_path <> ''
                 AND left(e.v->>'name', length(r.target_path) + 1) <> r.target_path || '/')
             OR strpos(substr(e.v->>'name', CASE WHEN r.target_path = '' THEN 1
                                                 ELSE length(r.target_path) + 2 END), '/') > 0
             OR e.v->>'kind' IS NULL OR e.v->>'kind' NOT IN ('file','directory')
             OR (e.v->>'kind' = 'file' AND (jsonb_typeof(e.v->'sizeBytes') IS DISTINCT FROM 'number'
                                           OR (e.v->>'sizeBytes')::numeric < 0
                                           OR (e.v->>'sizeBytes')::numeric
                                              <> trunc((e.v->>'sizeBytes')::numeric)))
             OR (e.v->>'kind' = 'directory'
                 AND jsonb_typeof(e.v->'sizeBytes') IS DISTINCT FROM 'null'))
       OR (SELECT count(DISTINCT e.v->>'name') FROM jsonb_array_elements(p_result->'entries') e(v))
          <> jsonb_array_length(p_result->'entries') THEN
      v_outcome := 'invalid';
    ELSE
      SELECT coalesce(jsonb_agg(jsonb_build_object('id', gen_random_uuid(), 'name', e.v->>'name',
                                                   'kind', e.v->>'kind',
                                                   'sizeBytes', e.v->'sizeBytes')
                                ORDER BY e.v->>'name' COLLATE "C"), '[]'::jsonb)
        INTO v_entries FROM jsonb_array_elements(p_result->'entries') e(v);
      SELECT 'sha256:' || encode(sha256(convert_to(
               'aicos folder manifest v1' || chr(10) || r.root_id::text || chr(10)
               || r.root_generation::text || chr(10) || r.target_path || chr(10)
               || (p_result->>'truncated') || chr(10)
               || coalesce(string_agg((e.v->>'kind') || ' ' || coalesce(e.v->>'sizeBytes', '-')
                                      || ' ' || (e.v->>'name'), chr(10)
                                      ORDER BY e.v->>'name' COLLATE "C"), ''),
               'UTF8')), 'hex')
        INTO v_digest FROM jsonb_array_elements(p_result->'entries') e(v);
      INSERT INTO public.folder_manifests (tenant_id, company_id, root_id, generation, directory,
                                           digest, entries, truncated)
      VALUES (r.tenant_id, r.company_id, r.root_id, r.root_generation, r.target_path, v_digest,
              v_entries, (p_result->>'truncated')::boolean)
      RETURNING id INTO v_manifest;
      UPDATE public.folder_reads x
         SET status = 'completed',
             outcome = CASE WHEN (p_result->>'truncated')::boolean THEN 'truncated'
                            WHEN jsonb_array_length(v_entries) = 0 THEN 'empty'
                            ELSE 'ready' END,
             result = jsonb_build_object('manifestId', v_manifest, 'digest', v_digest,
                                         'entryCount', jsonb_array_length(v_entries)),
             lease_expires_at = NULL, finished_at = now()
       WHERE x.id = r.id;
      PERFORM public.folder_retention_purge(r.tenant_id);
      v_outcome := 'accepted';
    END IF;
  ELSE
    -- preview / pinned: {digest, sizeBytes, previewBytes, truncated}; the bytes stay with the API.
    IF p_result IS NULL OR jsonb_typeof(p_result) <> 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(p_result)) <> 4
       OR p_result->>'digest' IS NULL OR p_result->>'digest' !~ '^sha256:[0-9a-f]{64}$'
       OR jsonb_typeof(p_result->'sizeBytes') IS DISTINCT FROM 'number'
       OR jsonb_typeof(p_result->'previewBytes') IS DISTINCT FROM 'number'
       OR jsonb_typeof(p_result->'truncated') IS DISTINCT FROM 'boolean'
       OR (p_result->>'sizeBytes')::numeric < 0
       OR (p_result->>'previewBytes')::numeric NOT BETWEEN 0 AND 65536
       OR (p_result->>'previewBytes')::numeric > (p_result->>'sizeBytes')::numeric THEN
      v_outcome := 'invalid';
    ELSIF r.kind = 'pinned' AND p_result->>'digest' <> r.expected_digest THEN
      UPDATE public.folder_reads x
         SET status = 'failed', outcome = 'changed', lease_expires_at = NULL, finished_at = now(),
             reason = 'The captured revision no longer matches the pinned digest.'
       WHERE x.id = r.id;
      v_outcome := 'accepted';
    ELSE
      IF r.kind = 'preview' THEN
        SELECT e.v INTO v_entry FROM public.folder_manifests m,
               jsonb_array_elements(m.entries) e(v)
         WHERE m.tenant_id = r.tenant_id AND m.id = r.manifest_id
           AND e.v->>'id' = r.entry_id::text;
        UPDATE public.folder_manifests m SET last_used_at = now()
         WHERE m.tenant_id = r.tenant_id AND m.id = r.manifest_id AND m.last_used_at < now();
      END IF;
    END IF;
    IF v_outcome IS NULL AND r.kind = 'preview'
       AND (v_entry->>'sizeBytes')::bigint IS DISTINCT FROM (p_result->>'sizeBytes')::bigint THEN
      UPDATE public.folder_reads x
         SET status = 'failed', outcome = 'changed', lease_expires_at = NULL, finished_at = now(),
             reason = 'The file changed after it was listed; list the folder again.'
       WHERE x.id = r.id;
      v_outcome := 'accepted';
    ELSIF v_outcome IS NULL THEN
      UPDATE public.folder_reads x
         SET status = 'completed',
             outcome = CASE WHEN (p_result->>'truncated')::boolean THEN 'truncated' ELSE 'ready' END,
             result = jsonb_build_object('digest', p_result->>'digest',
                                         'sizeBytes', (p_result->>'sizeBytes')::bigint,
                                         'previewBytes', (p_result->>'previewBytes')::integer,
                                         'truncated', (p_result->>'truncated')::boolean,
                                         'listedSizeBytes', v_entry->'sizeBytes'),
             lease_expires_at = NULL, finished_at = now()
       WHERE x.id = r.id;
      v_outcome := 'accepted';
    END IF;
  END IF;
  IF r.id IS NOT NULL AND r.target_installation_id = v_inst THEN
    SELECT x.outcome INTO v_read_outcome FROM public.folder_reads x WHERE x.id = r.id;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'accepted' THEN v_expires END, v_manifest,
                      v_read_outcome;
END $$;

REVOKE ALL ON FUNCTION auth.folder_root_register(text, uuid, uuid, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.folder_read_lease(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.folder_read_report(text, uuid, uuid, uuid, text, jsonb, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.folder_root_register(text, uuid, uuid, integer, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.folder_read_lease(text, uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.folder_read_report(text, uuid, uuid, uuid, text, jsonb, text, text)
  TO app_runtime;
