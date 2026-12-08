/**
 * ADR-0225 addendum (Cowork 08b): discover named models and rotate a bounded provider key group.
 *
 * 1. `model_key_groups`: at most one ordered key group per configured model endpoint. The group is
 *    versioned (`revision`); each revision's ordered members are immutable rows in
 *    `model_key_group_members`. A member is a company-scoped vault *reference* (`vault:NAME`),
 *    never a value. Endpoints without a group keep their single `credential_ref` path unchanged.
 *
 * 2. `model_key_batches`: one reviewed logical operation (discovery, test one, test all, rotate)
 *    against one group revision, endpoint revision and policy version, with its destination, the
 *    concurrency (at most two probes) and the total charge the person approved. Claimed by the
 *    caller's Idempotency-Key *before* anything is transmitted, so a lost reply or a process loss
 *    never turns into a second billable call for the same key.
 *
 * 3. `model_key_attempts`: one row per member attempt, inserted as `claimed` (with its reserved
 *    maximum and the exact reference revision) and committed before transmission, then finished
 *    exactly once with its disposition, HTTP status, latency, observed model IDs (discovery),
 *    settlement and rate-limit backoff. A row still `claimed` after process loss stays as evidence:
 *    its outcome is unknown and its reservation awaits reconciliation.
 *
 * Qualification evidence stays in 0206 observations; nothing here qualifies a route.
 * RLS: ENABLE + FORCE; reads by active members of the tenant; writes by active owners/admins as
 * themselves. Composite (tenant_id, …) foreign keys. The worker role gets nothing.
 */

-- ------------------------------------------------------------------ 1. groups and members
CREATE TABLE model_key_groups (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  endpoint_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, endpoint_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, endpoint_id) REFERENCES model_endpoints (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id)
);

-- A group keeps its scope; its revision only ever advances by one.
CREATE FUNCTION model_key_group_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'model key groups are kept as evidence' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.endpoint_id, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.endpoint_id, OLD.created_by, OLD.created_at)
     OR NEW.revision <> OLD.revision + 1 THEN
    RAISE EXCEPTION 'a model key group keeps its scope and advances one revision at a time'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION model_key_group_guard() FROM PUBLIC;
CREATE TRIGGER model_key_groups_guard BEFORE UPDATE OR DELETE ON model_key_groups
  FOR EACH ROW EXECUTE FUNCTION model_key_group_guard();

CREATE TABLE model_key_group_members (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  group_id uuid NOT NULL,
  group_revision integer NOT NULL CHECK (group_revision > 0),
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 8),
  -- A company-scoped vault reference only; never a value, never an environment reference.
  credential_ref text NOT NULL CHECK (credential_ref ~ '^vault:[A-Z][A-Z0-9_]{2,63}$'),
  enabled boolean NOT NULL,
  PRIMARY KEY (tenant_id, group_id, group_revision, position),
  UNIQUE (tenant_id, group_id, group_revision, credential_ref),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES model_key_groups (tenant_id, company_id, id)
);
CREATE TRIGGER model_key_group_members_immutable BEFORE UPDATE OR DELETE
  ON model_key_group_members FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ 2. batches
CREATE TABLE model_key_batches (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  group_id uuid NOT NULL,
  group_revision integer NOT NULL CHECK (group_revision > 0),
  endpoint_id uuid NOT NULL,
  endpoint_version integer NOT NULL CHECK (endpoint_version > 0),
  policy_version integer NOT NULL CHECK (policy_version >= 0),
  kind text NOT NULL CHECK (kind IN ('discover','testOne','testAll','rotate')),
  operation text NOT NULL CHECK (operation IN ('discover','chat')),
  route text CHECK (length(route) BETWEEN 3 AND 200),
  -- scheme://host[:port] only.
  destination text NOT NULL CHECK (destination ~ '^https?://[^/?#@[:space:]]+$'),
  store_requested boolean NOT NULL DEFAULT false,
  max_concurrency smallint NOT NULL CHECK (max_concurrency BETWEEN 1 AND 2),
  approved_total_micros bigint NOT NULL CHECK (approved_total_micros BETWEEN 0 AND 1000000),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  request_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  result text CHECK (result IN ('completed','exhausted','stopped')),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, created_by, idempotency_key),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES model_key_groups (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, endpoint_id) REFERENCES model_endpoints (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((result IS NULL) = (finished_at IS NULL)),
  CHECK ((kind = 'discover') = (operation = 'discover')),
  CHECK ((operation = 'chat') = (route IS NOT NULL)),
  CHECK (kind <> 'testAll' OR max_concurrency <= 2),
  CHECK (kind = 'testAll' OR max_concurrency = 1),
  CHECK (operation <> 'discover' OR approved_total_micros = 0)
);
CREATE INDEX model_key_batches_group ON model_key_batches (tenant_id, group_id, created_at DESC);

CREATE FUNCTION model_key_batch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.finished_at IS NOT NULL
     OR (to_jsonb(NEW) - 'result' - 'finished_at') IS DISTINCT FROM (to_jsonb(OLD) - 'result' - 'finished_at') THEN
    RAISE EXCEPTION 'a model key batch is finished once and otherwise immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION model_key_batch_guard() FROM PUBLIC;
CREATE TRIGGER model_key_batches_guard BEFORE UPDATE OR DELETE ON model_key_batches
  FOR EACH ROW EXECUTE FUNCTION model_key_batch_guard();

-- ------------------------------------------------------------------ 3. attempts
CREATE TABLE model_key_attempts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  group_id uuid NOT NULL,
  group_revision integer NOT NULL CHECK (group_revision > 0),
  sequence smallint NOT NULL CHECK (sequence BETWEEN 1 AND 8),
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 8),
  credential_ref text NOT NULL CHECK (credential_ref ~ '^vault:[A-Z][A-Z0-9_]{2,63}$'),
  -- The secret's version when the attempt was claimed; NULL when the reference did not resolve.
  credential_revision integer,
  endpoint_version integer NOT NULL CHECK (endpoint_version > 0),
  operation text NOT NULL CHECK (operation IN ('discover','chat')),
  route text CHECK (length(route) BETWEEN 3 AND 200),
  destination text NOT NULL CHECK (destination ~ '^https?://[^/?#@[:space:]]+$'),
  state text NOT NULL CHECK (state IN ('claimed','finished')),
  disposition text CHECK (disposition IN ('ok','invalidCredential','notEntitled','rateLimited',
    'failed','unreachable','ambiguous','unsupported','skipped','refused')),
  code text CHECK (code ~ '^[a-z][a-z_]{1,40}$'),
  reason text CHECK (length(reason) BETWEEN 1 AND 500),
  -- NULL while claimed: whether bytes left is not yet known.
  requests_sent smallint CHECK (requests_sent BETWEEN 0 AND 1),
  http_status smallint CHECK (http_status BETWEEN 100 AND 599),
  latency_ms integer CHECK (latency_ms >= 0),
  retry_after_until timestamptz,
  observed_models text[] CHECK (observed_models IS NULL OR cardinality(observed_models) <= 500),
  reserved_max_micros bigint NOT NULL CHECK (reserved_max_micros BETWEEN 0 AND 1000000),
  settlement text NOT NULL CHECK (settlement IN ('pending','none','free','settled','ambiguous')),
  settled_micros bigint CHECK (settled_micros >= 0),
  prompt_tokens integer CHECK (prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens >= 0),
  request_id uuid NOT NULL,
  claimed_by uuid NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, batch_id, sequence),
  FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES model_key_batches (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES model_key_groups (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, claimed_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((state = 'claimed') = (finished_at IS NULL)),
  CHECK ((state = 'claimed') = (disposition IS NULL)),
  CHECK ((state = 'claimed') = (requests_sent IS NULL)),
  CHECK ((state = 'claimed') = (settlement = 'pending')),
  CHECK (state = 'claimed' OR reason IS NOT NULL),
  CHECK ((settlement IN ('free','settled')) = (settled_micros IS NOT NULL)),
  CHECK (settled_micros IS NULL OR settled_micros <= reserved_max_micros),
  -- Nothing transmitted: nothing settled or ambiguous.
  CHECK (requests_sent IS DISTINCT FROM 0 OR settlement = 'none'),
  CHECK (disposition NOT IN ('skipped','refused') OR requests_sent = 0),
  CHECK (disposition <> 'ok' OR (requests_sent = 1 AND settlement IN ('free','settled'))),
  CHECK ((operation = 'discover') = (route IS NULL)),
  CHECK (observed_models IS NULL OR operation = 'discover'),
  CHECK (operation <> 'discover' OR reserved_max_micros = 0)
);
CREATE INDEX model_key_attempts_member
  ON model_key_attempts (tenant_id, group_id, credential_ref, claimed_at DESC);
CREATE INDEX model_key_attempts_batch ON model_key_attempts (tenant_id, batch_id, sequence);

-- Claimed once, finished once: the identity, reservation and reference revision never change.
CREATE FUNCTION model_key_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.state <> 'claimed' OR NEW.state <> 'finished'
     OR (to_jsonb(NEW) - ARRAY['state','disposition','code','reason','requests_sent','http_status',
          'latency_ms','retry_after_until','observed_models','settlement','settled_micros',
          'prompt_tokens','completion_tokens','finished_at'])
        IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['state','disposition','code','reason','requests_sent','http_status',
          'latency_ms','retry_after_until','observed_models','settlement','settled_micros',
          'prompt_tokens','completion_tokens','finished_at']) THEN
    RAISE EXCEPTION 'a model key attempt is claimed, then finished once'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION model_key_attempt_guard() FROM PUBLIC;
CREATE TRIGGER model_key_attempts_guard BEFORE UPDATE OR DELETE ON model_key_attempts
  FOR EACH ROW EXECUTE FUNCTION model_key_attempt_guard();

-- ------------------------------------------------------------------ RLS
ALTER TABLE model_key_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_key_groups FORCE ROW LEVEL SECURITY;
ALTER TABLE model_key_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_key_group_members FORCE ROW LEVEL SECURITY;
ALTER TABLE model_key_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_key_batches FORCE ROW LEVEL SECURITY;
ALTER TABLE model_key_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_key_attempts FORCE ROW LEVEL SECURITY;

CREATE POLICY model_key_groups_read ON model_key_groups FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY model_key_groups_insert ON model_key_groups FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id() AND updated_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY model_key_groups_update ON model_key_groups FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND updated_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));

CREATE POLICY model_key_group_members_read ON model_key_group_members FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY model_key_group_members_insert ON model_key_group_members FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));

CREATE POLICY model_key_batches_read ON model_key_batches FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY model_key_batches_insert ON model_key_batches FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY model_key_batches_update ON model_key_batches FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND created_by = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());

CREATE POLICY model_key_attempts_read ON model_key_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY model_key_attempts_insert ON model_key_attempts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND claimed_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
-- Finishing an attempt the caller claimed. A caller suspended during the send cannot finish it:
-- the attempt then stays claimed, its outcome unknown and its reservation held for reconciliation.
CREATE POLICY model_key_attempts_update ON model_key_attempts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND claimed_by = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND claimed_by = auth.current_user_id());

REVOKE ALL ON model_key_groups, model_key_group_members, model_key_batches, model_key_attempts
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON model_key_groups, model_key_group_members, model_key_batches,
  model_key_attempts TO app_runtime;
GRANT UPDATE (revision, updated_by, updated_at) ON model_key_groups TO app_runtime;
GRANT UPDATE (result, finished_at) ON model_key_batches TO app_runtime;
GRANT UPDATE (state, disposition, code, reason, requests_sent, http_status, latency_ms,
  retry_after_until, observed_models, settlement, settled_micros, prompt_tokens,
  completion_tokens, finished_at) ON model_key_attempts TO app_runtime;
