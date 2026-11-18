import { sql, type Kysely } from 'kysely';

/**
 * Integration Hub, event delivery and the per-tenant service principal (PRD INT-001, INT-005,
 * INT-007, INT-012). ADR-0036.
 *
 * - Service principal: `users.kind = 'service'` with no OIDC mapping (it can never log in), one per
 *   tenant, holding an active membership with role `service`. Created on demand only by the
 *   flag-gated definer auth.service_principal (ADR-0025). The RLS helpers therefore treat it as an
 *   active member; the authz matrix grants it only background actions. Audit rows must carry the
 *   actor type of the user in context (human or service), so service work is audited as such.
 * - connections: providers github | http | mcp | postgres, an alias for tool ids, kind-specific
 *   config (validated by Zod per provider), allow_private_network (owner-only), the MCP tools
 *   discovered on verify, the tools an admin marked read-only, and terminal revocation.
 * - outbox_events: the company the event belongs to (derived from its aggregate), plus relay
 *   scheduling (next attempt, claim token and lease). auth.claim_outbox_events is the only
 *   cross-tenant read: it leases due events (FOR UPDATE SKIP LOCKED) and returns their ids per
 *   tenant; each tenant's events are then processed by its service principal under RLS.
 * - event_subscriptions (company, event types, https target, tenant-namespaced secret ref) and
 *   event_deliveries (one immutable row per attempt; dead-lettered after the last attempt).
 * - artifacts gain `data_export` CSV files (approved data exports).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ service principal
ALTER TABLE users ADD COLUMN kind text NOT NULL DEFAULT 'human' CHECK (kind IN ('human','service'));
ALTER TABLE users ADD COLUMN service_tenant_id uuid UNIQUE REFERENCES tenants(id);
ALTER TABLE users ALTER COLUMN oidc_issuer DROP NOT NULL, ALTER COLUMN oidc_subject DROP NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_kind_identity CHECK (
  (kind = 'human' AND oidc_issuer IS NOT NULL AND oidc_subject IS NOT NULL AND service_tenant_id IS NULL)
  OR (kind = 'service' AND oidc_issuer IS NULL AND oidc_subject IS NULL AND service_tenant_id IS NOT NULL));

ALTER TABLE memberships DROP CONSTRAINT memberships_role_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('owner','admin','member','auditor','service')) NOT VALID;

-- The kind of the user in context ('human' or 'service'); NULL without a known user.
CREATE FUNCTION auth.current_user_kind() RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$ SELECT u.kind FROM public.users u WHERE u.id = auth.current_user_id() $$;

CREATE POLICY tenants_service_principal ON tenants FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'service-principal');
CREATE POLICY memberships_service_principal_read ON memberships FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'service-principal' AND role = 'service');
CREATE POLICY memberships_service_principal ON memberships FOR INSERT TO aicos_owner
  WITH CHECK (current_setting('app.definer', true) = 'service-principal' AND role = 'service' AND state = 'active'
              AND user_id = (SELECT u.id FROM users u WHERE u.service_tenant_id = memberships.tenant_id));

-- Returns (creating on first use) the tenant's service principal. It has no OIDC identity, so no
-- token maps to it; its only membership is role 'service' in this one tenant.
CREATE FUNCTION auth.service_principal(p_tenant uuid) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid;
BEGIN
  IF p_tenant IS NULL THEN
    RAISE EXCEPTION 'a tenant is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'service-principal', true);
  SELECT u.id INTO v_id FROM public.users u WHERE u.service_tenant_id = p_tenant;
  IF v_id IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant) THEN
      PERFORM set_config('app.definer', '', true);
      RAISE EXCEPTION 'tenant % does not exist', p_tenant USING ERRCODE = 'foreign_key_violation';
    END IF;
    INSERT INTO public.users (kind, service_tenant_id, display_name)
    VALUES ('service', p_tenant, 'AI Company OS service')
    ON CONFLICT (service_tenant_id) DO NOTHING RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      SELECT u.id INTO v_id FROM public.users u WHERE u.service_tenant_id = p_tenant;
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.user_id = v_id) THEN
    INSERT INTO public.memberships (tenant_id, user_id, role, state) VALUES (p_tenant, v_id, 'service', 'active')
    ON CONFLICT (tenant_id, user_id) DO NOTHING;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_id;
END $$;

-- Audit rows name the user in context with its own kind: a person as 'human', the service
-- principal as 'service' (never the other way round).
DROP POLICY audit_events_runtime ON audit_events;
CREATE POLICY audit_events_runtime ON audit_events FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id() AND actor_type = (SELECT auth.current_user_kind()));

-- The member directory lists people only.
CREATE OR REPLACE FUNCTION auth.tenant_members()
  RETURNS TABLE (user_id uuid, display_name text, role text, state text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT coalesce(auth.is_active_member(), false) THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'directory', true);
  RETURN QUERY
    SELECT m.user_id, u.display_name, m.role, m.state
      FROM public.memberships m JOIN public.users u ON u.id = m.user_id
     WHERE m.tenant_id = auth.current_tenant_id() AND m.role <> 'service'
     ORDER BY lower(u.display_name), m.user_id;
  PERFORM set_config('app.definer', '', true);
END $$;

-- ------------------------------------------------------------------ connections (INT-001/005/007)
ALTER TABLE connections NO FORCE ROW LEVEL SECURITY;
ALTER TABLE connections DROP CONSTRAINT connections_provider_check;
ALTER TABLE connections ADD CONSTRAINT connections_provider_check
  CHECK (provider IN ('github','http','mcp','postgres'));
ALTER TABLE connections ALTER COLUMN credential_ref DROP NOT NULL;
ALTER TABLE connections
  ADD COLUMN alias text CHECK (alias ~ '^[a-z][a-z0-9-]{1,30}$'),
  ADD COLUMN config jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(config) = 'object' AND octet_length(config::text) <= 8192),
  ADD COLUMN allow_private_network boolean NOT NULL DEFAULT false,
  ADD COLUMN discovered_tools jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(discovered_tools) = 'array' AND octet_length(discovered_tools::text) <= 65536),
  ADD COLUMN read_only_tools text[] NOT NULL DEFAULT '{}' CHECK (cardinality(read_only_tools) <= 100),
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN revoked_by uuid,
  ADD CONSTRAINT connections_alias_unique UNIQUE (tenant_id, company_id, alias),
  ADD CONSTRAINT connections_alias_required CHECK (provider = 'github' OR alias IS NOT NULL),
  ADD CONSTRAINT connections_credential_required
    CHECK (provider NOT IN ('github','postgres') OR credential_ref IS NOT NULL),
  ADD CONSTRAINT connections_webhook_github CHECK (provider = 'github' OR webhook_secret_ref IS NULL),
  ADD CONSTRAINT connections_revocation
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL));
ALTER TABLE connections FORCE ROW LEVEL SECURITY;

-- A connection keeps its company, kind, alias, target and network scope; revocation is terminal.
-- (Changing what a granted tool reaches would silently widen a grant: create a new connection.)
CREATE FUNCTION connection_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.company_id, NEW.provider, NEW.alias, NEW.config, NEW.allow_private_network, NEW.created_by)
     IS DISTINCT FROM (OLD.company_id, OLD.provider, OLD.alias, OLD.config, OLD.allow_private_network, OLD.created_by) THEN
    RAISE EXCEPTION 'a connection keeps its company, kind, alias, target and network scope'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'a revoked connection cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER connections_guard BEFORE UPDATE ON connections FOR EACH ROW EXECUTE FUNCTION connection_guard();
GRANT UPDATE (discovered_tools, read_only_tools, revoked_at, revoked_by) ON connections TO app_runtime;

-- ------------------------------------------------------------------ outbox relay (INT-012)
ALTER TABLE outbox_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE outbox_events
  ADD COLUMN company_id uuid,
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN claim_token uuid,
  ADD COLUMN claimed_until timestamptz,
  ADD CONSTRAINT outbox_events_tenant_id_key UNIQUE (tenant_id, id);
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
CREATE INDEX outbox_due_idx ON outbox_events (next_attempt_at, created_at) WHERE published_at IS NULL;

-- The company an event belongs to, derived from its aggregate row as the inserting role sees it
-- (never trusted from the inserter). Tenant-level aggregates (tenant, invitation) have none and
-- reach no company subscription.
CREATE FUNCTION outbox_event_company() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_table text; v_company uuid;
BEGIN
  NEW.company_id := NULL;
  IF NEW.aggregate_type = 'company' THEN
    NEW.company_id := NEW.aggregate_id;
    RETURN NEW;
  END IF;
  IF NEW.aggregate_type !~ '^[a-z][a-z_]{1,60}$' THEN
    RETURN NEW;
  END IF;
  v_table := CASE WHEN NEW.aggregate_type ~ 'y$' THEN regexp_replace(NEW.aggregate_type, 'y$', 'ies')
                  ELSE NEW.aggregate_type || 's' END;
  IF to_regclass('public.' || v_table) IS NULL THEN
    RETURN NEW;
  END IF;
  BEGIN
    EXECUTE format('SELECT company_id FROM public.%I WHERE id = $1 AND tenant_id = $2', v_table)
      INTO v_company USING NEW.aggregate_id, NEW.tenant_id;
    NEW.company_id := v_company;
  EXCEPTION WHEN undefined_column OR insufficient_privilege OR datatype_mismatch THEN
    NEW.company_id := NULL;
  END;
  RETURN NEW;
END $$;
CREATE TRIGGER outbox_events_company BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION outbox_event_company();

CREATE FUNCTION event_types_valid(p text[]) RETURNS boolean LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT cardinality(p) BETWEEN 1 AND 50 AND NOT EXISTS (
  SELECT 1 FROM unnest(p) t WHERE t IS NULL OR t !~ '^[A-Z][A-Za-z0-9]{2,63}$') $$;

CREATE TABLE event_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  event_types text[] NOT NULL CHECK (event_types_valid(event_types)),
  target_url text NOT NULL CHECK (length(target_url) <= 500 AND (
    target_url ~ '^https://[^/?#@[:space:]]+(/[^#[:space:]]*)?$'
    OR target_url ~ '^http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:[0-9]{1,5})?(/[^#[:space:]]*)?$')),
  secret_ref text NOT NULL CHECK (secret_ref ~ '^env:[A-Z][A-Z0-9_]{2,63}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
CREATE INDEX event_subscriptions_company_idx ON event_subscriptions (tenant_id, company_id, status);
CREATE FUNCTION event_subscription_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.company_id, NEW.name, NEW.event_types, NEW.target_url, NEW.secret_ref, NEW.created_by)
     IS DISTINCT FROM (OLD.company_id, OLD.name, OLD.event_types, OLD.target_url, OLD.secret_ref, OLD.created_by) THEN
    RAISE EXCEPTION 'an event subscription keeps its company, events, target and secret'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'a revoked event subscription cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER event_subscriptions_guard BEFORE UPDATE ON event_subscriptions FOR EACH ROW EXECUTE FUNCTION event_subscription_guard();
CREATE TRIGGER event_subscriptions_versioned BEFORE UPDATE ON event_subscriptions FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();
CREATE TRIGGER event_subscriptions_no_delete BEFORE DELETE ON event_subscriptions FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- One row per delivery attempt. The unique attempt number makes a duplicate attempt (two relays
-- racing on one event) impossible to record, so it rolls back instead.
CREATE TABLE event_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 100),
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 8),
  outcome text NOT NULL CHECK (outcome IN ('delivered','failed','dead_lettered')),
  response_status integer CHECK (response_status BETWEEN 100 AND 599),
  error text CHECK (length(error) BETWEEN 1 AND 500),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  attempted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, event_id, subscription_id, attempt),
  FOREIGN KEY (tenant_id, company_id, subscription_id) REFERENCES event_subscriptions (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES outbox_events (tenant_id, id),
  CHECK ((outcome = 'delivered') = (error IS NULL))
);
CREATE INDEX event_deliveries_subscription_idx ON event_deliveries (tenant_id, subscription_id, attempted_at DESC);
CREATE TRIGGER event_deliveries_immutable BEFORE UPDATE OR DELETE ON event_deliveries FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- Leases due events across tenants for one relay pass. Returns only ids per tenant; the events
-- themselves are read and processed by each tenant's service principal under RLS.
CREATE POLICY outbox_events_claim_read ON outbox_events FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'outbox-claim');
CREATE POLICY outbox_events_claim ON outbox_events FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'outbox-claim' AND published_at IS NULL)
  WITH CHECK (current_setting('app.definer', true) = 'outbox-claim' AND published_at IS NULL);
CREATE FUNCTION auth.claim_outbox_events(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, claim_token uuid, event_ids uuid[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 600 THEN
    RAISE EXCEPTION 'claim between 1 and 50 events for 10 to 600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'outbox-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT o.id FROM public.outbox_events o
       WHERE o.published_at IS NULL AND o.next_attempt_at <= now()
         AND (o.claimed_until IS NULL OR o.claimed_until < now())
       ORDER BY o.next_attempt_at, o.created_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE public.outbox_events o
         SET claim_token = v_token, claimed_until = now() + make_interval(secs => p_lease_seconds)
        FROM due WHERE o.id = due.id
      RETURNING o.tenant_id, o.id, o.created_at
    )
    SELECT c.tenant_id, v_token, array_agg(c.id ORDER BY c.created_at)
      FROM claimed c GROUP BY c.tenant_id;
  PERFORM set_config('app.definer', '', true);
END $$;

-- ------------------------------------------------------------------ data exports (INT-007)
ALTER TABLE artifacts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE artifacts DROP CONSTRAINT artifacts_kind_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_kind_check
  CHECK (kind IN ('screenshot','test_log','diff','file_content','prototype','data_export')) NOT VALID;
ALTER TABLE artifacts DROP CONSTRAINT artifacts_content_type_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_content_type_check
  CHECK (content_type IN ('image/png','text/plain; charset=utf-8','text/html; charset=utf-8','text/csv; charset=utf-8')) NOT VALID;
ALTER TABLE artifacts FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ RLS
ALTER TABLE event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE event_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY event_subscriptions_runtime ON event_subscriptions FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY event_deliveries_runtime ON event_deliveries FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Only the tenant's service principal records delivery attempts and reads or advances the outbox.
CREATE POLICY event_deliveries_service ON event_deliveries FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.current_user_kind()) = 'service');
CREATE POLICY outbox_events_service ON outbox_events FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.current_user_kind()) = 'service');
CREATE POLICY outbox_events_service_update ON outbox_events FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.current_user_kind()) = 'service')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.current_user_kind()) = 'service');

REVOKE ALL ON event_subscriptions, event_deliveries FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (status, revoked_at, revoked_by) ON event_subscriptions TO app_runtime;
GRANT SELECT, INSERT ON event_deliveries TO app_runtime;
GRANT SELECT, UPDATE (published_at, next_attempt_at, claim_token, claimed_until) ON outbox_events TO app_runtime;

REVOKE ALL ON FUNCTION auth.current_user_kind(), auth.service_principal(uuid),
  auth.claim_outbox_events(integer, integer), event_types_valid(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.current_user_kind(), auth.service_principal(uuid),
  auth.claim_outbox_events(integer, integer), event_types_valid(text[]) TO app_runtime;
-- The run-bound worker inserts audit rows (agent actor) and outbox rows; its policies are unchanged.
GRANT EXECUTE ON FUNCTION auth.current_user_kind() TO aicos_worker;
`.execute(db);
}
