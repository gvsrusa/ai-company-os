import { sql, type Kysely } from 'kysely';

/**
 * Tenant secret store (PRD INT-001, ADR-0047).
 *
 * - tenant_secrets: one write-only secret per (company, name), referenced by records as
 *   `vault:<NAME>`. Only ciphertext is stored: the value encrypted with a per-secret data key
 *   (AES-256-GCM) and the data key wrapped with a platform master key of version key_version.
 *   Both are bound to (tenant, company, name, version) by the application's AAD.
 * - The version advances by exactly one with every new value and with revocation (the
 *   application binds the new version into the ciphertext); recording a use or re-wrapping the
 *   data key to a newer master key never changes it. Revocation destroys the ciphertext and keeps
 *   the row as a tombstone; rows are never deleted.
 * - Members (app_runtime) manage and read their tenant's secrets under RLS; the run-bound worker
 *   reads only secrets of its run's company and may only record their use.
 * - auth.secret_store_rewrap_batch / auth.secret_store_rewrap: flag-gated definer functions
 *   (ADR-0025, flag `secret-store-rotate`) for master-key rotation from the management port.
 *   They expose and change only wrapped data keys, never value ciphertext, and only move a
 *   secret to a newer master key.
 * - Secret reference columns (connections, model endpoints, event subscriptions, signal sources)
 *   accept `vault:` as well as `env:` references.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE tenant_secrets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  -- iv (12) || tag (16) || ciphertext: values are 1..16384 bytes, data keys 32 bytes.
  value_ct bytea CHECK (octet_length(value_ct) BETWEEN 29 AND 16412),
  data_key_ct bytea CHECK (octet_length(data_key_ct) = 60),
  key_version integer CHECK (key_version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  last_used_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, name),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CHECK ((status = 'active') = (value_ct IS NOT NULL AND data_key_ct IS NOT NULL AND key_version IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
CREATE INDEX tenant_secrets_rotation ON tenant_secrets (key_version) WHERE status = 'active';

CREATE FUNCTION tenant_secret_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.name, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.name, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a secret keeps its company and name' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.value_ct IS DISTINCT FROM OLD.value_ct OR NEW.status IS DISTINCT FROM OLD.status THEN
    -- A new value or a revocation: exactly the next version (bound into the ciphertext).
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'a new secret value or revocation advances the version by one'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'active' AND NEW.data_key_ct IS NOT DISTINCT FROM OLD.data_key_ct THEN
      RAISE EXCEPTION 'a new secret value needs a new data key' USING ERRCODE = 'check_violation';
    END IF;
    NEW.updated_at := now();
  ELSE
    IF NEW.version <> OLD.version THEN
      RAISE EXCEPTION 'the secret version changes only with a new value' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.data_key_ct IS DISTINCT FROM OLD.data_key_ct AND NOT (NEW.key_version > OLD.key_version) THEN
      RAISE EXCEPTION 'a data key is only re-wrapped with a newer master key' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.key_version IS DISTINCT FROM OLD.key_version AND NEW.data_key_ct IS NOT DISTINCT FROM OLD.data_key_ct THEN
      RAISE EXCEPTION 'a new master key version needs a re-wrapped data key' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.updated_by, NEW.updated_at, NEW.revoked_at, NEW.revoked_by)
       IS DISTINCT FROM (OLD.updated_by, OLD.updated_at, OLD.revoked_at, OLD.revoked_by) THEN
      RAISE EXCEPTION 'only a new value or a revocation updates a secret' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION tenant_secret_guard() FROM PUBLIC;
CREATE TRIGGER tenant_secrets_guard BEFORE UPDATE ON tenant_secrets FOR EACH ROW EXECUTE FUNCTION tenant_secret_guard();
CREATE TRIGGER tenant_secrets_no_delete BEFORE DELETE ON tenant_secrets FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE tenant_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_secrets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON tenant_secrets FROM PUBLIC, app_runtime, aicos_worker;

-- ------------------------------------------------------------------ RLS: members
CREATE POLICY tenant_secrets_runtime ON tenant_secrets FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON tenant_secrets TO app_runtime;
GRANT INSERT (tenant_id, company_id, name, value_ct, data_key_ct, key_version, created_by, updated_by)
  ON tenant_secrets TO app_runtime;
GRANT UPDATE (status, version, value_ct, data_key_ct, key_version, updated_by, revoked_at, revoked_by,
              last_used_at) ON tenant_secrets TO app_runtime;

-- ------------------------------------------------------------------ RLS: worker (its run's company)
CREATE POLICY tenant_secrets_worker_read ON tenant_secrets FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY tenant_secrets_worker_used ON tenant_secrets FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()))
  WITH CHECK (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
GRANT SELECT (id, tenant_id, company_id, name, status, version, value_ct, data_key_ct, key_version,
              last_used_at) ON tenant_secrets TO aicos_worker;
GRANT UPDATE (last_used_at) ON tenant_secrets TO aicos_worker;

-- ------------------------------------------------------------------ definer functions (rotation)
CREATE POLICY tenant_secrets_rotate_read ON tenant_secrets FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'secret-store-rotate');
CREATE POLICY tenant_secrets_rotate ON tenant_secrets FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'secret-store-rotate')
  WITH CHECK (current_setting('app.definer', true) = 'secret-store-rotate');

/*
 * Active secrets whose data key is wrapped with a master key older than p_current, across
 * tenants, in id order after p_after: identity, version and the wrapped data key only (never
 * the value ciphertext).
 */
CREATE FUNCTION auth.secret_store_rewrap_batch(p_current integer, p_after uuid, p_limit integer)
  RETURNS TABLE (id uuid, tenant_id uuid, company_id uuid, name text, version integer,
                 data_key_ct bytea, key_version integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'secret-store-rotate', true);
  RETURN QUERY
    SELECT s.id, s.tenant_id, s.company_id, s.name, s.version, s.data_key_ct, s.key_version
      FROM public.tenant_secrets s
     WHERE s.status = 'active' AND s.key_version < p_current
       AND s.id > coalesce(p_after, '00000000-0000-0000-0000-000000000000'::uuid)
     ORDER BY s.id
     LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.secret_store_rewrap_batch(integer, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.secret_store_rewrap_batch(integer, uuid, integer) TO app_runtime;

/*
 * Stores a re-wrapped data key: only for the same active secret version still wrapped with
 * p_from, and only to a newer master key. False when the secret changed meanwhile (a new
 * value is already wrapped with the current key) or was revoked.
 */
CREATE FUNCTION auth.secret_store_rewrap(p_id uuid, p_version integer, p_from integer,
    p_to integer, p_data_key_ct bytea)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_done boolean;
BEGIN
  IF p_to IS NULL OR p_from IS NULL OR p_to <= p_from THEN
    RETURN false;
  END IF;
  PERFORM set_config('app.definer', 'secret-store-rotate', true);
  UPDATE public.tenant_secrets s SET data_key_ct = p_data_key_ct, key_version = p_to
   WHERE s.id = p_id AND s.version = p_version AND s.key_version = p_from AND s.status = 'active';
  v_done := FOUND;
  PERFORM set_config('app.definer', '', true);
  RETURN v_done;
END $$;
REVOKE ALL ON FUNCTION auth.secret_store_rewrap(uuid, integer, integer, integer, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.secret_store_rewrap(uuid, integer, integer, integer, bytea) TO app_runtime;

-- ------------------------------------------------------------------ vault: references
ALTER TABLE connections DROP CONSTRAINT connections_credential_ref_check,
  ADD CONSTRAINT connections_credential_ref_check
    CHECK (credential_ref ~ '^(env|vault):[A-Z][A-Z0-9_]{2,63}$');
ALTER TABLE connections DROP CONSTRAINT connections_webhook_secret_ref_check,
  ADD CONSTRAINT connections_webhook_secret_ref_check
    CHECK (webhook_secret_ref ~ '^(env|vault):[A-Z][A-Z0-9_]{2,63}$');
ALTER TABLE model_endpoints DROP CONSTRAINT model_endpoints_credential_ref_check,
  ADD CONSTRAINT model_endpoints_credential_ref_check
    CHECK (credential_ref ~ '^(env|vault):[A-Z][A-Z0-9_]{2,63}$');
ALTER TABLE event_subscriptions DROP CONSTRAINT event_subscriptions_secret_ref_check,
  ADD CONSTRAINT event_subscriptions_secret_ref_check
    CHECK (secret_ref ~ '^(env|vault):[A-Z][A-Z0-9_]{2,63}$');
ALTER TABLE signal_sources DROP CONSTRAINT signal_sources_secret_ref_check,
  ADD CONSTRAINT signal_sources_secret_ref_check
    CHECK (secret_ref ~ '^(env|vault):[A-Z][A-Z0-9_]{2,63}$');
`.execute(db);
}
