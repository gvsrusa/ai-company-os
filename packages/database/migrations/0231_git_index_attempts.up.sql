/*
 * Cowork 10c (ADR-0235): review and change the index of one granted Git worktree.
 *
 * - `folder_installation_capabilities` admits `git-index-v1`: the installation inspects Git
 *   worktrees inside granted roots and changes one worktree's index under its own lock.
 * - `git_index_attempts`: an inspection (read-only, any member who may read the project) or a
 *   reviewed mutation (stage, unstage or discard exact paths of one worktree) bound to the
 *   installation, root generation, read grant, publish write grant, worktree, HEAD, index
 *   checksum, working digests and reviewed digest. Leased only by that installation, only while
 *   it reports `git-index-v1`, its grants and root are current and (mutations) it is the
 *   company's dedicated write-back host.
 * - `git_index_receipts`: one immutable ADR-0226 addendum receipt per reviewed path.
 * - An interrupted mutation is leased again to the same installation, which reconciles it from its
 *   journal before anything else; one that can no longer be leased after it was handed out ends
 *   as `reconciliation`, never as "nothing happened".
 * Transport functions reuse the `file-batch-transport` definer (as 0230 does).
 */

-- ------------------------------------------------------------------ capability
ALTER TABLE folder_installation_capabilities NO FORCE ROW LEVEL SECURITY;
ALTER TABLE folder_installation_capabilities
  DROP CONSTRAINT folder_installation_capabilities_capabilities_check;
ALTER TABLE folder_installation_capabilities
  ADD CONSTRAINT folder_installation_capabilities_capabilities_check
    CHECK (capabilities <@ ARRAY['intake-v1','batch-ops-v2','dedup-guard-v1','git-index-v1']::text[]);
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
                   WHERE c = ANY (ARRAY['intake-v1','batch-ops-v2','dedup-guard-v1','git-index-v1'])
                   ORDER BY c);
  PERFORM set_config('app.definer', 'folder-intake-transport', true);
  INSERT INTO public.folder_installation_capabilities AS x
         (tenant_id, pool_id, installation_id, capabilities)
  VALUES (v_tenant, v_pool, v_inst, v_caps)
  ON CONFLICT (tenant_id, installation_id)
  DO UPDATE SET capabilities = EXCLUDED.capabilities, reported_at = now();
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'recorded'::text, v_caps;
END $$;

-- ------------------------------------------------------------------ attempts
CREATE TABLE git_index_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  root_id uuid NOT NULL,
  root_generation integer NOT NULL CHECK (root_generation >= 1),
  grant_id uuid NOT NULL,
  grant_version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('inspect','mutate')),
  -- Mutations only: the inspection reviewed, the publish grant, the reviewed instruction
  -- (`{action, worktreeId, worktree, head, indexChecksum, reviewDigest, paths}`), its digest and
  -- the Idempotency-Key of the confirmation.
  inspection_id uuid,
  write_grant_id uuid,
  write_grant_version integer,
  action text CHECK (action IN ('stage','unstage','discard')),
  instruction jsonb CHECK (instruction IS NULL OR (jsonb_typeof(instruction) = 'object'
                                                   AND octet_length(instruction::text) <= 262144)),
  review_digest text CHECK (review_digest ~ '^sha256:[0-9a-f]{64}$'),
  request_key text CHECK (request_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','leased','completed','failed','expired','cancelled')),
  outcome text CHECK (outcome IN ('inspected','applied','partial','refused','reconciliation',
                                  'expired','revoked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  lease_id uuid,
  lease_expires_at timestamptz,
  leased_at timestamptz,
  -- Inspections: relative paths, states, digests and bounded diffs of granted worktrees only.
  -- Mutations: the index checksum after the change.
  result jsonb CHECK (result IS NULL OR (jsonb_typeof(result) = 'object'
                                         AND octet_length(result::text) <= 1048576)),
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, root_id) REFERENCES folder_roots (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id, grant_id) REFERENCES project_folder_grants (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, project_id, write_grant_id)
    REFERENCES project_folder_write_grants (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, project_id, inspection_id)
    REFERENCES git_index_attempts (tenant_id, project_id, id),
  CHECK ((kind = 'mutate') = (inspection_id IS NOT NULL AND write_grant_id IS NOT NULL
                              AND write_grant_version IS NOT NULL AND action IS NOT NULL
                              AND instruction IS NOT NULL AND review_digest IS NOT NULL
                              AND request_key IS NOT NULL)),
  CHECK (kind = 'mutate' OR (inspection_id IS NULL AND write_grant_id IS NULL AND action IS NULL
                             AND instruction IS NULL AND review_digest IS NULL
                             AND request_key IS NULL)),
  CHECK ((status = 'leased') = (lease_expires_at IS NOT NULL)),
  CHECK (status <> 'leased' OR (lease_id IS NOT NULL AND leased_at IS NOT NULL AND attempts >= 1)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (finished_at IS NOT NULL)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (outcome IS NOT NULL)),
  CHECK ((status = 'completed') = (result IS NOT NULL))
);
CREATE INDEX git_index_attempts_open ON git_index_attempts (tenant_id, installation_id, created_at)
  WHERE status IN ('queued','leased');
CREATE UNIQUE INDEX git_index_attempts_request
  ON git_index_attempts (tenant_id, project_id, request_key) WHERE request_key IS NOT NULL;
CREATE INDEX git_index_attempts_inspection ON git_index_attempts (tenant_id, inspection_id)
  WHERE inspection_id IS NOT NULL;

-- An attempt keeps its request; a finished attempt is final; attempts only grow.
CREATE FUNCTION git_index_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.actor_id, NEW.pool_id,
      NEW.installation_id, NEW.root_id, NEW.root_generation, NEW.grant_id, NEW.grant_version,
      NEW.kind, NEW.inspection_id, NEW.write_grant_id, NEW.write_grant_version, NEW.action,
      NEW.instruction, NEW.review_digest, NEW.request_key, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.actor_id,
                       OLD.pool_id, OLD.installation_id, OLD.root_id, OLD.root_generation,
                       OLD.grant_id, OLD.grant_version, OLD.kind, OLD.inspection_id,
                       OLD.write_grant_id, OLD.write_grant_version, OLD.action, OLD.instruction,
                       OLD.review_digest, OLD.request_key, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a Git index attempt keeps its request' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed','failed','expired','cancelled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a finished Git index attempt is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'Git index attempts only grow' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION git_index_attempt_guard() FROM PUBLIC;
CREATE TRIGGER git_index_attempts_guard BEFORE UPDATE ON git_index_attempts
  FOR EACH ROW EXECUTE FUNCTION git_index_attempt_guard();
CREATE TRIGGER git_index_attempts_no_delete BEFORE DELETE ON git_index_attempts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE git_index_receipts (
  tenant_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  project_id uuid NOT NULL,
  reference text NOT NULL CHECK (reference ~ '^[A-Za-z0-9._:-]{1,64}$'),
  path text NOT NULL CHECK (public.file_batch_path_ok(path)),
  outcome text NOT NULL CHECK (outcome IN ('confirmed','refused','reconciliation')),
  status text NOT NULL CHECK (status ~ '^[a-z_]{1,40}$'),
  observed text CHECK (observed = 'absent' OR observed ~ '^sha256:[0-9a-f]{64}$'
                       OR observed ~ '^(100644|100755|120000) sha1:[0-9a-f]{40}$'),
  reason text CHECK (length(reason) BETWEEN 1 AND 300),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, attempt_id, reference),
  FOREIGN KEY (tenant_id, project_id, attempt_id) REFERENCES git_index_attempts (tenant_id, project_id, id)
);
CREATE TRIGGER git_index_receipts_immutable BEFORE UPDATE OR DELETE ON git_index_receipts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ privileges and RLS
ALTER TABLE git_index_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE git_index_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE git_index_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE git_index_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON git_index_attempts, git_index_receipts FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY git_index_attempts_read ON git_index_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- An inspection changes nothing: any active member, under a current read grant.
CREATE POLICY git_index_attempts_inspect ON git_index_attempts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND kind = 'inspect' AND actor_id = auth.current_user_id() AND status = 'queued'
              AND attempts = 0 AND expires_at <= now() + interval '15 minutes'
              AND public.folder_intake_grant_current(tenant_id, grant_id, grant_version, root_id,
                                                     root_generation, installation_id));
-- Whether an inspection completed for this root, generation and installation (a function, so
-- the insert policy does not read its own table).
CREATE FUNCTION public.git_index_inspection_ready(p_tenant uuid, p_inspection uuid, p_root uuid,
                                                  p_generation integer, p_installation uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM public.git_index_attempts i
     WHERE i.tenant_id = p_tenant AND i.id = p_inspection AND i.kind = 'inspect'
       AND i.status = 'completed' AND i.root_id = p_root AND i.root_generation = p_generation
       AND i.installation_id = p_installation));
END $$;
REVOKE ALL ON FUNCTION public.git_index_inspection_ready(uuid, uuid, uuid, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.git_index_inspection_ready(uuid, uuid, uuid, integer, uuid)
  TO app_runtime;

-- A mutation: a writer, of a completed inspection of the same root and generation, under a
-- current read grant and a current publish grant on the dedicated installation.
CREATE POLICY git_index_attempts_mutate ON git_index_attempts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND kind = 'mutate' AND actor_id = auth.current_user_id() AND status = 'queued'
              AND attempts = 0 AND expires_at <= now() + interval '15 minutes'
              AND public.folder_intake_grant_current(tenant_id, grant_id, grant_version, root_id,
                                                     root_generation, installation_id)
              AND public.file_batch_grant_current(tenant_id, write_grant_id, write_grant_version,
                                                  'publish')
              AND EXISTS (SELECT 1 FROM project_folder_write_grants w
                           WHERE w.tenant_id = git_index_attempts.tenant_id
                             AND w.id = git_index_attempts.write_grant_id
                             AND w.root_id = git_index_attempts.root_id
                             AND w.installation_id = git_index_attempts.installation_id)
              AND public.git_index_inspection_ready(tenant_id, inspection_id, root_id,
                                                    root_generation, installation_id));
GRANT SELECT ON git_index_attempts TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, actor_id, pool_id, installation_id, root_id,
              root_generation, grant_id, grant_version, kind, inspection_id, write_grant_id,
              write_grant_version, action, instruction, review_digest, request_key, expires_at)
  ON git_index_attempts TO app_runtime;

CREATE POLICY git_index_receipts_read ON git_index_receipts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON git_index_receipts TO app_runtime;

CREATE POLICY git_index_attempts_definer ON git_index_attempts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport')
  WITH CHECK (current_setting('app.definer', true) = 'file-batch-transport');
CREATE POLICY git_index_receipts_definer ON git_index_receipts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'file-batch-transport')
  WITH CHECK (current_setting('app.definer', true) = 'file-batch-transport');

-- ------------------------------------------------------------------ transport

-- Whether an attempt may still reach the machine: its root, generation, read grant and
-- installation are current and it reports `git-index-v1`; a mutation also needs its publish
-- grant on the dedicated installation.
CREATE FUNCTION public.git_index_attempt_current(p_tenant uuid, p_attempt uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT EXISTS (
    SELECT 1 FROM public.git_index_attempts a
      JOIN public.folder_installation_capabilities c
        ON c.tenant_id = a.tenant_id AND c.installation_id = a.installation_id
     WHERE a.tenant_id = p_tenant AND a.id = p_attempt
       AND 'git-index-v1' = ANY (c.capabilities)
       AND public.folder_intake_grant_current(a.tenant_id, a.grant_id, a.grant_version, a.root_id,
                                              a.root_generation, a.installation_id)
       AND (a.kind = 'inspect'
            OR public.file_batch_grant_current(a.tenant_id, a.write_grant_id,
                                               a.write_grant_version, 'publish'))));
END $$;
REVOKE ALL ON FUNCTION public.git_index_attempt_current(uuid, uuid) FROM PUBLIC;

/*
 * Leases the oldest open attempt for the calling installation. An attempt past its deadline, out
 * of tries or no longer current ends: `expired`/`revoked` if it never reached the machine, and
 * `reconciliation` if a mutation was already handed out (its effect is unknown). A mutation whose
 * lease was lost is leased again (the worker reconciles it from its journal first). Outcomes:
 * leased, none, installation_required, wrong_installation.
 */
CREATE FUNCTION auth.git_index_lease(p_token_sha256 text, p_installation_id uuid)
  RETURNS TABLE (outcome text, attempt_id uuid, lease_id uuid, input jsonb, attempt integer,
                 lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; v_id uuid; x record;
        v_ended text; v_out text;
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
    SELECT a.id, a.kind, a.attempts, a.expires_at <= now() AS past,
           a.attempts >= CASE WHEN a.kind = 'mutate' THEN 5 ELSE 3 END AS spent
      FROM public.git_index_attempts a
     WHERE a.tenant_id = v_tenant AND a.installation_id = v_inst
       AND (a.status = 'queued' OR (a.status = 'leased' AND a.lease_expires_at <= now()))
       AND (a.expires_at <= now()
            OR (a.status = 'leased' AND a.attempts >= CASE WHEN a.kind = 'mutate' THEN 5 ELSE 3 END)
            OR NOT public.git_index_attempt_current(v_tenant, a.id))
     FOR UPDATE OF a
  LOOP
    IF x.kind = 'mutate' AND x.attempts >= 1 THEN
      v_ended := 'failed'; v_out := 'reconciliation';
    ELSIF x.past OR x.spent THEN
      v_ended := 'expired'; v_out := 'expired';
    ELSE
      v_ended := 'cancelled'; v_out := 'revoked';
    END IF;
    UPDATE public.git_index_attempts a
       SET status = v_ended, outcome = v_out, lease_expires_at = NULL, finished_at = now(),
           reason = CASE v_out
             WHEN 'reconciliation' THEN 'The change was handed to the installation but not acknowledged; inspect the worktree.'
             WHEN 'expired' THEN 'The installation did not answer before the attempt expired.'
             ELSE 'A grant, the folder or the installation changed before the attempt began.' END
     WHERE a.id = x.id;
  END LOOP;
  SELECT c.id INTO v_id FROM public.git_index_attempts c
   WHERE c.tenant_id = v_tenant AND c.installation_id = v_inst
     AND (c.status = 'queued' OR (c.status = 'leased' AND c.lease_expires_at <= now()))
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
    UPDATE public.git_index_attempts a
       SET status = 'leased', attempts = a.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = LEAST(now() + interval '60 seconds', a.expires_at), leased_at = now()
      FROM public.folder_roots f
     WHERE a.id = v_id AND f.tenant_id = a.tenant_id AND f.id = a.root_id
    RETURNING 'leased'::text, a.id, a.lease_id,
      coalesce(a.instruction, '{}'::jsonb) || jsonb_build_object(
        'attemptId', a.id, 'tenantId', a.tenant_id, 'kind', a.kind, 'handle', f.handle,
        'generation', a.root_generation)
      || CASE WHEN a.kind = 'mutate'
              THEN jsonb_build_object('installationId', a.installation_id) ELSE '{}'::jsonb END,
      a.attempts, a.lease_expires_at;
  PERFORM set_config('app.definer', '', true);
END $$;

/*
 * Renews, completes or fails an attempt the calling installation holds. The API validates the
 * result's shape; this function checks that a mutation's receipts name exactly its reviewed
 * paths, records them and derives the outcome. Outcomes: accepted, not_found,
 * wrong_installation, finished, lease_lost, revoked, invalid, installation_required.
 */
CREATE FUNCTION auth.git_index_report(p_token_sha256 text, p_installation_id uuid,
    p_attempt_id uuid, p_lease_id uuid, p_action text, p_result jsonb, p_reason text)
  RETURNS TABLE (outcome text, lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; a record; v_outcome text;
        v_expires timestamptz; v_final text;
BEGIN
  IF p_token_sha256 IS NULL OR p_installation_id IS NULL OR p_attempt_id IS NULL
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
  SELECT * INTO a FROM public.git_index_attempts x
   WHERE x.tenant_id = v_tenant AND x.id = p_attempt_id FOR UPDATE;
  IF a.id IS NULL THEN
    v_outcome := 'not_found';
  ELSIF a.installation_id <> v_inst THEN
    v_outcome := 'wrong_installation';
  ELSIF a.status IN ('completed','failed','expired','cancelled') THEN
    v_outcome := 'finished';
  ELSIF a.status <> 'leased' OR a.lease_id IS DISTINCT FROM p_lease_id
        OR a.lease_expires_at <= now() THEN
    v_outcome := 'lease_lost';
  ELSIF a.kind = 'inspect'
        AND (a.expires_at <= now() OR NOT public.git_index_attempt_current(v_tenant, a.id)) THEN
    -- An inspection answered after its grant changed is discarded. A mutation's answer is
    -- always recorded: it reports what already happened on the machine.
    UPDATE public.git_index_attempts x
       SET status = 'cancelled', outcome = 'revoked', lease_expires_at = NULL, finished_at = now(),
           reason = 'A grant, the folder or the installation changed before the answer arrived.'
     WHERE x.id = a.id;
    v_outcome := 'revoked';
  ELSIF p_action = 'renew' THEN
    UPDATE public.git_index_attempts x
       SET lease_expires_at = LEAST(now() + interval '60 seconds', x.expires_at)
     WHERE x.id = a.id RETURNING x.lease_expires_at INTO v_expires;
    v_outcome := 'accepted';
  ELSIF p_action = 'complete' AND a.kind = 'inspect' THEN
    IF p_result IS NULL OR jsonb_typeof(p_result) <> 'object'
       OR jsonb_typeof(p_result->'worktrees') <> 'array'
       OR octet_length(p_result::text) > 1048576 THEN
      v_outcome := 'invalid';
    ELSE
      UPDATE public.git_index_attempts x
         SET status = 'completed', outcome = 'inspected', result = p_result,
             lease_expires_at = NULL, finished_at = now()
       WHERE x.id = a.id;
      v_outcome := 'accepted';
    END IF;
  ELSIF p_action = 'complete' THEN
    IF p_result IS NULL OR jsonb_typeof(p_result->'receipts') <> 'array'
       -- Exactly one receipt per reviewed path, no other.
       OR (SELECT count(*) FROM jsonb_array_elements(p_result->'receipts'))
          <> jsonb_array_length(a.instruction->'paths')
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(a.instruction->'paths') p(v)
                   WHERE (SELECT count(*) FROM jsonb_array_elements(p_result->'receipts') r(v)
                           WHERE r.v->>'reference' = p.v->>'reference') <> 1) THEN
      v_outcome := 'invalid';
    ELSE
      INSERT INTO public.git_index_receipts (tenant_id, attempt_id, project_id, reference, path,
                                             outcome, status, observed, reason)
      SELECT a.tenant_id, a.id, a.project_id, r.v->>'reference', p.v->>'path', r.v->>'outcome',
             r.v->>'status', r.v->>'observed', r.v->>'reason'
        FROM jsonb_array_elements(p_result->'receipts') r(v)
        JOIN jsonb_array_elements(a.instruction->'paths') p(v)
          ON p.v->>'reference' = r.v->>'reference';
      SELECT CASE
               WHEN bool_or(r.v->>'outcome' = 'reconciliation') THEN 'reconciliation'
               WHEN bool_and(r.v->>'outcome' = 'confirmed') THEN 'applied'
               WHEN bool_and(r.v->>'outcome' = 'refused') THEN 'refused'
               ELSE 'partial' END
        INTO v_final FROM jsonb_array_elements(p_result->'receipts') r(v);
      UPDATE public.git_index_attempts x
         SET status = 'completed', outcome = v_final,
             result = jsonb_build_object('indexChecksum', p_result->'indexChecksum'),
             lease_expires_at = NULL, finished_at = now()
       WHERE x.id = a.id;
      v_outcome := 'accepted';
    END IF;
  ELSE
    IF p_reason IS NULL OR length(p_reason) NOT BETWEEN 1 AND 300 THEN
      v_outcome := 'invalid';
    ELSE
      -- A failed mutation may have changed part of the worktree before it stopped.
      UPDATE public.git_index_attempts x
         SET status = 'failed',
             outcome = CASE WHEN a.kind = 'mutate' THEN 'reconciliation' ELSE 'refused' END,
             reason = p_reason, lease_expires_at = NULL, finished_at = now()
       WHERE x.id = a.id;
      v_outcome := 'accepted';
    END IF;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_outcome, CASE WHEN v_outcome = 'accepted' THEN v_expires END;
END $$;

REVOKE ALL ON FUNCTION auth.git_index_lease(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.git_index_report(text, uuid, uuid, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.git_index_lease(text, uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.git_index_report(text, uuid, uuid, uuid, text, jsonb, text)
  TO app_runtime;
