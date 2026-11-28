import { sql, type Kysely } from 'kysely';

/**
 * Browser push for actionable work (ADR-0058).
 *
 * - push_subscriptions: one browser's Web Push subscription for one person in one tenant, with
 *   the work-queue kinds they want to hear about. A person sees, changes and deletes only their
 *   own rows; the tenant's service principal reads them to deliver and deletes the ones the push
 *   service reports gone (404/410). The endpoint is unique per (tenant, user).
 * - push_deliveries: one row per (subscription, queue-item episode), written by the outbox relay
 *   as the service principal when an event makes an item actionable, so an episode is pushed at
 *   most once. The API's push sender claims pending rows (auth.claim_push_deliveries, leased with
 *   FOR UPDATE SKIP LOCKED), re-checks eligibility at send time and records the outcome. Outcome
 *   reasons are value-free; no item title or other content is stored or sent.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  endpoint text NOT NULL CHECK (length(endpoint) BETWEEN 12 AND 1024),
  p256dh text NOT NULL CHECK (p256dh ~ '^[A-Za-z0-9_-]{86,88}={0,2}$'),
  auth text NOT NULL CHECK (auth ~ '^[A-Za-z0-9_-]{21,24}={0,2}$'),
  kinds text[] NOT NULL CHECK (
    cardinality(kinds) BETWEEN 1 AND 4
    AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task']::text[]),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, endpoint),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (tenant_id, user_id);

CREATE FUNCTION push_subscription_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.user_id, NEW.endpoint, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.user_id, OLD.endpoint, OLD.created_at) THEN
    RAISE EXCEPTION 'a push subscription keeps its owner and endpoint' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER push_subscriptions_guard BEFORE UPDATE ON push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION push_subscription_guard();

CREATE TABLE push_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  company_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('approval','task_review','failed_run','blocked_task')),
  record_type text NOT NULL CHECK (record_type IN
    ('task','change_proposal','access_grant','capability_request','approval_request')),
  record_id uuid NOT NULL,
  -- The queue item's episode: the same item becoming actionable again is a new episode.
  episode text NOT NULL CHECK (length(episode) BETWEEN 1 AND 200),
  event_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sent','skipped','failed','gone')),
  reason text CHECK (length(reason) <= 300),
  response_status integer,
  claim_token uuid,
  claimed_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (subscription_id, episode),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES push_subscriptions (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);
CREATE INDEX push_deliveries_pending_idx ON push_deliveries (created_at) WHERE status = 'pending';

-- ------------------------------------------------------------------ RLS
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE push_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_deliveries FORCE ROW LEVEL SECURITY;

CREATE POLICY push_subscriptions_read ON push_subscriptions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR (SELECT auth.current_user_kind()) = 'service'));
CREATE POLICY push_subscriptions_insert ON push_subscriptions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id() AND (SELECT auth.current_user_kind()) = 'human');
CREATE POLICY push_subscriptions_update ON push_subscriptions FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
CREATE POLICY push_subscriptions_delete ON push_subscriptions FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR (SELECT auth.current_user_kind()) = 'service'));

-- Deliveries: the service principal writes and reads them; a person reads those of their own
-- subscriptions.
CREATE POLICY push_deliveries_read ON push_deliveries FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND ((SELECT auth.current_user_kind()) = 'service'
              OR EXISTS (SELECT 1 FROM push_subscriptions s
                          WHERE s.id = push_deliveries.subscription_id
                            AND s.user_id = auth.current_user_id())));
CREATE POLICY push_deliveries_insert ON push_deliveries FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.current_user_kind()) = 'service' AND status = 'pending');
CREATE POLICY push_deliveries_update ON push_deliveries FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.current_user_kind()) = 'service')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.current_user_kind()) = 'service');

-- Cross-tenant lease of pending deliveries for the push sender (same pattern as the outbox
-- relay and the reconciliation scheduler): ids only; each one is then processed under RLS as its
-- tenant's service principal.
CREATE POLICY push_deliveries_claim_read ON push_deliveries FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'push-claim');
CREATE POLICY push_deliveries_claim ON push_deliveries FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'push-claim' AND status = 'pending')
  WITH CHECK (current_setting('app.definer', true) = 'push-claim' AND status = 'pending');

CREATE FUNCTION auth.claim_push_deliveries(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, delivery_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 600 THEN
    RAISE EXCEPTION 'claim between 1 and 100 deliveries for 10 to 600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'push-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT d.id FROM public.push_deliveries d
       WHERE d.status = 'pending'
         AND (d.claimed_until IS NULL OR d.claimed_until < now())
       ORDER BY d.created_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.push_deliveries d
       SET claim_token = v_token, claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE d.id = due.id
    RETURNING d.tenant_id, d.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;

REVOKE ALL ON push_subscriptions FROM PUBLIC, app_runtime, aicos_worker;
REVOKE ALL ON push_deliveries FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, DELETE, UPDATE (p256dh, auth, kinds) ON push_subscriptions TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, reason, response_status, claim_token, claimed_until, finished_at)
  ON push_deliveries TO app_runtime;
REVOKE ALL ON FUNCTION auth.claim_push_deliveries(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_push_deliveries(integer, integer) TO app_runtime;
`.execute(db);
}
