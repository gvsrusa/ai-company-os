/**
 * ADR-0225 (Cowork 08): qualify model routes by named model and capability, and the retention
 * consent marker for stored completions (ADR-0088 addendum, decision of 2026-12-07).
 *
 * 1. Retention consent on the endpoint row.
 *    `model_endpoints.retention_ack_base_url` is the destination an owner or admin acknowledged
 *    for provider-side retention. Storage may be on only for that exact destination:
 *    CHECK (NOT store_completions OR retention_ack_base_url = base_url). The API writes the marker
 *    and the acknowledgement receipt (audit) in one transaction and clears it on disable. Workers
 *    keep reading `store_completions` with their existing grants, so an endpoint whose storage is
 *    not acknowledged for its current destination never sends `store: true`.
 *    Backfill, before the constraint: storage stays on only where a 07a create/update receipt
 *    acknowledged this tenant, company, endpoint and current base URL. Every other storing row is
 *    set to storage off (a new endpoint version, so earlier route checks no longer count) and
 *    keeps serving calls without retention until an owner or admin opts in again. The owner/admin
 *    guard trigger needs a member context, which a migration has none of: it is disabled for the
 *    backfill and enabled again before commit.
 *
 * 2. `model_capability_declarations`: what an owner or admin declares about one route (named
 *    model): input modalities, reasoning values and a context limit. Immutable revisions; a new
 *    declaration is a new revision. A declaration claims nothing on its own.
 *
 * 3. `model_qualification_observations`: one immutable row per qualification attempt of one
 *    operation of one route, keyed to the company, endpoint revision, adapter revision, execution
 *    location, credential revision, declaration revision and policy version it was made against,
 *    with the destination, requests sent, configured price, reserved maximum and settled usage
 *    (separately), and the outcome. Drift is decided when read (any key differs from now): the
 *    observation then no longer qualifies the route, and it is kept as evidence. Pre-existing
 *    endpoints have no observation: not yet qualified.
 *
 * RLS: ENABLE + FORCE, tenant + active member for reads; writes only by active owners/admins as
 * themselves. Composite (tenant_id, …) foreign keys. Rows are immutable.
 */

-- ------------------------------------------------------------------ 1. retention consent
ALTER TABLE model_endpoints ADD COLUMN retention_ack_base_url text
  CHECK (retention_ack_base_url IS NULL OR length(retention_ack_base_url) <= 500);

ALTER TABLE model_endpoints NO FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE model_endpoints DISABLE TRIGGER model_endpoints_store_guard;

-- Acknowledged rows: record the marker only (no behaviour change, no new version).
ALTER TABLE model_endpoints DISABLE TRIGGER model_endpoints_versioned;
UPDATE model_endpoints e SET retention_ack_base_url = e.base_url
 WHERE e.store_completions
   AND EXISTS (
     SELECT 1 FROM audit_events a
      WHERE a.tenant_id = e.tenant_id
        AND a.resource_type = 'model_endpoint' AND a.resource_id = e.id
        AND a.action IN ('model_endpoint.created', 'model_endpoint.updated')
        AND a.event_metadata -> 'retentionAcknowledgement' ->> 'companyId' = e.company_id::text
        AND a.event_metadata -> 'retentionAcknowledgement' ->> 'baseUrl' = e.base_url);
ALTER TABLE model_endpoints ENABLE TRIGGER model_endpoints_versioned;

-- Every other storing row: storage off. This changes what is sent, so it is a new version.
UPDATE model_endpoints SET store_completions = false
 WHERE store_completions AND retention_ack_base_url IS NULL;

ALTER TABLE model_endpoints ENABLE TRIGGER model_endpoints_store_guard;

ALTER TABLE model_endpoints ADD CONSTRAINT model_endpoints_retention_ack CHECK (
  NOT store_completions
  OR (retention_ack_base_url IS NOT NULL AND retention_ack_base_url = base_url));

-- The marker is consent: only an active owner or admin may set or change it (as storage itself).
CREATE OR REPLACE FUNCTION model_endpoint_store_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND (NEW.store_completions OR NEW.retention_ack_base_url IS NOT NULL))
     OR (TG_OP = 'UPDATE' AND (NEW.store_completions IS DISTINCT FROM OLD.store_completions
         OR NEW.retention_ack_base_url IS DISTINCT FROM OLD.retention_ack_base_url)) THEN
    IF coalesce(auth.membership_role(auth.current_tenant_id()), '') NOT IN ('owner','admin') THEN
      RAISE EXCEPTION 'only an owner or admin may change stored completion receipts'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION model_endpoint_store_guard() FROM PUBLIC;

GRANT UPDATE (retention_ack_base_url) ON model_endpoints TO app_runtime;

-- ------------------------------------------------------------------ 2. declarations

CREATE TABLE model_capability_declarations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  route text NOT NULL CHECK (length(route) BETWEEN 3 AND 200
    AND route ~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]+$'),
  revision integer NOT NULL CHECK (revision > 0),
  -- 'text' is always present; other modalities are declared, not qualified, until an adapter
  -- sends them.
  input_modalities text[] NOT NULL CHECK (
    cardinality(input_modalities) BETWEEN 1 AND 3
    AND input_modalities <@ ARRAY['text','image','audio']::text[]
    AND 'text' = ANY (input_modalities)),
  -- NULL: not declared (unknown). '{}': the model offers no reasoning control.
  reasoning_levels text[] CHECK (reasoning_levels IS NULL OR (
    cardinality(reasoning_levels) <= 3
    AND reasoning_levels <@ ARRAY['low','medium','high']::text[])),
  -- NULL: unknown. A declared limit; never presented as observed.
  context_limit_tokens integer CHECK (context_limit_tokens BETWEEN 1 AND 10000000),
  declared_by uuid NOT NULL,
  declared_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, route, revision),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, declared_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER model_capability_declarations_immutable BEFORE UPDATE OR DELETE
  ON model_capability_declarations FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ 3. observations
CREATE TABLE model_qualification_observations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  route text NOT NULL CHECK (length(route) BETWEEN 3 AND 200),
  operation text NOT NULL CHECK (operation IN ('chat','toolCall','imageInput')),
  reasoning text CHECK (reasoning IN ('low','medium','high')),
  declaration_revision integer,
  endpoint_id uuid,
  endpoint_version integer CHECK (endpoint_version > 0),
  adapter_protocol text CHECK (length(adapter_protocol) BETWEEN 1 AND 60),
  adapter_version text CHECK (length(adapter_version) BETWEEN 1 AND 60),
  location text NOT NULL CHECK (location IN ('platform','workerPool')),
  worker_pool_id uuid,
  credential_ref text CHECK (length(credential_ref) <= 80),
  credential_revision integer,
  policy_version integer NOT NULL CHECK (policy_version >= 0),
  -- scheme://host[:port] only: never a path, query or credential.
  destination text CHECK (destination ~ '^https?://[^/?#@[:space:]]+$'),
  outcome text NOT NULL CHECK (outcome IN
    ('qualified','failed','unreachable','authRequired','unsupported','policyDenied','unavailable')),
  code text CHECK (code ~ '^[a-z][a-z_]{1,40}$'),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  requests_sent smallint NOT NULL CHECK (requests_sent BETWEEN 0 AND 1),
  store_requested boolean NOT NULL DEFAULT false,
  http_status smallint CHECK (http_status BETWEEN 100 AND 599),
  latency_ms integer CHECK (latency_ms >= 0),
  -- Configured price at the time (micro-dollars per 1k tokens); NULL when no price applies.
  price_prompt_per1k_micros integer CHECK (price_prompt_per1k_micros >= 0),
  price_completion_per1k_micros integer CHECK (price_completion_per1k_micros >= 0),
  -- Reserved maximum, confirmed by the person before the call; settled usage, separately.
  reserved_max_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_max_micros BETWEEN 0 AND 1000000),
  settlement text NOT NULL CHECK (settlement IN ('none','free','settled','ambiguous')),
  settled_micros bigint CHECK (settled_micros >= 0),
  prompt_tokens integer CHECK (prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens >= 0),
  tool_call_observed boolean,
  request_id uuid NOT NULL,
  observed_by uuid NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, endpoint_id) REFERENCES model_endpoints (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, route, declaration_revision)
    REFERENCES model_capability_declarations (tenant_id, company_id, route, revision),
  FOREIGN KEY (tenant_id, observed_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((endpoint_id IS NULL) = (endpoint_version IS NULL)),
  CHECK ((location = 'workerPool') = (worker_pool_id IS NOT NULL)),
  CHECK ((settlement IN ('free','settled')) = (settled_micros IS NOT NULL)),
  CHECK (settled_micros IS NULL OR settled_micros <= reserved_max_micros),
  CHECK (settlement <> 'free' OR (settled_micros = 0 AND reserved_max_micros = 0)),
  -- Nothing sent: nothing reserved or settled, and the outcome is a refusal, not a result.
  CHECK (requests_sent = 1 OR (settlement = 'none' AND NOT store_requested
    AND outcome IN ('policyDenied','unavailable','unsupported','authRequired'))),
  CHECK (outcome <> 'qualified' OR (requests_sent = 1 AND settlement IN ('free','settled'))),
  CHECK (NOT store_requested OR endpoint_id IS NOT NULL)
);
CREATE INDEX model_qualification_observations_route
  ON model_qualification_observations (tenant_id, company_id, route, operation, observed_at DESC);
CREATE TRIGGER model_qualification_observations_immutable BEFORE UPDATE OR DELETE
  ON model_qualification_observations FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE model_endpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;

ALTER TABLE model_capability_declarations ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_capability_declarations FORCE ROW LEVEL SECURITY;
ALTER TABLE model_qualification_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_qualification_observations FORCE ROW LEVEL SECURITY;

CREATE POLICY model_capability_declarations_read ON model_capability_declarations
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY model_capability_declarations_insert ON model_capability_declarations
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND declared_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY model_qualification_observations_read ON model_qualification_observations
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY model_qualification_observations_insert ON model_qualification_observations
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND observed_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));

REVOKE ALL ON model_capability_declarations, model_qualification_observations
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON model_capability_declarations, model_qualification_observations TO app_runtime;
