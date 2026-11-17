import { sql, type Kysely } from 'kysely';

/**
 * Tenant isolation (SAD §5.3, ADR-0003) and the narrow privileged identity path (ADR-0020).
 *
 * Context is carried in transaction-local settings set by the API after verification:
 *   app.user_id   - internal user id of the verified OIDC principal
 *   app.tenant_id - tenant whose active membership was verified for this request
 * Missing/empty settings evaluate to NULL, and NULL never equals a tenant id: fail closed.
 *
 * FORCE RLS also binds the table owner. SECURITY DEFINER functions execute as aicos_owner,
 * so aicos_owner receives *only* the narrow SELECT policies those functions need.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE SCHEMA auth AUTHORIZATION aicos_owner;
REVOKE ALL ON SCHEMA auth FROM PUBLIC;

CREATE FUNCTION auth.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

CREATE FUNCTION auth.current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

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

CREATE POLICY tenants_runtime ON tenants FOR ALL TO app_runtime
  USING (id = auth.current_tenant_id()) WITH CHECK (id = auth.current_tenant_id());
CREATE POLICY memberships_runtime ON memberships FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id()) WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY companies_runtime ON companies FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id()) WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY projects_runtime ON projects FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id()) WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY audit_events_runtime ON audit_events FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id()) WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY outbox_events_runtime ON outbox_events FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id()) WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY idempotency_keys_runtime ON idempotency_keys FOR ALL TO app_runtime
  USING (user_id = auth.current_user_id()) WITH CHECK (user_id = auth.current_user_id());

-- Identity-function policies: the owner may read only the verified caller's own memberships
-- and the tenants they belong to. Nothing else is visible to the owner at runtime.
CREATE POLICY memberships_identity ON memberships FOR SELECT TO aicos_owner
  USING (user_id = auth.current_user_id());
CREATE POLICY tenants_identity ON tenants FOR SELECT TO aicos_owner
  USING (EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = tenants.id
                 AND m.user_id = auth.current_user_id()));

-- Map a verified (issuer, subject) to the stable internal user id. Called only after JWT verification.
CREATE FUNCTION auth.upsert_oidc_user(p_issuer text, p_subject text, p_display_name text)
  RETURNS uuid LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  INSERT INTO public.users AS u (oidc_issuer, oidc_subject, display_name)
  VALUES (p_issuer, p_subject, left(coalesce(nullif(btrim(p_display_name), ''), p_subject), 200))
  ON CONFLICT (oidc_issuer, oidc_subject)
    DO UPDATE SET display_name = EXCLUDED.display_name
  RETURNING id
$$;

CREATE FUNCTION auth.current_profile()
  RETURNS TABLE (id uuid, display_name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT u.id, u.display_name FROM public.users u WHERE u.id = auth.current_user_id() $$;

-- Active-membership role of the verified caller in a tenant, or NULL.
CREATE FUNCTION auth.membership_role(p_tenant uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT m.role FROM public.memberships m
  WHERE m.tenant_id = p_tenant AND m.user_id = auth.current_user_id() AND m.state = 'active'
$$;

CREATE FUNCTION auth.my_memberships()
  RETURNS TABLE (tenant_id uuid, tenant_slug text, tenant_name text, role text, state text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT t.id, t.slug, t.name, m.role, m.state
  FROM public.memberships m JOIN public.tenants t ON t.id = m.tenant_id
  WHERE m.user_id = auth.current_user_id()
  ORDER BY t.name, t.id
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA auth FROM PUBLIC;
GRANT USAGE ON SCHEMA auth TO app_runtime;
GRANT EXECUTE ON FUNCTION auth.current_user_id(), auth.current_tenant_id(),
  auth.upsert_oidc_user(text, text, text), auth.current_profile(),
  auth.membership_role(uuid), auth.my_memberships() TO app_runtime;
`.execute(db);
}
