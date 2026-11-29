import { sql, type Kysely } from 'kysely';

/**
 * Browser push for a ready plan, and owner reinstatement of a suspended teammate (ADR-0101).
 *
 * Push (amends 0045/0058/0083): `plan_ready` becomes an opt-in kind (no existing subscription
 * gains it), and a plan delivery names its plan draft. The planning worker emits `PlanDraftReady`
 * in the generation transaction (its own insert policy: only that event, only for its own draft,
 * only once it is ready); the relay plans one delivery per opted-in subscription per generation.
 *
 * Reinstatement:
 * - membership_reinstatements: one immutable row per reinstatement, tied to the suspension it
 *   ends (at most one per suspension, of the same person) — who, why, when. Runtime reads it
 *   under tenant RLS; only auth.reinstate_member writes it.
 * - auth.reinstate_member(user, expected version, reason, confirmed role): the counterpart of
 *   auth.suspend_member, behind the same per-tenant membership lock. It requires the caller to
 *   still be an active owner, refuses the service principal, a stale version, a membership that
 *   is not suspended, one with no open suspension record, and an owner or admin role the caller
 *   did not confirm by name; then restores the existing membership (same role, same identity),
 *   increments its version and records the reinstatement, all together.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ plan_ready push
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 8
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready']::text[]);

ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_type_check CHECK (record_type IN
  ('task','change_proposal','access_grant','capability_request','approval_request','deployment',
   'consumer_migration','plan_draft'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind = 'plan_ready') = (record_type = 'plan_draft'));

-- The planning worker announces its own draft becoming ready, in the generation transaction (the
-- run-scoped insert policy of 0004 admits agent runs only).
CREATE POLICY outbox_events_worker_plan_ready ON outbox_events FOR INSERT TO aicos_worker
  WITH CHECK (
    tenant_id = auth.current_tenant_id()
    AND event_type = 'PlanDraftReady' AND aggregate_type = 'plan_draft'
    AND EXISTS (SELECT 1 FROM plan_drafts d
                 WHERE d.tenant_id = auth.current_tenant_id() AND d.id = aggregate_id
                   AND d.planning_run_id = auth.current_run_id() AND d.status = 'ready'));

-- ------------------------------------------------------------------ reinstatement
-- A reinstatement names the suspension it ends and the same person (composite FK target).
ALTER TABLE membership_suspensions
  ADD CONSTRAINT membership_suspensions_tenant_id_user_key UNIQUE (tenant_id, id, user_id);

CREATE TABLE membership_reinstatements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  suspension_id uuid NOT NULL,
  reinstated_by uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- One reinstatement ends one suspension.
  UNIQUE (tenant_id, suspension_id),
  CHECK (reinstated_by <> user_id),
  FOREIGN KEY (tenant_id, suspension_id, user_id)
    REFERENCES membership_suspensions (tenant_id, id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reinstated_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX membership_reinstatements_user_idx
  ON membership_reinstatements (tenant_id, user_id, created_at DESC);

CREATE FUNCTION membership_reinstatement_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a membership reinstatement record is immutable' USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER membership_reinstatements_immutable
  BEFORE UPDATE OR DELETE ON membership_reinstatements
  FOR EACH ROW EXECUTE FUNCTION membership_reinstatement_immutable();

ALTER TABLE membership_reinstatements ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_reinstatements FORCE ROW LEVEL SECURITY;
CREATE POLICY membership_reinstatements_runtime ON membership_reinstatements FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written only inside auth.reinstate_member, gated by a transaction-local flag (as suspension).
CREATE POLICY membership_reinstatements_definer ON membership_reinstatements FOR ALL
  TO aicos_owner
  USING (current_setting('app.definer', true) = 'reinstate')
  WITH CHECK (current_setting('app.definer', true) = 'reinstate');
CREATE POLICY memberships_reinstate ON memberships FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'reinstate')
  WITH CHECK (current_setting('app.definer', true) = 'reinstate');
-- The definer reads the suspension it ends.
CREATE POLICY membership_suspensions_reinstate ON membership_suspensions FOR SELECT
  TO aicos_owner
  USING (current_setting('app.definer', true) = 'reinstate');
REVOKE ALL ON membership_reinstatements FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON membership_reinstatements TO app_runtime;

/*
 * Outcomes: 'reinstated' (with the new version, the reinstatement and the suspension it ends),
 * 'forbidden' (the caller is not, or no longer, an active owner), 'not_found', 'service',
 * 'stale', 'not_suspended', 'no_record' (suspended without a suspension record to end),
 * 'confirm_role' (an owner or admin membership whose role the caller did not confirm).
 */
CREATE FUNCTION auth.reinstate_member(p_user uuid, p_expected_version integer, p_reason text,
                                      p_confirm_role text)
  RETURNS TABLE (outcome text, version integer, reinstatement_id uuid, suspension_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := auth.current_user_id();
  v_tenant uuid := auth.current_tenant_id();
  v_me record;
  v_target record;
  v_suspension uuid;
  v_id uuid;
BEGIN
  IF v_actor IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'verified user and tenant context required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'a reason of 1 to 500 characters is required' USING ERRCODE = 'check_violation';
  END IF;
  -- The same lock auth.suspend_member takes: every owner membership change is ordered behind
  -- it, and what follows reads what committed before it (READ COMMITTED).
  PERFORM pg_advisory_xact_lock(hashtextextended('aicos:memberships:' || v_tenant::text, 0));
  PERFORM set_config('app.definer', 'reinstate', true);
  SELECT m.role, m.state INTO v_me FROM public.memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = v_actor;
  IF v_me.role IS DISTINCT FROM 'owner' OR v_me.state IS DISTINCT FROM 'active' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'forbidden'::text, NULL::integer, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  SELECT m.role, m.state, m.version INTO v_target FROM public.memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = p_user FOR UPDATE;
  IF v_target.role IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'not_found'::text, NULL::integer, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  IF v_target.role = 'service' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'service'::text, NULL::integer, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  IF v_target.version <> p_expected_version THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'stale'::text, v_target.version, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  IF v_target.state <> 'suspended' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'not_suspended'::text, v_target.version, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  SELECT s.id INTO v_suspension FROM public.membership_suspensions s
   WHERE s.tenant_id = v_tenant AND s.user_id = p_user
     AND NOT EXISTS (SELECT 1 FROM public.membership_reinstatements r
                      WHERE r.tenant_id = s.tenant_id AND r.suspension_id = s.id)
   ORDER BY s.created_at DESC, s.id DESC LIMIT 1;
  IF v_suspension IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'no_record'::text, v_target.version, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  IF v_target.role IN ('owner','admin') AND p_confirm_role IS DISTINCT FROM v_target.role THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'confirm_role'::text, v_target.version, NULL::uuid, v_suspension;
    RETURN;
  END IF;
  UPDATE public.memberships m SET state = 'active', version = m.version + 1
   WHERE m.tenant_id = v_tenant AND m.user_id = p_user;
  INSERT INTO public.membership_reinstatements
    (tenant_id, user_id, suspension_id, reinstated_by, reason)
  VALUES (v_tenant, p_user, v_suspension, v_actor, btrim(p_reason))
  RETURNING id INTO v_id;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'reinstated'::text, v_target.version + 1, v_id, v_suspension;
END $$;
REVOKE ALL ON FUNCTION auth.reinstate_member(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.reinstate_member(uuid, integer, text, text) TO app_runtime;
`.execute(db);
}
