/**
 * ADR-0195: each private worker installation has its own proof-of-possession identity and a
 * short-lived credential; leases, renewals, results, failures and stop reports are bound to the
 * installation that leased the job.
 *
 * - `worker_installations`: one row per enrolled installation of a pool. Enrollment presents the
 *   pool token once (bootstrap trust) and an Ed25519 public key the installation generated. A key
 *   is enrolled at most once, ever (`public_key` is unique across all pools and states), so a
 *   revoked installation's key never enrolls again. Revocation is terminal; `version` is the
 *   If-Match token of the owner's revocation.
 * - `worker_installation_challenges`: single-use server nonces (stored as their digest, 60 s).
 *   The installation signs one with its key to obtain a credential; the API verifies the
 *   signature and `auth.worker_installation_issue` consumes the nonce in the same statement that
 *   records the credential.
 * - `worker_installation_credentials`: bearer credentials (`aicos_inst_…`, stored as their
 *   SHA-256 digest) that expire after 15 minutes. Each installation rotates its own; several may
 *   overlap while a rotation is in flight. Revoking the installation or the pool ends them all.
 * - `worker_pools.shared_token_jobs`: while true (every existing pool) the shared pool token still
 *   heartbeats, leases and answers as before (migration path). The owner turns it off once every
 *   installation enrolled; the token then only enrolls. `enrollment_open` lets the owner stop new
 *   enrollments (so a revoked machine holding the old token cannot come back under a new key).
 *   `access_version` is the If-Match token of these two settings.
 * - `pool_jobs.installation_id`: the installation holding the current lease (null: leased with the
 *   shared token). `pool_job_attempts.installation_id` / `lease_principal` record, per lease, who
 *   held it: an installation, the shared token, or (null principal) unknown because the lease
 *   predates this migration. Historical leases are never assigned to an installation.
 * - `public.worker_pool_principal(digest)`: the single resolver every pool definer uses. A shared
 *   token resolves only while the pool is active and `shared_token_jobs`; an installation
 *   credential only while unexpired, the installation active and the pool active. It takes FOR
 *   SHARE on the installation row, so an owner's revocation (FOR UPDATE) waits for in-flight
 *   leases and sees every lease they granted.
 * - Members read installations and credential expiry (never the digest); owners and admins revoke.
 *
 * Composite FKs are declared against FORCE RLS tables; relaxed for the owner inside this
 * migration's transaction only (0105, 0145, 0177).
 */
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_jobs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_job_attempts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_job_stop_reports NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

ALTER TABLE worker_pools
  ADD COLUMN shared_token_jobs boolean NOT NULL DEFAULT true,
  ADD COLUMN enrollment_open boolean NOT NULL DEFAULT true,
  ADD COLUMN access_version integer NOT NULL DEFAULT 1 CHECK (access_version > 0);

CREATE TABLE worker_installations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  public_key bytea NOT NULL UNIQUE CHECK (octet_length(public_key) = 32),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  enrolled_version text NOT NULL CHECK (length(enrolled_version) BETWEEN 1 AND 100),
  last_version text CHECK (length(last_version) BETWEEN 1 AND 100),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
CREATE INDEX worker_installations_pool ON worker_installations (tenant_id, pool_id, created_at);

-- Identity never changes; revocation is terminal and bumps the version by one.
CREATE FUNCTION worker_installation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.public_key, NEW.enrolled_version,
      NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.public_key,
                       OLD.enrolled_version, OLD.created_at) THEN
    RAISE EXCEPTION 'a worker installation keeps its pool and key' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'revoked' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a revoked worker installation cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'a revocation is the next version of the installation'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.version <> OLD.version THEN
    RAISE EXCEPTION 'an installation version changes only with its status'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION worker_installation_guard() FROM PUBLIC;
CREATE TRIGGER worker_installations_guard BEFORE UPDATE ON worker_installations
  FOR EACH ROW EXECUTE FUNCTION worker_installation_guard();
CREATE TRIGGER worker_installations_no_delete BEFORE DELETE ON worker_installations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE worker_installation_challenges (
  tenant_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  nonce_sha256 text PRIMARY KEY CHECK (nonce_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  FOREIGN KEY (tenant_id, installation_id) REFERENCES worker_installations (tenant_id, id)
);
CREATE INDEX worker_installation_challenges_open
  ON worker_installation_challenges (tenant_id, installation_id, expires_at);

CREATE TABLE worker_installation_credentials (
  tenant_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  token_sha256 text PRIMARY KEY CHECK (token_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > issued_at),
  FOREIGN KEY (tenant_id, installation_id) REFERENCES worker_installations (tenant_id, id)
);
CREATE INDEX worker_installation_credentials_installation
  ON worker_installation_credentials (tenant_id, installation_id, expires_at DESC);

-- ------------------------------------------------------------------ lease binding
ALTER TABLE pool_jobs ADD COLUMN installation_id uuid,
  ADD CONSTRAINT pool_jobs_installation_fk FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id);
CREATE INDEX pool_jobs_installation_leased ON pool_jobs (tenant_id, installation_id)
  WHERE status = 'leased' AND installation_id IS NOT NULL;
GRANT SELECT (installation_id) ON pool_jobs TO app_runtime;

-- A lease keeps the installation it was granted to.
CREATE FUNCTION pool_job_installation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.installation_id IS DISTINCT FROM OLD.installation_id
     AND NEW.lease_id IS NOT DISTINCT FROM OLD.lease_id THEN
    RAISE EXCEPTION 'a pool job lease keeps its installation' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pool_job_installation_guard() FROM PUBLIC;
CREATE TRIGGER pool_jobs_installation_guard BEFORE UPDATE ON pool_jobs
  FOR EACH ROW EXECUTE FUNCTION pool_job_installation_guard();

ALTER TABLE pool_job_attempts
  ADD COLUMN installation_id uuid,
  ADD COLUMN lease_principal text CHECK (lease_principal IN ('installation','shared_token')),
  ADD CONSTRAINT pool_job_attempts_installation_fk FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id),
  ADD CONSTRAINT pool_job_attempts_principal
    CHECK ((installation_id IS NOT NULL) = (lease_principal IS NOT DISTINCT FROM 'installation'));

CREATE FUNCTION pool_job_attempt_principal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.installation_id, NEW.lease_principal)
     IS DISTINCT FROM (OLD.installation_id, OLD.lease_principal) THEN
    RAISE EXCEPTION 'a pool job attempt keeps its holder' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pool_job_attempt_principal_guard() FROM PUBLIC;
CREATE TRIGGER pool_job_attempts_principal_guard BEFORE UPDATE ON pool_job_attempts
  FOR EACH ROW EXECUTE FUNCTION pool_job_attempt_principal_guard();

ALTER TABLE pool_job_stop_reports ADD COLUMN installation_id uuid,
  ADD CONSTRAINT pool_job_stop_reports_installation_fk FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id);

ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_job_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_job_stop_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ privileges and RLS
GRANT SELECT (shared_token_jobs, enrollment_open, access_version) ON worker_pools TO app_runtime;
GRANT UPDATE (shared_token_jobs, enrollment_open, access_version) ON worker_pools TO app_runtime;

-- The access settings change together with their version, and never on a revoked pool (0016).
CREATE FUNCTION worker_pool_access_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.shared_token_jobs, NEW.enrollment_open) IS DISTINCT FROM
     (OLD.shared_token_jobs, OLD.enrollment_open) THEN
    IF NEW.access_version <> OLD.access_version + 1 THEN
      RAISE EXCEPTION 'a pool access change is the next access version'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.access_version <> OLD.access_version THEN
    RAISE EXCEPTION 'the pool access version changes only with its settings'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION worker_pool_access_guard() FROM PUBLIC;
CREATE TRIGGER worker_pools_access_guard BEFORE UPDATE ON worker_pools
  FOR EACH ROW EXECUTE FUNCTION worker_pool_access_guard();

ALTER TABLE worker_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE worker_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installation_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE worker_installation_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installation_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE worker_installation_credentials FORCE ROW LEVEL SECURITY;
REVOKE ALL ON worker_installations, worker_installation_challenges, worker_installation_credentials
  FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY worker_installations_read ON worker_installations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY worker_installations_revoke ON worker_installations FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND status = 'revoked' AND revoked_by = auth.current_user_id());
GRANT SELECT ON worker_installations TO app_runtime;
GRANT UPDATE (status, version, revoked_at, revoked_by) ON worker_installations TO app_runtime;

CREATE POLICY worker_installation_challenges_read ON worker_installation_challenges
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY worker_installation_credentials_read ON worker_installation_credentials
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Members see when an installation's credentials expire, never the digest.
GRANT SELECT (tenant_id, installation_id, issued_at, expires_at)
  ON worker_installation_credentials TO app_runtime;

-- Definer access (pool token or installation credential, no tenant context).
CREATE POLICY worker_installations_definer ON worker_installations FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('pool-principal','pool-installations'))
  WITH CHECK (current_setting('app.definer', true) IN ('pool-principal','pool-installations'));
CREATE POLICY worker_installation_challenges_definer ON worker_installation_challenges
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-installations')
  WITH CHECK (current_setting('app.definer', true) = 'pool-installations');
CREATE POLICY worker_installation_credentials_definer ON worker_installation_credentials
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('pool-principal','pool-installations'))
  WITH CHECK (current_setting('app.definer', true) = 'pool-installations');
CREATE POLICY worker_pools_principal_read ON worker_pools FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('pool-principal','pool-installations'));

-- ------------------------------------------------------------------ principal resolver
/*
 * The pool (and installation, null for the shared token) a bearer digest stands for, or no row.
 * Not callable by any login role; used by the pool definer functions only.
 */
CREATE FUNCTION public.worker_pool_principal(p_token_sha256 text)
  RETURNS TABLE (pool_id uuid, tenant_id uuid, company_id uuid, installation_id uuid)
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_prev text := current_setting('app.definer', true);
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-principal', true);
  SELECT p.id, p.tenant_id, p.company_id INTO v_pool, v_tenant, v_company
    FROM public.worker_pools p
   WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active' AND p.shared_token_jobs;
  IF v_pool IS NULL THEN
    SELECT p.id, p.tenant_id, p.company_id, i.id INTO v_pool, v_tenant, v_company, v_inst
      FROM public.worker_installation_credentials c
      JOIN public.worker_installations i ON i.tenant_id = c.tenant_id AND i.id = c.installation_id
      JOIN public.worker_pools p ON p.tenant_id = i.tenant_id AND p.id = i.pool_id
     WHERE c.token_sha256 = p_token_sha256 AND c.expires_at > now()
       AND i.status = 'active' AND p.status = 'active'
       FOR SHARE OF i;
  END IF;
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
  IF v_pool IS NOT NULL THEN
    RETURN QUERY SELECT v_pool, v_tenant, v_company, v_inst;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.worker_pool_principal(text) FROM PUBLIC;

-- Last seen and version of an installation, at most every 5 seconds; skipped under contention.
CREATE FUNCTION public.worker_installation_seen(p_tenant uuid, p_installation uuid, p_version text)
  RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := current_setting('app.definer', true);
BEGIN
  IF p_installation IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-installations', true);
  UPDATE public.worker_installations i SET last_seen_at = now(), last_version = p_version
   WHERE i.id = (SELECT k.id FROM public.worker_installations k
                  WHERE k.tenant_id = p_tenant AND k.id = p_installation AND k.status = 'active'
                    AND (k.last_seen_at IS NULL OR k.last_seen_at < now() - interval '5 seconds'
                         OR k.last_version IS DISTINCT FROM p_version)
                  FOR NO KEY UPDATE SKIP LOCKED);
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
END $$;
REVOKE ALL ON FUNCTION public.worker_installation_seen(uuid, uuid, text) FROM PUBLIC;

-- ------------------------------------------------------------------ attempts record the holder
CREATE OR REPLACE FUNCTION pool_job_attempt_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
BEGIN
  IF TG_OP = 'UPDATE'
     AND NOT (NEW.status IS DISTINCT FROM OLD.status OR NEW.lease_id IS DISTINCT FROM OLD.lease_id
              OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at) THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'pool-attempts', true);
  IF TG_OP = 'UPDATE' AND OLD.status = 'leased' AND OLD.lease_id IS NOT NULL
     AND (NEW.status <> 'leased' OR NEW.lease_id IS DISTINCT FROM OLD.lease_id) THEN
    UPDATE public.pool_job_attempts a
       SET ended_as = CASE NEW.status WHEN 'completed' THEN 'completed' WHEN 'failed' THEN 'failed'
                                      WHEN 'cancelled' THEN 'cancelled' ELSE 'lease_ran_out' END,
           ended_at = CASE WHEN NEW.status IN ('completed','failed','cancelled') THEN now()
                           ELSE LEAST(OLD.lease_expires_at, now()) END
     WHERE a.tenant_id = OLD.tenant_id AND a.job_id = OLD.id AND a.lease_id = OLD.lease_id
       AND a.ended_at IS NULL;
  END IF;
  IF NEW.status = 'leased' AND NEW.lease_id IS NOT NULL AND NEW.attempts BETWEEN 1 AND 3 THEN
    IF TG_OP = 'INSERT' OR OLD.status <> 'leased' OR NEW.lease_id IS DISTINCT FROM OLD.lease_id THEN
      INSERT INTO public.pool_job_attempts (tenant_id, company_id, pool_id, job_id, run_id, attempt,
                                            lease_id, leased_at, granted_until, installation_id,
                                            lease_principal)
      VALUES (NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.id, NEW.run_id, NEW.attempts,
              NEW.lease_id, coalesce(NEW.leased_at, now()), NEW.lease_expires_at,
              NEW.installation_id,
              CASE WHEN NEW.installation_id IS NULL THEN 'shared_token' ELSE 'installation' END)
      ON CONFLICT DO NOTHING;
    ELSIF NEW.lease_expires_at > OLD.lease_expires_at THEN
      UPDATE public.pool_job_attempts a
         SET granted_until = NEW.lease_expires_at, renewals = a.renewals + 1, last_renewed_at = now()
       WHERE a.tenant_id = NEW.tenant_id AND a.job_id = NEW.id AND a.lease_id = NEW.lease_id
         AND a.ended_at IS NULL AND a.granted_until < NEW.lease_expires_at;
    END IF;
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;

-- ------------------------------------------------------------------ pool definers via principal
CREATE OR REPLACE FUNCTION auth.worker_pool_heartbeat(p_token_sha256 text, p_version text)
  RETURNS TABLE (pool_id uuid, tenant_id uuid, company_id uuid, task_queue text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; v_queue text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$'
     OR p_version IS NULL OR length(p_version) NOT BETWEEN 1 AND 100 THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-heartbeat', true);
  UPDATE public.worker_pools p SET last_seen_at = now(), last_version = p_version
   WHERE p.id = v_pool AND p.status = 'active'
   RETURNING p.task_queue INTO v_queue;
  IF v_queue IS NOT NULL THEN
    PERFORM public.worker_installation_seen(v_tenant, v_inst, p_version);
    PERFORM public.worker_pool_version_seen(v_tenant, v_company, v_pool, p_version);
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT v_pool, v_tenant, v_company, v_queue;
  END IF;
  PERFORM set_config('app.definer', '', true);
END $$;

/*
 * As 0162, for the principal the bearer digest resolves to; the lease records the installation
 * (null for the shared token).
 */
CREATE OR REPLACE FUNCTION auth.worker_pool_lease(p_token_sha256 text, p_version text, p_version_status text,
                                       p_lacks text[] DEFAULT NULL)
  RETURNS TABLE (pool_id uuid, job_id uuid, lease_id uuid, kind text, input jsonb, attempt integer,
                 lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
  v_company uuid;
  v_inst uuid;
  v_all text[] := ARRAY['output_allowance','workspace_state','publish_files','workspace_recovery',
                         'read_window','plan_call','workspace_edit','read_revision',
                         'workspace_search','workspace_children','write_precondition',
                         'compact_recovery','workspace_delete','publish_only_if_green',
                         'require_change'];
  v_lacks text[];
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$'
     OR p_version IS NULL OR length(p_version) NOT BETWEEN 1 AND 100
     OR p_version_status IS NULL OR p_version_status NOT IN ('compatible','outdated','unknown')
     OR (p_lacks IS NOT NULL AND (array_position(p_lacks, NULL) IS NOT NULL
                                  OR NOT p_lacks <@ v_all)) THEN
    RETURN;
  END IF;
  v_lacks := coalesce(p_lacks,
                      CASE WHEN p_version_status = 'outdated' THEN v_all
                           WHEN p_version_status = 'unknown'
                             THEN ARRAY['plan_call','publish_only_if_green','require_change']
                           ELSE ARRAY[]::text[] END);
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-heartbeat', true);
  UPDATE public.worker_pools p SET last_seen_at = now(), last_version = p_version
   WHERE p.id = v_pool AND p.status = 'active'
     AND (p.last_seen_at IS NULL OR p.last_seen_at < now() - interval '5 seconds'
          OR p.last_version IS DISTINCT FROM p_version);
  PERFORM public.worker_installation_seen(v_tenant, v_inst, p_version);
  PERFORM public.worker_pool_version_seen(v_tenant, v_company, v_pool, p_version);
  PERFORM set_config('app.definer', 'pool-jobs', true);
  UPDATE public.pool_jobs j
     SET status = 'expired', lease_expires_at = NULL, finished_at = now(),
         error_type = 'PoolJobExpired',
         error_message = 'the private worker pool leased the job 3 times without returning a result'
   WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool AND j.status = 'leased'
     AND j.lease_expires_at <= now() AND j.attempts >= 3;
  UPDATE public.pool_jobs j
     SET status = 'expired', lease_expires_at = NULL, finished_at = now(),
         error_type = 'PoolJobLeaseLost',
         error_message = 'the private worker that took the planning call stopped renewing its lease; the call may have been made'
   WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool AND j.kind = 'plan_step'
     AND j.status = 'leased' AND j.lease_expires_at <= now();
  IF cardinality(v_lacks) > 0 THEN
    UPDATE public.pool_jobs j
       SET passed_over_at = now(), passed_over_version = p_version
     WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool
       AND j.needs && v_lacks
       AND (j.status = 'queued'
            OR (j.status = 'leased' AND j.lease_expires_at <= now() AND j.attempts < 3))
       AND (j.deadline_at IS NULL OR j.deadline_at > clock_timestamp())
       AND (j.passed_over_at IS NULL OR j.passed_over_at < now() - interval '5 seconds'
            OR j.passed_over_version IS DISTINCT FROM p_version);
  END IF;
  RETURN QUERY
    UPDATE public.pool_jobs j
       SET status = 'leased', attempts = j.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = now() + interval '60 seconds', leased_at = now(),
           installation_id = v_inst
     WHERE j.id = (SELECT c.id FROM public.pool_jobs c
                    WHERE c.tenant_id = v_tenant AND c.pool_id = v_pool
                      AND (c.status = 'queued'
                           OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3
                               AND c.kind <> 'plan_step'))
                      AND NOT (c.needs && v_lacks)
                    ORDER BY c.created_at, c.id
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED)
    RETURNING v_pool, j.id, j.lease_id, j.kind, j.input, j.attempts, j.lease_expires_at;
  IF NOT FOUND THEN
    RETURN QUERY SELECT v_pool, NULL::uuid, NULL::uuid, NULL::text, NULL::jsonb, NULL::integer,
                        NULL::timestamptz;
  END IF;
  PERFORM set_config('app.definer', '', true);
END $$;

/*
 * As 0030, for the principal the bearer digest resolves to. A lease presented by anyone other
 * than its holder (another installation, or the shared token for an installation's lease and
 * the reverse) is `wrong_installation` and changes nothing.
 */
CREATE OR REPLACE FUNCTION auth.worker_pool_job_report(p_token_sha256 text, p_job_id uuid, p_lease_id uuid,
    p_action text, p_result jsonb, p_error_type text, p_error_message text, p_retryable boolean)
  RETURNS TABLE (pool_id uuid, outcome text, lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
  v_inst uuid;
  v_status text;
  v_lease uuid;
  v_holder uuid;
  v_expires timestamptz;
  v_outcome text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$'
     OR p_action IS NULL OR p_action NOT IN ('renew','complete','fail') THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.installation_id INTO v_pool, v_tenant, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-jobs', true);
  SELECT j.status, j.lease_id, j.lease_expires_at, j.installation_id
    INTO v_status, v_lease, v_expires, v_holder
    FROM public.pool_jobs j
   WHERE j.id = p_job_id AND j.tenant_id = v_tenant AND j.pool_id = v_pool
   FOR UPDATE;
  IF v_status IS NULL THEN
    v_outcome := 'not_found';
  ELSIF v_status = 'cancelled' THEN
    v_outcome := 'cancelled';
  ELSIF v_status IN ('completed','failed','expired') THEN
    v_outcome := 'finished';
  ELSIF v_status <> 'leased' OR v_lease IS DISTINCT FROM p_lease_id OR v_expires <= now() THEN
    v_outcome := 'lease_lost';
  ELSIF v_holder IS DISTINCT FROM v_inst THEN
    v_outcome := 'wrong_installation';
  ELSIF p_action = 'renew' THEN
    UPDATE public.pool_jobs j SET lease_expires_at = now() + interval '60 seconds'
     WHERE j.id = p_job_id RETURNING j.lease_expires_at INTO v_expires;
    v_outcome := 'accepted';
  ELSIF p_action = 'complete' THEN
    UPDATE public.pool_jobs j
       SET status = 'completed', result = p_result, lease_expires_at = NULL, finished_at = now()
     WHERE j.id = p_job_id;
    v_outcome := 'accepted';
    v_expires := NULL;
  ELSE
    UPDATE public.pool_jobs j
       SET status = 'failed', error_type = p_error_type, error_message = p_error_message,
           retryable = p_retryable, lease_expires_at = NULL, finished_at = now()
     WHERE j.id = p_job_id;
    v_outcome := 'accepted';
    v_expires := NULL;
  END IF;
  IF v_outcome <> 'accepted' THEN
    v_expires := NULL;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_pool, v_outcome, v_expires;
END $$;

/*
 * As 0145, for the principal the bearer digest resolves to: only the holder of the attempt
 * (its installation, or the shared token for a shared-token or historical attempt) reports it.
 */
CREATE OR REPLACE FUNCTION auth.worker_pool_job_stopped(p_token_sha256 text, p_job_id uuid, p_lease_id uuid,
    p_reason text, p_confirmed_until timestamptz, p_mutations jsonb, p_version text)
  RETURNS TABLE (pool_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
  v_inst uuid;
  v_company uuid;
  v_attempt integer;
  v_holder uuid;
  v_held boolean;
  v_n integer;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.installation_id INTO v_pool, v_tenant, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('lease_expired','renewal_refused')
     OR p_mutations IS NULL OR jsonb_typeof(p_mutations) <> 'array'
     OR jsonb_array_length(p_mutations) > 20
     OR (p_version IS NOT NULL AND length(p_version) NOT BETWEEN 1 AND 100)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_mutations) m(v)
                 WHERE jsonb_typeof(m.v) <> 'object'
                    OR (SELECT count(*) FROM jsonb_object_keys(m.v)) <> 2
                    OR m.v->>'method' IS NULL
                    OR m.v->>'method' NOT IN ('treeWithChanges','commitToNewBranch',
                                              'openPullRequest','mergePullRequest')
                    OR jsonb_typeof(m.v->'acknowledged') IS DISTINCT FROM 'boolean') THEN
    RETURN QUERY SELECT v_pool, 'invalid'::text;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-jobs', true);
  SELECT (j.status = 'leased' AND j.lease_id = p_lease_id AND j.lease_expires_at > now())
    INTO v_held
    FROM public.pool_jobs j
   WHERE j.id = p_job_id AND j.tenant_id = v_tenant AND j.pool_id = v_pool;
  PERFORM set_config('app.definer', 'pool-attempts', true);
  SELECT a.attempt, a.company_id, a.installation_id INTO v_attempt, v_company, v_holder
    FROM public.pool_job_attempts a
   WHERE a.tenant_id = v_tenant AND a.pool_id = v_pool AND a.job_id = p_job_id
     AND a.lease_id = p_lease_id;
  IF v_attempt IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT v_pool, 'not_found'::text;
    RETURN;
  END IF;
  IF v_holder IS DISTINCT FROM v_inst THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT v_pool, 'wrong_installation'::text;
    RETURN;
  END IF;
  INSERT INTO public.pool_job_stop_reports (tenant_id, company_id, pool_id, job_id, attempt,
      lease_id, reason, confirmed_until, mutations, worker_version, lease_held_at_receipt,
      installation_id)
  VALUES (v_tenant, v_company, v_pool, p_job_id, v_attempt, p_lease_id, p_reason,
          p_confirmed_until, p_mutations, p_version, coalesce(v_held, false), v_inst)
  ON CONFLICT (tenant_id, job_id, attempt) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_pool, CASE WHEN v_n = 1 THEN 'recorded' ELSE 'duplicate' END;
END $$;

-- ------------------------------------------------------------------ enrollment and credentials
/*
 * Enrolls an installation with the pool token (bootstrap) and the installation's Ed25519 public
 * key. Outcomes: enrolled (also when this very key is already active in this pool: a restart
 * before the worker saved its installation id), enrollment_closed, key_retired (the key belongs
 * to a revoked installation or another pool). No row: unknown, malformed or revoked pool token.
 * Enrollment works whether or not the pool still accepts its shared token for jobs.
 */
CREATE FUNCTION auth.worker_installation_enroll(p_token_sha256 text, p_public_key bytea,
                                                p_version text)
  RETURNS TABLE (outcome text, installation_id uuid, pool_id uuid, tenant_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_open boolean;
  v_id uuid; v_id_pool uuid; v_status text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$'
     OR p_public_key IS NULL OR octet_length(p_public_key) <> 32
     OR p_version IS NULL OR length(p_version) NOT BETWEEN 1 AND 100 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-installations', true);
  SELECT p.id, p.tenant_id, p.company_id, p.enrollment_open
    INTO v_pool, v_tenant, v_company, v_open
    FROM public.worker_pools p
   WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active';
  IF v_pool IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN;
  END IF;
  FOR i IN 1..2 LOOP
    SELECT w.id, w.pool_id, w.status INTO v_id, v_id_pool, v_status
      FROM public.worker_installations w WHERE w.public_key = p_public_key;
    IF v_id IS NOT NULL THEN
      PERFORM set_config('app.definer', '', true);
      IF v_status = 'active' AND v_id_pool = v_pool THEN
        RETURN QUERY SELECT 'enrolled'::text, v_id, v_pool, v_tenant;
      ELSE
        RETURN QUERY SELECT 'key_retired'::text, NULL::uuid, v_pool, v_tenant;
      END IF;
      RETURN;
    END IF;
    IF NOT v_open THEN
      PERFORM set_config('app.definer', '', true);
      RETURN QUERY SELECT 'enrollment_closed'::text, NULL::uuid, v_pool, v_tenant;
      RETURN;
    END IF;
    INSERT INTO public.worker_installations (tenant_id, company_id, pool_id, public_key,
                                             enrolled_version, last_version, last_seen_at)
    VALUES (v_tenant, v_company, v_pool, p_public_key, p_version, p_version, now())
    ON CONFLICT (public_key) DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NOT NULL THEN
      PERFORM set_config('app.definer', '', true);
      RETURN QUERY SELECT 'enrolled'::text, v_id, v_pool, v_tenant;
      RETURN;
    END IF;
  END LOOP;
  PERFORM set_config('app.definer', '', true);
END $$;

/*
 * Records a single-use challenge (its digest) for an active installation of an active pool.
 * Outcomes: issued, busy (10 unexpired challenges already open). No row: unknown or revoked.
 */
CREATE FUNCTION auth.worker_installation_challenge(p_installation_id uuid, p_nonce_sha256 text,
                                                   p_seconds integer)
  RETURNS TABLE (outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_tenant uuid; v_open integer;
BEGIN
  IF p_installation_id IS NULL OR p_nonce_sha256 IS NULL
     OR p_nonce_sha256 !~ '^sha256:[0-9a-f]{64}$' OR p_seconds IS NULL
     OR p_seconds NOT BETWEEN 10 AND 300 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-installations', true);
  SELECT i.tenant_id INTO v_tenant
    FROM public.worker_installations i
    JOIN public.worker_pools p ON p.tenant_id = i.tenant_id AND p.id = i.pool_id
   WHERE i.id = p_installation_id AND i.status = 'active' AND p.status = 'active';
  IF v_tenant IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN;
  END IF;
  DELETE FROM public.worker_installation_challenges c
   WHERE c.tenant_id = v_tenant AND c.installation_id = p_installation_id
     AND c.expires_at < now() - interval '1 hour';
  SELECT count(*) INTO v_open FROM public.worker_installation_challenges c
   WHERE c.tenant_id = v_tenant AND c.installation_id = p_installation_id
     AND c.used_at IS NULL AND c.expires_at > now();
  IF v_open >= 10 THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'busy'::text;
    RETURN;
  END IF;
  INSERT INTO public.worker_installation_challenges (tenant_id, installation_id, nonce_sha256,
                                                     expires_at)
  VALUES (v_tenant, p_installation_id, p_nonce_sha256, now() + make_interval(secs => p_seconds));
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'issued'::text;
END $$;

/*
 * The public key to verify a signature over an open challenge of an active installation (of an
 * active pool) with. Null: no such open challenge. Consumes nothing.
 */
CREATE FUNCTION auth.worker_installation_key(p_installation_id uuid, p_nonce_sha256 text)
  RETURNS bytea
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_key bytea;
BEGIN
  IF p_installation_id IS NULL OR p_nonce_sha256 IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'pool-installations', true);
  SELECT i.public_key INTO v_key
    FROM public.worker_installation_challenges c
    JOIN public.worker_installations i ON i.tenant_id = c.tenant_id AND i.id = c.installation_id
    JOIN public.worker_pools p ON p.tenant_id = i.tenant_id AND p.id = i.pool_id
   WHERE c.nonce_sha256 = p_nonce_sha256 AND c.installation_id = p_installation_id
     AND c.used_at IS NULL AND c.expires_at > now()
     AND i.status = 'active' AND p.status = 'active';
  PERFORM set_config('app.definer', '', true);
  RETURN v_key;
END $$;

/*
 * Consumes the challenge whose signature the API verified and records a credential (its digest)
 * expiring after p_seconds. No row: the challenge was used, expired or unknown, or the
 * installation or its pool is no longer active.
 */
CREATE FUNCTION auth.worker_installation_issue(p_installation_id uuid, p_nonce_sha256 text,
                                               p_token_sha256 text, p_seconds integer)
  RETURNS TABLE (expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_tenant uuid; v_expires timestamptz;
BEGIN
  IF p_installation_id IS NULL OR p_nonce_sha256 IS NULL OR p_token_sha256 IS NULL
     OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR p_seconds IS NULL
     OR p_seconds NOT BETWEEN 60 AND 3600 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-installations', true);
  UPDATE public.worker_installation_challenges c SET used_at = now()
   WHERE c.nonce_sha256 = p_nonce_sha256 AND c.installation_id = p_installation_id
     AND c.used_at IS NULL AND c.expires_at > now()
     AND EXISTS (SELECT 1 FROM public.worker_installations i
                   JOIN public.worker_pools p ON p.tenant_id = i.tenant_id AND p.id = i.pool_id
                  WHERE i.tenant_id = c.tenant_id AND i.id = c.installation_id
                    AND i.status = 'active' AND p.status = 'active')
  RETURNING c.tenant_id INTO v_tenant;
  IF v_tenant IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN;
  END IF;
  DELETE FROM public.worker_installation_credentials k
   WHERE k.tenant_id = v_tenant AND k.installation_id = p_installation_id
     AND k.expires_at < now() - interval '1 day';
  INSERT INTO public.worker_installation_credentials (tenant_id, installation_id, token_sha256,
                                                      expires_at)
  VALUES (v_tenant, p_installation_id, p_token_sha256, now() + make_interval(secs => p_seconds))
  RETURNING worker_installation_credentials.expires_at INTO v_expires;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_expires;
END $$;

REVOKE ALL ON FUNCTION auth.worker_installation_enroll(text, bytea, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.worker_installation_challenge(uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.worker_installation_key(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.worker_installation_issue(uuid, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_installation_enroll(text, bytea, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.worker_installation_challenge(uuid, text, integer) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.worker_installation_key(uuid, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.worker_installation_issue(uuid, text, text, integer) TO app_runtime;
