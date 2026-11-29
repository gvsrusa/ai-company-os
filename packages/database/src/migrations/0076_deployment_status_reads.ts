import { sql, type Kysely } from 'kysely';

/**
 * GitHub deployments finished without a person, and staging invalidations a production check
 * answers (ADR-0089, amends ADR-0038 and ADR-0085).
 *
 * Deployment status reads:
 * - deployment_status_reads: one row per GitHub deployment the platform reads on its own — when
 *   a `deployment_status` delivery asked for a read (`prompted_at`, the delivery id), when the
 *   next read is due, the reconciler's lease, and the last read (when, why, result, a value-free
 *   detail, consecutive failures). Bookkeeping only: the deployment's outcome is still written by
 *   the one locked finish path, as GitHub reports it (ADR-0038).
 * - auth.flag_deployment_status: the webhook intake's only new write. For a signature-verified
 *   `deployment_status` delivery recorded for this connection, it marks the matching in-progress
 *   GitHub deployment (same connection, repository and external deployment id) as due now. It
 *   never creates or changes a deployment, and a delivery for anything else changes nothing.
 * - auth.claim_deployment_status_reads: the only cross-tenant read. It adds a row for every
 *   in-progress GitHub deployment started within the catch-up window (so a dropped delivery is
 *   recovered), then leases due rows with FOR UPDATE SKIP LOCKED and a claim token. Each read then
 *   runs as the tenant's service principal under RLS.
 * - Rows are written at runtime only by the service principal (role `service`); members read
 *   them for the deployment trace.
 *
 * Staging invalidation acknowledgements:
 * - deployment_verifications.addresses_staging_invalidation: a production post-release check may
 *   name the invalidation of its bound staging evidence it addresses
 *   (`<staging deployment id>:check|withdrawal|status:<ref>`). The API accepts only the current
 *   invalidation; the database refuses a key of another staging deployment. Existing rows: NULL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ deployment status reads
CREATE TABLE deployment_status_reads (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  deployment_id uuid NOT NULL,
  prompted_at timestamptz,
  prompt_delivery_id text CHECK (prompt_delivery_id IS NULL OR length(prompt_delivery_id) BETWEEN 1 AND 100),
  prompts integer NOT NULL DEFAULT 0 CHECK (prompts >= 0),
  next_read_at timestamptz NOT NULL DEFAULT now(),
  claim_token uuid,
  claimed_at timestamptz,
  claimed_until timestamptz,
  last_read_at timestamptz,
  last_trigger text CHECK (last_trigger IN ('webhook','catch_up')),
  last_result text CHECK (last_result IN ('in_progress','finished','already_finished','failed')),
  last_detail text CHECK (last_detail IS NULL OR length(last_detail) <= 1000),
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 100000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, deployment_id),
  FOREIGN KEY (tenant_id, company_id, deployment_id) REFERENCES deployments (tenant_id, company_id, id),
  CHECK ((claim_token IS NULL) = (claimed_until IS NULL) AND (claim_token IS NULL) = (claimed_at IS NULL)),
  CHECK ((last_read_at IS NULL) = (last_result IS NULL) AND (last_read_at IS NULL) = (last_trigger IS NULL)),
  CHECK ((prompted_at IS NULL) = (prompt_delivery_id IS NULL))
);
CREATE INDEX deployment_status_reads_due_idx ON deployment_status_reads (next_read_at);

ALTER TABLE deployment_status_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployment_status_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY deployment_status_reads_read ON deployment_status_reads FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Only the tenant's service principal records reads and releases its lease.
CREATE POLICY deployment_status_reads_update ON deployment_status_reads FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service');
REVOKE ALL ON deployment_status_reads FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON deployment_status_reads TO app_runtime;
GRANT UPDATE (prompted_at, prompt_delivery_id, next_read_at, claim_token, claimed_at, claimed_until,
  last_read_at, last_trigger, last_result, last_detail, failures) ON deployment_status_reads TO app_runtime;

-- Definer access, each narrowed to its own function's marker.
CREATE POLICY deployment_status_reads_definer_read ON deployment_status_reads FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('deployment-status-flag','deployment-status-claim'));
CREATE POLICY deployment_status_reads_definer_insert ON deployment_status_reads FOR INSERT TO aicos_owner
  WITH CHECK (current_setting('app.definer', true) IN ('deployment-status-flag','deployment-status-claim'));
CREATE POLICY deployment_status_reads_definer_update ON deployment_status_reads FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) IN ('deployment-status-flag','deployment-status-claim'))
  WITH CHECK (current_setting('app.definer', true) IN ('deployment-status-flag','deployment-status-claim'));
CREATE POLICY deployments_status_definer_read ON deployments FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('deployment-status-flag','deployment-status-claim'));
CREATE POLICY repositories_status_definer_read ON repositories FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'deployment-status-flag');
CREATE POLICY webhook_deliveries_status_definer_read ON webhook_deliveries FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'deployment-status-flag');

-- A recorded deployment_status delivery makes the matching in-progress deployment due now.
CREATE FUNCTION auth.flag_deployment_status(p_connection uuid, p_delivery text, p_repo_full_name text, p_external_id text)
  RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count integer := 0;
BEGIN
  IF p_connection IS NULL OR p_delivery IS NULL OR p_repo_full_name IS NULL
     OR p_external_id IS NULL OR p_external_id !~ '^[0-9]{1,20}$' THEN
    RETURN 0;
  END IF;
  PERFORM set_config('app.definer', 'deployment-status-flag', true);
  IF EXISTS (SELECT 1 FROM public.webhook_deliveries w
              WHERE w.connection_id = p_connection AND w.delivery_id = p_delivery
                AND w.event = 'deployment_status') THEN
    INSERT INTO public.deployment_status_reads AS s
      (tenant_id, company_id, deployment_id, prompted_at, prompt_delivery_id, prompts, next_read_at)
    SELECT d.tenant_id, d.company_id, d.id, now(), p_delivery, 1, now()
      FROM public.deployments d
      JOIN public.repositories r ON r.tenant_id = d.tenant_id AND r.id = d.repository_id
      JOIN public.webhook_deliveries w ON w.tenant_id = r.tenant_id AND w.connection_id = p_connection
                                      AND w.delivery_id = p_delivery
     WHERE r.connection_id = p_connection
       AND lower(r.owner_name || '/' || r.repo_name) = lower(p_repo_full_name)
       AND d.provider = 'github' AND d.external_id = p_external_id AND d.status = 'in_progress'
    ON CONFLICT (tenant_id, deployment_id) DO UPDATE
      SET prompted_at = now(), prompt_delivery_id = EXCLUDED.prompt_delivery_id,
          prompts = s.prompts + 1, next_read_at = LEAST(s.next_read_at, now());
    GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION auth.flag_deployment_status(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.flag_deployment_status(uuid, text, text, text) TO app_runtime;

-- Catch-up rows, then a lease of due reads across tenants.
CREATE FUNCTION auth.claim_deployment_status_reads(p_limit integer, p_lease_seconds integer, p_window_seconds integer)
  RETURNS TABLE (tenant_id uuid, company_id uuid, deployment_id uuid, claim_token uuid, prompted boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 30 AND 3600 OR p_window_seconds IS NULL
     OR p_window_seconds NOT BETWEEN 3600 AND 2592000 THEN
    RAISE EXCEPTION 'claim 1 to 50 reads for 30 to 3600 seconds within a 1 hour to 30 day window'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'deployment-status-claim', true);
  INSERT INTO public.deployment_status_reads (tenant_id, company_id, deployment_id, next_read_at)
  SELECT d.tenant_id, d.company_id, d.id, now()
    FROM public.deployments d
   WHERE d.provider = 'github' AND d.status = 'in_progress' AND d.external_id IS NOT NULL
     AND coalesce(d.started_at, d.created_at) > now() - make_interval(secs => p_window_seconds)
  ON CONFLICT DO NOTHING;
  RETURN QUERY
    WITH due AS (
      SELECT s.tenant_id AS t, s.deployment_id AS dep
        FROM public.deployment_status_reads s
        JOIN public.deployments d ON d.tenant_id = s.tenant_id AND d.id = s.deployment_id
       WHERE d.provider = 'github' AND d.status = 'in_progress' AND d.external_id IS NOT NULL
         AND s.next_read_at <= now()
         AND (s.claimed_until IS NULL OR s.claimed_until < now())
         AND (s.prompted_at IS NOT NULL
              OR coalesce(d.started_at, d.created_at) > now() - make_interval(secs => p_window_seconds))
       ORDER BY (s.prompted_at IS NULL), s.next_read_at
       LIMIT p_limit
       FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE public.deployment_status_reads s
       SET claim_token = v_token, claimed_at = now(),
           claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE s.tenant_id = due.t AND s.deployment_id = due.dep
    RETURNING s.tenant_id, s.company_id, s.deployment_id, v_token, s.prompted_at IS NOT NULL;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_deployment_status_reads(integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_deployment_status_reads(integer, integer, integer) TO app_runtime;

-- ------------------------------------------------------------------ staging invalidation acks
ALTER TABLE deployment_verifications ADD COLUMN addresses_staging_invalidation text
  CONSTRAINT deployment_verifications_staging_invalidation_key CHECK (
    addresses_staging_invalidation IS NULL
    OR addresses_staging_invalidation ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(check|withdrawal|status):[0-9a-z_-]{1,64}$');
CREATE INDEX deployment_verifications_staging_ack_idx
  ON deployment_verifications (tenant_id, deployment_id, addresses_staging_invalidation)
  WHERE addresses_staging_invalidation IS NOT NULL;

CREATE FUNCTION deployment_verification_staging_ack_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.addresses_staging_invalidation IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM deployments d
        WHERE d.tenant_id = NEW.tenant_id AND d.id = NEW.deployment_id
          AND d.environment = 'production' AND d.staging_deployment_id IS NOT NULL
          AND d.staging_deployment_id::text = split_part(NEW.addresses_staging_invalidation, ':', 1)) THEN
    RAISE EXCEPTION 'a check addresses only an invalidation of the staging evidence its production deployment is bound to'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deployment_verifications_staging_ack BEFORE INSERT ON deployment_verifications
  FOR EACH ROW EXECUTE FUNCTION deployment_verification_staging_ack_guard();
`.execute(db);
}
