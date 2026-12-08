/**
 * ADR-0220: the CLI agents a private worker installation detected on its host (Cowork slice 11).
 *
 * - `installation_cli_reports`: one row per inventory report an enrolled installation sent. The
 *   installation runs a fixed catalog of metadata-only probes (`--version`) and reports, per
 *   probe, a bounded status, the parsed version and the executable's SHA-256; never its path,
 *   output, environment or credentials. The server stamps `received_at` and bounds `expires_at`;
 *   the worker's own `observed_at` is informational and refused when in the future. A report
 *   never asserts certification or eligibility: readers derive freshness, last seen and current
 *   eligibility from the pool and installation state on every read.
 * - Reports are written only by `auth.worker_installation_cli_report`, for the installation its
 *   live credential resolves to (never the shared pool token). Report IDs and sequences are
 *   unique per installation; a replay of the same report is a no-op, a different report under a
 *   used ID is a conflict, and a sequence at or below the latest is refused as out of order.
 *   The last 20 reports are kept, plus each probe's two latest successful (`detected`)
 *   observations, so a failed refresh never erases the last successful one.
 * - Owners and admins read them (`app_runtime`, tenant + active membership + role). Nobody updates
 *   a report; no login role inserts or deletes one directly.
 *
 * Composite FKs are declared against FORCE RLS tables; relaxed for the owner inside this
 * migration's transaction only (0178, 0187).
 */
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations NO FORCE ROW LEVEL SECURITY;

CREATE FUNCTION public.cli_inventory_observations_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array'
     AND jsonb_array_length(p) BETWEEN 1 AND 5
     AND octet_length(p::text) <= 4096
     AND (SELECT count(DISTINCT o ->> 'probe') FROM jsonb_array_elements(p) o) = jsonb_array_length(p)
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) o
        WHERE jsonb_typeof(o) <> 'object'
           OR (SELECT count(*) FROM jsonb_object_keys(o)) <> 5
           OR NOT (o ?& ARRAY['probe','status','version','executableSha256','failure'])
           OR (o ->> 'probe') IS NULL
           OR (o ->> 'probe') NOT IN ('claude_code','codex','gemini_cli','hermes','openclaw')
           OR (o ->> 'status') IS NULL
           OR (o ->> 'status') NOT IN ('detected','missing','timedOut','unsupportedProbe','failed')
           OR jsonb_typeof(o -> 'version') NOT IN ('string','null')
           OR jsonb_typeof(o -> 'executableSha256') NOT IN ('string','null')
           OR jsonb_typeof(o -> 'failure') NOT IN ('string','null')
           OR ((o ->> 'version') IS NOT NULL
               AND (o ->> 'version') !~ '^[0-9][0-9A-Za-z.+_-]{0,63}$')
           OR ((o ->> 'executableSha256') IS NOT NULL
               AND (o ->> 'executableSha256') !~ '^sha256:[0-9a-f]{64}$')
           OR ((o ->> 'failure') IS NOT NULL
               AND (o ->> 'failure') NOT IN ('nonZeroExit','unrecognizedOutput','outputTooLarge',
                                              'notExecutable','spawnFailed'))
           -- Only a detection carries a version, and it always carries the executable digest.
           OR ((o ->> 'status') = 'detected'
               AND ((o ->> 'version') IS NULL OR (o ->> 'executableSha256') IS NULL
                    OR (o ->> 'failure') IS NOT NULL))
           OR ((o ->> 'status') <> 'detected' AND (o ->> 'version') IS NOT NULL)
           OR ((o ->> 'status') = 'failed' AND (o ->> 'failure') IS NULL)
           OR ((o ->> 'status') NOT IN ('detected','failed') AND (o ->> 'failure') IS NOT NULL)
           OR ((o ->> 'status') IN ('missing','unsupportedProbe')
               AND (o ->> 'executableSha256') IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION public.cli_inventory_observations_valid(jsonb) FROM PUBLIC;

CREATE TABLE installation_cli_reports (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  report_id uuid NOT NULL,
  sequence bigint NOT NULL CHECK (sequence > 0),
  observed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  observations jsonb NOT NULL CHECK (public.cli_inventory_observations_valid(observations)),
  PRIMARY KEY (tenant_id, installation_id, report_id),
  UNIQUE (tenant_id, installation_id, sequence),
  CHECK (expires_at > received_at AND expires_at <= received_at + interval '1 hour'),
  CHECK (observed_at <= received_at + interval '1 minute'),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id)
    REFERENCES worker_installations (tenant_id, pool_id, id)
);
CREATE INDEX installation_cli_reports_latest
  ON installation_cli_reports (tenant_id, pool_id, installation_id, sequence DESC);
CREATE TRIGGER installation_cli_reports_immutable BEFORE UPDATE ON installation_cli_reports
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations FORCE ROW LEVEL SECURITY;

ALTER TABLE installation_cli_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE installation_cli_reports FORCE ROW LEVEL SECURITY;
REVOKE ALL ON installation_cli_reports FROM PUBLIC, app_runtime, aicos_worker;
-- Inventory is an operator view: owners and admins of the tenant, never members or auditors.
CREATE POLICY installation_cli_reports_operator ON installation_cli_reports FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
GRANT SELECT ON installation_cli_reports TO app_runtime;
-- Definer access (installation credential, no tenant context).
CREATE POLICY installation_cli_reports_definer ON installation_cli_reports FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cli-inventory')
  WITH CHECK (current_setting('app.definer', true) = 'cli-inventory');

/*
 * One inventory report of the installation the bearer digest resolves to. No row: the credential
 * is unknown, expired, or its installation or pool is revoked (401). Otherwise `outcome`:
 * `recorded`, `duplicate` (the same report again; nothing changed), `conflict` (the report ID was
 * used for different content), `out_of_order` (a report with this or a later sequence exists),
 * `mismatch` (the shared pool token, or another installation's credential), `invalid_time` (the
 * observation time is in the future or older than 10 minutes) or `invalid`.
 */
CREATE FUNCTION auth.worker_installation_cli_report(
  p_token_sha256 text, p_installation uuid, p_report uuid, p_sequence bigint,
  p_observed_at timestamptz, p_expires_in integer, p_observations jsonb)
  RETURNS TABLE (outcome text, received_at timestamptz, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  v_old public.installation_cli_reports;
  v_received timestamptz; v_expires timestamptz;
BEGIN
  IF p_installation IS NULL OR p_report IS NULL OR p_sequence IS NULL OR p_sequence <= 0
     OR p_observed_at IS NULL OR p_expires_in IS NULL OR p_expires_in NOT BETWEEN 60 AND 3600
     OR NOT public.cli_inventory_observations_valid(p_observations) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL OR v_inst <> p_installation THEN
    RETURN QUERY SELECT 'mismatch'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  IF p_observed_at > now() + interval '1 minute' OR p_observed_at < now() - interval '10 minutes' THEN
    RETURN QUERY SELECT 'invalid_time'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  -- One report of an installation at a time (the principal holds FOR SHARE on the installation,
  -- so a revocation waits for this report and every later one is refused).
  PERFORM pg_advisory_xact_lock(hashtextextended('cli-inventory:' || v_inst::text, 0));
  PERFORM set_config('app.definer', 'cli-inventory', true);
  SELECT * INTO v_old FROM public.installation_cli_reports r
   WHERE r.tenant_id = v_tenant AND r.installation_id = v_inst AND r.report_id = p_report;
  IF FOUND THEN
    PERFORM set_config('app.definer', '', true);
    IF v_old.sequence = p_sequence AND v_old.observed_at = p_observed_at
       AND v_old.observations = p_observations
       AND v_old.expires_at = v_old.received_at + make_interval(secs => p_expires_in) THEN
      RETURN QUERY SELECT 'duplicate'::text, v_old.received_at, v_old.expires_at;
    ELSE
      RETURN QUERY SELECT 'conflict'::text, NULL::timestamptz, NULL::timestamptz;
    END IF;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.installation_cli_reports r
              WHERE r.tenant_id = v_tenant AND r.installation_id = v_inst
                AND r.sequence >= p_sequence) THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'out_of_order'::text, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;
  INSERT INTO public.installation_cli_reports AS r
    (tenant_id, company_id, pool_id, installation_id, report_id, sequence, observed_at,
     received_at, expires_at, observations)
  VALUES (v_tenant, v_company, v_pool, v_inst, p_report, p_sequence, p_observed_at,
          now(), now() + make_interval(secs => p_expires_in), p_observations)
  RETURNING r.received_at, r.expires_at INTO v_received, v_expires;
  -- Keep the 20 latest reports and each probe's two latest detections (the latest, and the one
  -- before it to tell whether the executable was replaced).
  DELETE FROM public.installation_cli_reports d
   WHERE d.tenant_id = v_tenant AND d.installation_id = v_inst
     AND d.sequence < (SELECT min(k.sequence) FROM (
           SELECT r.sequence FROM public.installation_cli_reports r
            WHERE r.tenant_id = v_tenant AND r.installation_id = v_inst
            ORDER BY r.sequence DESC LIMIT 20) k)
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(d.observations) o
        WHERE o ->> 'status' = 'detected'
          AND (SELECT count(*) FROM public.installation_cli_reports n
                WHERE n.tenant_id = d.tenant_id AND n.installation_id = d.installation_id
                  AND n.sequence > d.sequence
                  AND n.observations @> jsonb_build_array(
                        jsonb_build_object('probe', o ->> 'probe', 'status', 'detected'))) < 2);
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'recorded'::text, v_received, v_expires;
END $$;
REVOKE ALL ON FUNCTION auth.worker_installation_cli_report(text, uuid, uuid, bigint, timestamptz,
  integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_installation_cli_report(text, uuid, uuid, bigint, timestamptz,
  integer, jsonb) TO app_runtime;
