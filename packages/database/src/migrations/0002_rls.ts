import { sql, type Kysely } from 'kysely';

/**
 * Tenant isolation (SAD §5.3, ADR-0003) and the narrow privileged identity path (ADR-0020).
 *
 * Context is carried in transaction-local settings set by the API after verification:
 *   app.user_id   - internal user id of the verified OIDC principal
 *   app.tenant_id - tenant selected for this request
 * Runtime policies require BOTH a tenant context AND an active membership of app.user_id in
 * that tenant, so a mis-set tenant id alone cannot read or write another tenant's rows.
 * Missing/empty settings evaluate to NULL and match nothing: fail closed.
 *
 * FORCE RLS also binds the table owner. SECURITY DEFINER functions execute as aicos_owner,
 * so aicos_owner receives *only* the narrow policies those functions need.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE SCHEMA auth AUTHORIZATION aicos_owner;
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE aicos_owner IN SCHEMA auth REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------- context accessors
CREATE FUNCTION auth.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

CREATE FUNCTION auth.current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

-- ---------------------------------------------------------------- identity functions
-- Map a verified (issuer, subject) to the stable internal user id. Called only after JWT
-- verification. Reads first so steady-state requests do not write.
CREATE FUNCTION auth.upsert_oidc_user(p_issuer text, p_subject text, p_display_name text)
  RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_name text := left(coalesce(nullif(btrim(p_display_name), ''), p_subject), 200);
  v_id uuid;
  v_current text;
BEGIN
  SELECT id, display_name INTO v_id, v_current FROM public.users
   WHERE oidc_issuer = p_issuer AND oidc_subject = p_subject;
  IF v_id IS NOT NULL AND v_current = v_name THEN
    RETURN v_id;
  END IF;
  INSERT INTO public.users AS u (oidc_issuer, oidc_subject, display_name)
  VALUES (p_issuer, p_subject, v_name)
  ON CONFLICT (oidc_issuer, oidc_subject) DO UPDATE SET display_name = EXCLUDED.display_name
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE FUNCTION auth.current_profile()
  RETURNS TABLE (id uuid, display_name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$ SELECT u.id, u.display_name FROM public.users u WHERE u.id = auth.current_user_id() $$;

-- Active-membership role of the verified caller in a tenant, or NULL.
CREATE FUNCTION auth.membership_role(p_tenant uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.role FROM public.memberships m
  WHERE m.tenant_id = p_tenant AND m.user_id = auth.current_user_id() AND m.state = 'active'
$$;

CREATE FUNCTION auth.is_active_member() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$ SELECT auth.membership_role(auth.current_tenant_id()) IS NOT NULL $$;

-- Caller's memberships in every state, so the UI can explain invited/suspended access.
CREATE FUNCTION auth.my_memberships()
  RETURNS TABLE (tenant_id uuid, tenant_slug text, tenant_name text, role text, state text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.id, t.slug, t.name, m.role, m.state
  FROM public.memberships m JOIN public.tenants t ON t.id = m.tenant_id
  WHERE m.user_id = auth.current_user_id()
  ORDER BY t.name, t.id
$$;

-- Creates a tenant with the verified caller as its active owner inside the caller's
-- transaction. The only path by which tenants and memberships are created in M1.
CREATE FUNCTION auth.create_tenant(p_slug text, p_name text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user uuid := auth.current_user_id();
  v_id uuid := gen_random_uuid();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'verified user context required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- No RETURNING: the owner has no SELECT policy on a tenant it is not yet a member of.
  INSERT INTO public.tenants (id, slug, name) VALUES (v_id, p_slug, p_name);
  INSERT INTO public.memberships (tenant_id, user_id, role, state) VALUES (v_id, v_user, 'owner', 'active');
  RETURN v_id;
END $$;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE companies FORCE ROW LEVEL SECURITY;
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;

-- Runtime role. The scalar subselect is evaluated once per statement (initplan).
CREATE POLICY tenants_runtime ON tenants FOR SELECT TO app_runtime
  USING (id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY memberships_runtime ON memberships FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY companies_runtime ON companies FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY projects_runtime ON projects FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Audit rows written by the runtime must name the verified caller as the human actor.
CREATE POLICY audit_events_runtime ON audit_events FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_type = 'human' AND actor_id = auth.current_user_id());
CREATE POLICY outbox_events_runtime ON outbox_events FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY idempotency_keys_runtime ON idempotency_keys FOR ALL TO app_runtime
  USING (user_id = auth.current_user_id()) WITH CHECK (user_id = auth.current_user_id());

-- Owner role, only what the SECURITY DEFINER functions above need.
CREATE POLICY memberships_identity ON memberships FOR SELECT TO aicos_owner
  USING (user_id = auth.current_user_id());
CREATE POLICY tenants_identity ON tenants FOR SELECT TO aicos_owner
  USING (EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = tenants.id
                 AND m.user_id = auth.current_user_id()));
CREATE POLICY tenants_bootstrap ON tenants FOR INSERT TO aicos_owner WITH CHECK (true);
CREATE POLICY memberships_bootstrap ON memberships FOR INSERT TO aicos_owner
  WITH CHECK (user_id = auth.current_user_id() AND role = 'owner' AND state = 'active');

-- ---------------------------------------------------------------- privileges
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA auth FROM PUBLIC;
GRANT USAGE ON SCHEMA auth TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.current_user_id(), auth.current_tenant_id(),
  auth.upsert_oidc_user(text, text, text), auth.current_profile(),
  auth.membership_role(uuid), auth.is_active_member(), auth.my_memberships(),
  auth.create_tenant(text, text) TO app_runtime;
`.execute(db);
}
