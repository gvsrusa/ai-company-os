/*
 * Cowork 10b (ADR-0226 addendum): find identical files and review each removal against a
 * surviving copy.
 *
 * - `folder_installation_capabilities` admits `dedup-guard-v1`: the worker hashes granted roots
 *   for duplicates and its batch publication enforces a survivor guard.
 * - `file_duplicate_scans` (+ `file_duplicate_scan_roots`): one bounded hashing scan of selected
 *   granted roots on one installation, leased only by that installation (`file-batch-transport`).
 * - `file_batch_survivor_guards`: the immutable survivor guard of a duplicate-removal batch,
 *   bound to the batch and, once staged, to its manifest digest.
 * - `file_batch_attempt_current` also requires, for a guarded batch: deletes only, the capability,
 *   the survivor's root generation and read grant, and (publish/reconcile) the guard's manifest.
 *   A guarded attempt that fails it is cancelled before it is leased.
 * - `auth.file_batch_lease` emits `survivorGuard` on every lease of a guarded batch (stage,
 *   publish including retries, reconcile). Ordinary batches are described exactly as before and
 *   keep the v1 selection digest.
 */

-- ------------------------------------------------------------------ capability
ALTER TABLE folder_installation_capabilities NO FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_installation_capabilities
  DROP CONSTRAINT folder_installation_capabilities_capabilities_check;
ALTER TABLE folder_installation_capabilities
  ADD CONSTRAINT folder_installation_capabilities_capabilities_check
    CHECK (capabilities <@ ARRAY['intake-v1','batch-ops-v2','dedup-guard-v1']::text[]);
ALTER TABLE folder_installation_capabilities FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION auth.folder_capabilities_report(p_token_sha256 text,
                                                           p_installation_id uuid,
                                                           p_capabilities text[])
  RETURNS TABLE (outcome text, capabilities text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; v_caps text[];
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL OR p_capabilities IS NULL THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL THEN
    RETURN QUERY SELECT 'installation_required'::text, NULL::text[];
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::text[];
    RETURN;
  END IF;
  v_caps := ARRAY(SELECT DISTINCT c FROM unnest(p_capabilities) c
                   WHERE c = ANY (ARRAY['intake-v1','batch-ops-v2','dedup-guard-v1']) ORDER BY c);
  PERFORM set_config('app.definer', 'folder-intake-transport', true);
  INSERT INTO public.folder_installation_capabilities AS x
         (tenant_id, pool_id, installation_id, capabilities)
  VALUES (v_tenant, v_pool, v_inst, v_caps)
  ON CONFLICT (tenant_id, installation_id)
  DO UPDATE SET capabilities = EXCLUDED.capabilities, reported_at = now();
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'recorded'::text, v_caps;
END $$;

CREATE POLICY folder_installation_capabilities_batch_definer ON folder_installation_capabilities
  FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport');

-- ------------------------------------------------------------------ duplicate scans
CREATE TABLE file_duplicate_scans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  -- The request: one row per installation it reaches.
  scan_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','leased','completed','failed','expired','cancelled')),
  outcome text CHECK (outcome IN ('scanned','refused','expired','revoked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  lease_id uuid,
  lease_expires_at timestamptz,
  leased_at timestamptz,
  -- Relative paths, sizes, digests and opaque file identities only; never bytes or host paths.
  result jsonb CHECK (result IS NULL OR (jsonb_typeof(result) = 'object'
                                         AND octet_length(result::text) <= 1048576)),
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, project_id, id),
  UNIQUE (tenant_id, scan_id, installation_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id),
  CHECK ((status = 'leased') = (lease_expires_at IS NOT NULL)),
  CHECK (status <> 'leased' OR (lease_id IS NOT NULL AND leased_at IS NOT NULL AND attempts >= 1)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (finished_at IS NOT NULL)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (outcome IS NOT NULL)),
  CHECK ((status = 'completed') = (result IS NOT NULL))
);
CREATE INDEX file_duplicate_scans_open ON file_duplicate_scans (tenant_id, installation_id, created_at)
  WHERE status IN ('queued','leased');
CREATE INDEX file_duplicate_scans_request ON file_duplicate_scans (tenant_id, scan_id);

-- The roots one scan covers, each under the read grant and generation in force when requested.
CREATE TABLE file_duplicate_scan_roots (
  tenant_id uuid NOT NULL,
  part_id uuid NOT NULL,
  project_id uuid NOT NULL,
  root_id uuid NOT NULL,
  root_generation integer NOT NULL CHECK (root_generation >= 1),
  grant_id uuid NOT NULL,
  grant_version integer NOT NULL,
  PRIMARY KEY (tenant_id, part_id, root_id),
  FOREIGN KEY (tenant_id, project_id, part_id) REFERENCES file_duplicate_scans (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, root_id) REFERENCES folder_roots (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id, grant_id) REFERENCES project_folder_grants (tenant_id, project_id, id)
);
CREATE TRIGGER file_duplicate_scan_roots_immutable BEFORE UPDATE OR DELETE ON file_duplicate_scan_roots
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A scan keeps its request; a finished scan is final; attempts only grow.
CREATE FUNCTION file_duplicate_scan_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.scan_id, NEW.company_id, NEW.project_id, NEW.actor_id,
      NEW.pool_id, NEW.installation_id, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.scan_id, OLD.company_id, OLD.project_id,
                       OLD.actor_id, OLD.pool_id, OLD.installation_id, OLD.expires_at,
                       OLD.created_at) THEN
    RAISE EXCEPTION 'a duplicate scan keeps its request' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed','failed','expired','cancelled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a finished duplicate scan is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'duplicate scan attempts only grow' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION file_duplicate_scan_guard() FROM PUBLIC;
CREATE TRIGGER file_duplicate_scans_guard BEFORE UPDATE ON file_duplicate_scans
  FOR EACH ROW EXECUTE FUNCTION file_duplicate_scan_guard();
CREATE TRIGGER file_duplicate_scans_no_delete BEFORE DELETE ON file_duplicate_scans
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ survivor guards
CREATE TABLE file_batch_survivor_guards (
  tenant_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  project_id uuid NOT NULL,
  -- The scan part whose verified digests the removal was reviewed against.
  scan_part_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  survivor_root_id uuid NOT NULL,
  survivor_generation integer NOT NULL CHECK (survivor_generation >= 1),
  survivor_grant_id uuid NOT NULL,
  survivor_grant_version integer NOT NULL,
  survivor_path text NOT NULL CHECK (public.file_batch_path_ok(survivor_path)),
  survivor_digest text NOT NULL CHECK (survivor_digest ~ '^sha256:[0-9a-f]{64}$'),
  survivor_size bigint NOT NULL CHECK (survivor_size >= 1),
  -- The reviewed-operation digest (ADR-0226 addendum) of the whole cleanup a person confirmed,
  -- and the Idempotency-Key of that confirmation (a replay returns the same batches).
  review_digest text NOT NULL CHECK (review_digest ~ '^sha256:[0-9a-f]{64}$'),
  request_key text NOT NULL CHECK (request_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  -- Set once, by the installation transport, when the batch is staged.
  manifest_digest text CHECK (manifest_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, batch_id),
  FOREIGN KEY (tenant_id, project_id, batch_id) REFERENCES file_batches (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, project_id, scan_part_id)
    REFERENCES file_duplicate_scans (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, survivor_root_id) REFERENCES folder_roots (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id, survivor_grant_id)
    REFERENCES project_folder_grants (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX file_batch_survivor_guards_scan ON file_batch_survivor_guards (tenant_id, scan_part_id);
CREATE INDEX file_batch_survivor_guards_request
  ON file_batch_survivor_guards (tenant_id, project_id, request_key);

CREATE FUNCTION file_batch_survivor_guard_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.batch_id, NEW.project_id, NEW.scan_part_id, NEW.installation_id,
      NEW.survivor_root_id, NEW.survivor_generation, NEW.survivor_grant_id,
      NEW.survivor_grant_version, NEW.survivor_path, NEW.survivor_digest, NEW.survivor_size,
      NEW.review_digest, NEW.request_key, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.batch_id, OLD.project_id, OLD.scan_part_id,
                       OLD.installation_id, OLD.survivor_root_id, OLD.survivor_generation,
                       OLD.survivor_grant_id, OLD.survivor_grant_version, OLD.survivor_path,
                       OLD.survivor_digest, OLD.survivor_size, OLD.review_digest,
                       OLD.request_key, OLD.created_by, OLD.created_at)
     OR OLD.manifest_digest IS NOT NULL
     OR current_setting('app.definer', true) IS DISTINCT FROM 'file-batch-transport' THEN
    RAISE EXCEPTION 'a survivor guard is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION file_batch_survivor_guard_guard() FROM PUBLIC;
CREATE TRIGGER file_batch_survivor_guards_guard BEFORE UPDATE ON file_batch_survivor_guards
  FOR EACH ROW EXECUTE FUNCTION file_batch_survivor_guard_guard();
CREATE TRIGGER file_batch_survivor_guards_no_delete BEFORE DELETE ON file_batch_survivor_guards
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- When a guarded batch is staged, its guard is bound to that (immutable) manifest.
CREATE FUNCTION file_batch_survivor_guard_bind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.file_batch_survivor_guards g
     SET manifest_digest = NEW.manifest_digest
   WHERE g.tenant_id = NEW.tenant_id AND g.batch_id = NEW.id AND g.manifest_digest IS NULL;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION file_batch_survivor_guard_bind() FROM PUBLIC;
CREATE TRIGGER file_batches_bind_survivor_guard AFTER UPDATE OF manifest_digest ON file_batches
  FOR EACH ROW WHEN (OLD.manifest_digest IS NULL AND NEW.manifest_digest IS NOT NULL)
  EXECUTE FUNCTION file_batch_survivor_guard_bind();

-- ------------------------------------------------------------------ privileges and RLS
ALTER TABLE file_duplicate_scans ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_duplicate_scans FORCE ROW LEVEL SECURITY;
ALTER TABLE file_duplicate_scan_roots ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_duplicate_scan_roots FORCE ROW LEVEL SECURITY;
ALTER TABLE file_batch_survivor_guards ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_batch_survivor_guards FORCE ROW LEVEL SECURITY;
REVOKE ALL ON file_duplicate_scans, file_duplicate_scan_roots, file_batch_survivor_guards
  FROM PUBLIC, app_runtime, aicos_worker;

-- Any active member may scan what the project may read (a scan changes nothing).
CREATE POLICY file_duplicate_scans_read ON file_duplicate_scans FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY file_duplicate_scans_create ON file_duplicate_scans FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id() AND status = 'queued' AND attempts = 0
              AND expires_at <= now() + interval '15 minutes');
GRANT SELECT ON file_duplicate_scans TO app_runtime;
GRANT INSERT (tenant_id, scan_id, company_id, project_id, actor_id, pool_id, installation_id,
              expires_at)
  ON file_duplicate_scans TO app_runtime;

CREATE POLICY file_duplicate_scan_roots_read ON file_duplicate_scan_roots FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY file_duplicate_scan_roots_create ON file_duplicate_scan_roots FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM file_duplicate_scans s
                           WHERE s.tenant_id = file_duplicate_scan_roots.tenant_id
                             AND s.id = file_duplicate_scan_roots.part_id
                             AND s.actor_id = auth.current_user_id() AND s.status = 'queued'
                             AND public.folder_intake_grant_current(
                                   s.tenant_id, file_duplicate_scan_roots.grant_id,
                                   file_duplicate_scan_roots.grant_version,
                                   file_duplicate_scan_roots.root_id,
                                   file_duplicate_scan_roots.root_generation,
                                   s.installation_id)));
GRANT SELECT ON file_duplicate_scan_roots TO app_runtime;
GRANT INSERT (tenant_id, part_id, project_id, root_id, root_generation, grant_id, grant_version)
  ON file_duplicate_scan_roots TO app_runtime;

-- A guard is written with its batch, by the batch's author, while the batch is still staging,
-- for the batch's own installation and a survivor whose read grant and root are in force.
CREATE POLICY file_batch_survivor_guards_read ON file_batch_survivor_guards FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY file_batch_survivor_guards_create ON file_batch_survivor_guards FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND created_by = auth.current_user_id() AND manifest_digest IS NULL
              AND EXISTS (SELECT 1 FROM file_batches b
                           WHERE b.tenant_id = file_batch_survivor_guards.tenant_id
                             AND b.id = file_batch_survivor_guards.batch_id
                             AND b.status = 'staging' AND b.created_by = auth.current_user_id()
                             AND b.installation_id = file_batch_survivor_guards.installation_id)
              AND public.folder_intake_grant_current(
                    tenant_id, survivor_grant_id, survivor_grant_version, survivor_root_id,
                    survivor_generation, installation_id));
GRANT SELECT ON file_batch_survivor_guards TO app_runtime;
GRANT INSERT (tenant_id, batch_id, project_id, scan_part_id, installation_id, survivor_root_id,
              survivor_generation, survivor_grant_id, survivor_grant_version, survivor_path,
              survivor_digest, survivor_size, review_digest, request_key, created_by)
  ON file_batch_survivor_guards TO app_runtime;

-- Definer access (installation credential, no tenant context).
CREATE POLICY file_duplicate_scans_definer ON file_duplicate_scans FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport')
  WITH CHECK (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY file_duplicate_scan_roots_definer ON file_duplicate_scan_roots FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY file_batch_survivor_guards_definer ON file_batch_survivor_guards FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport')
  WITH CHECK (current_setting('app.definer', true) = 'file-batch-transport');

-- ------------------------------------------------------------------ scan transport

-- Whether a scan may still reach the machine: every root's read grant, generation and
-- installation are in force and the installation reports `dedup-guard-v1`.
CREATE FUNCTION public.file_duplicate_scan_current(p_tenant uuid, p_part uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM public.file_duplicate_scans s
      JOIN public.folder_installation_capabilities c
        ON c.tenant_id = s.tenant_id AND c.installation_id = s.installation_id
     WHERE s.tenant_id = p_tenant AND s.id = p_part
       AND 'dedup-guard-v1' = ANY (c.capabilities)
       AND NOT EXISTS (
         SELECT 1 FROM public.file_duplicate_scan_roots r
          WHERE r.tenant_id = s.tenant_id AND r.part_id = s.id
            AND NOT public.folder_intake_grant_current(r.tenant_id, r.grant_id, r.grant_version,
                                                       r.root_id, r.root_generation,
                                                       s.installation_id))));
END $$;
REVOKE ALL ON FUNCTION public.file_duplicate_scan_current(uuid, uuid) FROM PUBLIC;

/*
 * Leases the oldest open scan for the calling installation. Scans past their deadline expire;
 * scans whose grants, roots or installation changed (or whose installation stopped reporting
 * `dedup-guard-v1`) are cancelled as revoked. Outcomes: leased, none, installation_required,
 * wrong_installation.
 */
CREATE FUNCTION auth.file_duplicate_scan_lease(p_token_sha256 text, p_installation_id uuid)
  RETURNS TABLE (outcome text, scan_id uuid, lease_id uuid, input jsonb, attempt integer,
                 lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; v_id uuid; x record;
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
    RETURN QUERY SELECT 'installation_required'::text, NULL::uuid, NULL::uuid, NULL::jsonb,
                        NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::uuid, NULL::uuid, NULL::jsonb,
                        NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'file-batch-transport', true);
  FOR x IN
    SELECT s.id, s.attempts, s.expires_at <= now() AS past
      FROM public.file_duplicate_scans s
     WHERE s.tenant_id = v_tenant AND s.installation_id = v_inst
       AND (s.status = 'queued' OR (s.status = 'leased' AND s.lease_expires_at <= now()))
       AND (s.expires_at <= now() OR (s.status = 'leased' AND s.attempts >= 3)
            OR NOT public.file_duplicate_scan_current(v_tenant, s.id))
     FOR UPDATE OF s
  LOOP
    UPDATE public.file_duplicate_scans s
       SET status = CASE WHEN x.past OR x.attempts >= 3 THEN 'expired' ELSE 'cancelled' END,
           outcome = CASE WHEN x.past OR x.attempts >= 3 THEN 'expired' ELSE 'revoked' END,
           lease_expires_at = NULL, finished_at = now(),
           reason = CASE WHEN x.past OR x.attempts >= 3
                         THEN 'The installation did not finish the scan before it expired.'
                         ELSE 'A grant, folder or the installation changed before the scan began.' END
     WHERE s.id = x.id;
  END LOOP;
  SELECT c.id INTO v_id FROM public.file_duplicate_scans c
   WHERE c.tenant_id = v_tenant AND c.installation_id = v_inst
     AND (c.status = 'queued'
          OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3))
     AND c.expires_at > now()
   ORDER BY c.created_at, c.id
   LIMIT 1
   FOR UPDATE SKIP LOCKED;
  IF v_id IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::uuid, NULL::jsonb, NULL::integer,
                        NULL::timestamptz;
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE public.file_duplicate_scans s
       SET status = 'leased', attempts = s.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = LEAST(now() + interval '60 seconds', s.expires_at), leased_at = now()
     WHERE s.id = v_id
    RETURNING 'leased'::text, s.id, s.lease_id,
      jsonb_build_object(
        'scanId', s.id, 'tenantId', s.tenant_id,
        'roots', (SELECT coalesce(jsonb_agg(jsonb_build_object('handle', f.handle,
                                                               'generation', r.root_generation)
                                            ORDER BY f.handle), '[]'::jsonb)
                    FROM public.file_duplicate_scan_roots r
                    JOIN public.folder_roots f ON f.tenant_id = r.tenant_id AND f.id = r.root_id
                   WHERE r.tenant_id = s.tenant_id AND r.part_id = s.id)),
      s.attempts, s.lease_expires_at;
  PERFORM set_config('app.definer', '', true);
END $$;

/*
 * Renews, completes or fails a scan the calling installation holds. The API validates a result's
 * shape before calling. Outcomes: accepted, not_found, wrong_installation, finished, lease_lost,
 * revoked, invalid, installation_required.
 */
CREATE FUNCTION auth.file_duplicate_scan_report(p_token_sha256 text, p_installation_id uuid,
    p_scan_id uuid, p_lease_id uuid, p_action text, p_result jsonb, p_reason text)
  RETURNS TABLE (outcome text, lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; s record; v_outcome text;
        v_expires timestamptz;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL OR p_scan_id IS NULL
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
    RETURN QUERY SELECT 'installation_required'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_inst <> p_installation_id THEN
    RETURN QUERY SELECT 'wrong_installation'::text, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'file-batch-transport', true);
  SELECT * INTO s FROM public.file_duplicate_scans x
   WHERE x.tenant_id = v_tenant AND x.id = p_scan_id FOR UPDATE;
  IF s.id IS NULL THEN
    v_outcome := 'not_found';
  ELSIF s.installation_id <> v_inst THEN
    v_outcome := 'wrong_installation';
  ELSIF s.status IN ('completed','failed','expired','cancelled') THEN
    v_outcome := 'finished';
  ELSIF s.status <> 'leased' OR s.lease_id IS DISTINCT FROM p_lease_id
        OR s.lease_expires_at <= now() THEN
    v_outcome := 'lease_lost';
  ELSIF s.expires_at <= now() OR NOT public.file_duplicate_scan_current(v_tenant, s.id) THEN
    UPDATE public.file_duplicate_scans x
       SET status = CASE WHEN s.expires_at <= now() THEN 'expired' ELSE 'cancelled' END,
           outcome = CASE WHEN s.expires_at <= now() THEN 'expired' ELSE 'revoked' END,
           lease_expires_at = NULL, finished_at = now(),
           reason = CASE WHEN s.expires_at <= now()
                         THEN 'The installation answered after the scan expired.'
                         ELSE 'A grant, folder or the installation changed before the answer arrived.' END
     WHERE x.id = s.id;
    v_outcome := CASE WHEN s.expires_at <= now() THEN 'finished' ELSE 'revoked' END;
  ELSIF p_action = 'renew' THEN
    UPDATE public.file_duplicate_scans x
       SET lease_expires_at = LEAST(now() + interval '60 seconds', x.expires_at)
     WHERE x.id = s.id RETURNING x.lease_expires_at INTO v_expires;
    v_outcome := 'accepted';
  ELSIF p_action = 'complete' THEN
    IF p_result IS NULL OR jsonb_typeof(p_result) <> 'object'
       OR NOT (p_result ?& ARRAY['files','coverage'])
       OR jsonb_typeof(p_result->'files') <> 'array'
       OR jsonb_array_length(p_result->'files') > 2000
       OR jsonb_typeof(p_result->'coverage') <> 'object'
       OR octet_length(p_result::text) > 1048576
       -- Every file is in one of the scan's own roots.
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_result->'files') e(v)
                   WHERE jsonb_typeof(e.v) <> 'object' OR NOT EXISTS (
                     SELECT 1 FROM public.file_duplicate_scan_roots r
                       JOIN public.folder_roots f ON f.tenant_id = r.tenant_id AND f.id = r.root_id
                      WHERE r.tenant_id = s.tenant_id AND r.part_id = s.id
                        AND f.handle::text = e.v->>'rootHandle')) THEN
      v_outcome := 'invalid';
    ELSE
      UPDATE public.file_duplicate_scans x
         SET status = 'completed', outcome = 'scanned', result = p_result,
             lease_expires_at = NULL, finished_at = now()
       WHERE x.id = s.id;
      v_outcome := 'accepted';
    END IF;
  ELSE
    IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 1 AND 300 THEN
      v_outcome := 'invalid';
    ELSE
      UPDATE public.file_duplicate_scans x
         SET status = 'failed', outcome = 'refused', reason = p_reason,
             lease_expires_at = NULL, finished_at = now()
       WHERE x.id = s.id;
      v_outcome := 'accepted';
    END IF;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'accepted' THEN v_expires END;
END $$;

REVOKE ALL ON FUNCTION auth.file_duplicate_scan_lease(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.file_duplicate_scan_report(text, uuid, uuid, uuid, text, jsonb, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.file_duplicate_scan_lease(text, uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.file_duplicate_scan_report(text, uuid, uuid, uuid, text, jsonb, text)
  TO app_runtime;

-- ------------------------------------------------------------------ guarded batches

/*
 * 0211's currentness, plus for a guarded (duplicate-removal) batch: deletes only, the batch's own
 * installation still reports `dedup-guard-v1`, the survivor's root is active at the reviewed
 * generation on that installation under the reviewed read grant, and a publication or
 * reconciliation is of the manifest the guard was bound to.
 */
CREATE OR REPLACE FUNCTION public.file_batch_attempt_current(p_tenant uuid, p_attempt uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM public.file_batch_attempts a
      JOIN public.folder_roots f ON f.tenant_id = a.tenant_id AND f.id = a.root_id
     WHERE a.tenant_id = p_tenant AND a.id = p_attempt
       AND f.generation = a.root_generation AND f.installation_id = a.installation_id
       AND public.file_batch_grant_current(a.tenant_id, a.grant_id, a.grant_version,
             CASE WHEN a.kind = 'stage' THEN 'stage' ELSE 'publish' END)
       AND NOT EXISTS (
         SELECT 1 FROM public.file_batch_operations o
          WHERE o.tenant_id = a.tenant_id AND o.batch_id = a.batch_id
            AND ((o.source_root_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM public.project_folder_grants g
                      JOIN public.folder_roots s ON s.tenant_id = g.tenant_id AND s.id = g.root_id
                     WHERE g.tenant_id = o.tenant_id AND g.id = o.source_grant_id
                       AND g.version = o.source_grant_version AND g.revoked_at IS NULL
                       AND s.id = o.source_root_id AND s.status = 'active'
                       AND s.generation = o.source_root_generation
                       AND s.installation_id = a.installation_id))
              OR (o.intake_item_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM public.folder_intake_items it
                     WHERE it.tenant_id = o.tenant_id AND it.id = o.intake_item_id
                       AND it.state = 'pinned'))))
       AND (NOT EXISTS (SELECT 1 FROM public.file_batch_survivor_guards g
                         WHERE g.tenant_id = a.tenant_id AND g.batch_id = a.batch_id)
            OR EXISTS (
              SELECT 1 FROM public.file_batch_survivor_guards g
                JOIN public.folder_installation_capabilities c
                  ON c.tenant_id = g.tenant_id AND c.installation_id = g.installation_id
               WHERE g.tenant_id = a.tenant_id AND g.batch_id = a.batch_id
                 AND g.installation_id = a.installation_id
                 AND 'dedup-guard-v1' = ANY (c.capabilities)
                 AND (a.kind = 'stage' OR g.manifest_digest = a.manifest_digest)
                 AND public.folder_intake_grant_current(g.tenant_id, g.survivor_grant_id,
                       g.survivor_grant_version, g.survivor_root_id, g.survivor_generation,
                       g.installation_id)
                 AND NOT EXISTS (SELECT 1 FROM public.file_batch_operations o
                                  WHERE o.tenant_id = a.tenant_id AND o.batch_id = a.batch_id
                                    AND o.kind <> 'delete')))));
END $$;

/*
 * 0211's lease, now emitting the survivor guard of a guarded batch with every stage, publish
 * (including a re-lease after a lost lease) and reconcile instruction. An ordinary batch's
 * description is unchanged.
 */
CREATE OR REPLACE FUNCTION auth.file_batch_lease(p_token_sha256 text, p_installation_id uuid)
  RETURNS TABLE (outcome text, attempt_id uuid, lease_id uuid, kind text, input jsonb,
                 attempt integer, lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  v_id uuid; x record;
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
  PERFORM set_config('app.definer', 'file-batch-transport', true);
  FOR x IN
    SELECT a.id, a.attempts, a.expires_at <= now() AS past
      FROM public.file_batch_attempts a
     WHERE a.tenant_id = v_tenant AND a.installation_id = v_inst
       AND (a.status = 'queued' OR (a.status = 'leased' AND a.lease_expires_at <= now()))
       AND (a.expires_at <= now() OR (a.status = 'leased' AND a.attempts >= 3)
            OR NOT public.file_batch_attempt_current(v_tenant, a.id))
     FOR UPDATE OF a
  LOOP
    UPDATE public.file_batch_attempts a
       SET status = CASE WHEN x.past OR x.attempts >= 3 THEN 'expired' ELSE 'cancelled' END,
           outcome = CASE WHEN x.past OR x.attempts >= 3 THEN 'expired' ELSE 'revoked' END,
           lease_expires_at = NULL, finished_at = now(),
           reason = CASE WHEN x.past OR x.attempts >= 3
                         THEN 'The installation did not finish before the attempt expired.'
                         ELSE 'The grant, folder, installation or survivor guard changed before the installation began.' END
     WHERE a.id = x.id;
    PERFORM public.file_batch_settle(v_tenant, x.id, x.attempts > 0);
  END LOOP;
  SELECT c.id INTO v_id FROM public.file_batch_attempts c
   WHERE c.tenant_id = v_tenant AND c.installation_id = v_inst
     AND (c.status = 'queued'
          OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3))
     AND c.expires_at > now()
   ORDER BY c.created_at, c.id
   LIMIT 1
   FOR UPDATE SKIP LOCKED;
  IF v_id IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::uuid, NULL::text, NULL::jsonb,
                        NULL::integer, NULL::timestamptz;
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE public.file_batch_attempts a
       SET status = 'leased', attempts = a.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = LEAST(now() + interval '60 seconds', a.expires_at), leased_at = now()
      FROM public.folder_roots f
     WHERE a.id = v_id AND f.tenant_id = a.tenant_id AND f.id = a.root_id
    RETURNING 'leased'::text, a.id, a.lease_id, a.kind,
      jsonb_build_object(
        'attemptId', a.id, 'batchId', a.batch_id, 'tenantId', a.tenant_id, 'kind', a.kind,
        'handle', f.handle, 'generation', a.root_generation,
        'manifestDigest', a.manifest_digest, 'selectionDigest', a.selection_digest,
        'operations', CASE
          WHEN a.kind = 'stage' THEN (
            SELECT coalesce(jsonb_agg(
                     jsonb_build_object('operationId', o.id, 'kind', o.kind,
                                        'sources', to_jsonb(o.sources),
                                        'destination', o.destination)
                     || CASE WHEN o.intake_item_id IS NULL THEN '{}'::jsonb
                             ELSE jsonb_build_object(
                               'intakeItemId', o.intake_item_id,
                               'intakeDigest', (SELECT it.received_digest
                                                  FROM public.folder_intake_items it
                                                 WHERE it.tenant_id = o.tenant_id
                                                   AND it.id = o.intake_item_id)) END
                     || CASE WHEN o.source_root_id IS NULL THEN '{}'::jsonb
                             ELSE jsonb_build_object(
                               'sourceHandle', (SELECT s.handle FROM public.folder_roots s
                                                 WHERE s.tenant_id = o.tenant_id
                                                   AND s.id = o.source_root_id),
                               'sourceGeneration', o.source_root_generation) END
                     ORDER BY o.ordinal), '[]'::jsonb)
              FROM public.file_batch_operations o
             WHERE o.tenant_id = a.tenant_id AND o.batch_id = a.batch_id)
          ELSE (
            SELECT coalesce(jsonb_agg(jsonb_build_object('operationId', r.operation_id,
                                                         'confirmation', r.confirmation)
                                      ORDER BY o.ordinal), '[]'::jsonb)
              FROM public.file_batch_receipts r
              JOIN public.file_batch_operations o
                ON o.tenant_id = r.tenant_id AND o.id = r.operation_id
             WHERE r.tenant_id = a.tenant_id AND r.attempt_id = a.id)
          END)
      || coalesce((
        SELECT jsonb_build_object('survivorGuard', jsonb_build_object(
                 'handle', s.handle, 'generation', g.survivor_generation,
                 'path', g.survivor_path, 'digest', g.survivor_digest,
                 'sizeBytes', g.survivor_size))
          FROM public.file_batch_survivor_guards g
          JOIN public.folder_roots s ON s.tenant_id = g.tenant_id AND s.id = g.survivor_root_id
         WHERE g.tenant_id = a.tenant_id AND g.batch_id = a.batch_id), '{}'::jsonb),
      a.attempts, a.lease_expires_at;
  PERFORM set_config('app.definer', '', true);
END $$;
