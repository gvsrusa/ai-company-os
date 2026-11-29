import { sql, type Kysely } from 'kysely';

/**
 * Owner suspension of a teammate, and browser push for two more work-queue kinds (ADR-0096).
 *
 * Suspension:
 * - memberships gain `version` (1 on every existing row): the optimistic-concurrency version a
 *   suspension is requested against (If-Match).
 * - membership_suspensions: one immutable row per suspension — who was suspended, by which owner,
 *   why and when. Runtime reads it under tenant RLS; only auth.suspend_member writes it.
 * - auth.suspend_member(user, expected version, reason): the only way the runtime changes a
 *   membership's state. It runs as the caller (their verified user and tenant context), takes a
 *   per-tenant transaction lock that serializes every owner membership change, then requires the
 *   caller to still be an active owner, refuses themselves, the service principal, a membership
 *   that is not active and a stale version, and changes the state, the version and the
 *   suspension record together. Tasks, receipts, audit rows and every FK to the membership are
 *   untouched: the person stays attributable, they just stop being an active member.
 * - memberships_last_owner: a trigger refusing any change that leaves a tenant with no active
 *   owner, whatever the path.
 *
 * Push (amends 0045/0058): `staging_invalidated` and `migration_ready` become opt-in kinds (no
 * existing subscription gains them), and a migration delivery names its consumer migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ push kinds
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 7
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready']::text[]);

ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_type_check CHECK (record_type IN
  ('task','change_proposal','access_grant','capability_request','approval_request','deployment',
   'consumer_migration'));
-- Live-release items are about a deployment, a migration item about its consumer migration.
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_verification_record_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration'));

-- ------------------------------------------------------------------ membership suspension
ALTER TABLE memberships ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);

CREATE TABLE membership_suspensions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  suspended_by uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (suspended_by <> user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, suspended_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX membership_suspensions_user_idx
  ON membership_suspensions (tenant_id, user_id, created_at DESC);

CREATE FUNCTION membership_suspension_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a membership suspension record is immutable' USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER membership_suspensions_immutable BEFORE UPDATE OR DELETE ON membership_suspensions
  FOR EACH ROW EXECUTE FUNCTION membership_suspension_immutable();

ALTER TABLE membership_suspensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_suspensions FORCE ROW LEVEL SECURITY;
CREATE POLICY membership_suspensions_runtime ON membership_suspensions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written only inside auth.suspend_member, gated by a transaction-local flag (as invitations).
CREATE POLICY membership_suspensions_definer ON membership_suspensions FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'suspend')
  WITH CHECK (current_setting('app.definer', true) = 'suspend');
CREATE POLICY memberships_suspend ON memberships FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'suspend')
  WITH CHECK (current_setting('app.definer', true) = 'suspend');
REVOKE ALL ON membership_suspensions FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON membership_suspensions TO app_runtime;

-- No path may leave a tenant without an active owner.
CREATE FUNCTION memberships_last_owner() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.role = 'owner' AND OLD.state = 'active'
     AND (NEW.role IS DISTINCT FROM 'owner' OR NEW.state IS DISTINCT FROM 'active')
     AND NOT EXISTS (SELECT 1 FROM public.memberships m
                      WHERE m.tenant_id = OLD.tenant_id AND m.user_id <> OLD.user_id
                        AND m.role = 'owner' AND m.state = 'active') THEN
    RAISE EXCEPTION 'a tenant keeps at least one active owner' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER memberships_last_owner BEFORE UPDATE OF role, state ON memberships
  FOR EACH ROW EXECUTE FUNCTION memberships_last_owner();

/*
 * Outcomes: 'suspended' (with the new version and the suspension id), 'forbidden' (the caller is
 * not, or no longer, an active owner), 'not_found', 'service', 'self', 'not_active', 'stale'.
 */
CREATE FUNCTION auth.suspend_member(p_user uuid, p_expected_version integer, p_reason text)
  RETURNS TABLE (outcome text, version integer, suspension_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := auth.current_user_id();
  v_tenant uuid := auth.current_tenant_id();
  v_me record;
  v_target record;
  v_id uuid;
BEGIN
  IF v_actor IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'verified user and tenant context required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'a reason of 1 to 500 characters is required' USING ERRCODE = 'check_violation';
  END IF;
  -- Every owner membership change in this tenant is ordered behind this lock; what follows reads
  -- what committed before it (READ COMMITTED: each statement takes a fresh snapshot).
  PERFORM pg_advisory_xact_lock(hashtextextended('aicos:memberships:' || v_tenant::text, 0));
  PERFORM set_config('app.definer', 'suspend', true);
  SELECT m.role, m.state INTO v_me FROM public.memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = v_actor;
  IF v_me.role IS DISTINCT FROM 'owner' OR v_me.state IS DISTINCT FROM 'active' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'forbidden'::text, NULL::integer, NULL::uuid;
    RETURN;
  END IF;
  SELECT m.role, m.state, m.version INTO v_target FROM public.memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = p_user FOR UPDATE;
  IF v_target.role IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'not_found'::text, NULL::integer, NULL::uuid;
    RETURN;
  END IF;
  IF v_target.role = 'service' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'service'::text, NULL::integer, NULL::uuid;
    RETURN;
  END IF;
  IF p_user = v_actor THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'self'::text, v_target.version, NULL::uuid;
    RETURN;
  END IF;
  IF v_target.version <> p_expected_version THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'stale'::text, v_target.version, NULL::uuid;
    RETURN;
  END IF;
  IF v_target.state <> 'active' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'not_active'::text, v_target.version, NULL::uuid;
    RETURN;
  END IF;
  UPDATE public.memberships m SET state = 'suspended', version = m.version + 1
   WHERE m.tenant_id = v_tenant AND m.user_id = p_user;
  INSERT INTO public.membership_suspensions (tenant_id, user_id, suspended_by, reason)
  VALUES (v_tenant, p_user, v_actor, btrim(p_reason))
  RETURNING id INTO v_id;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'suspended'::text, v_target.version + 1, v_id;
END $$;
REVOKE ALL ON FUNCTION auth.suspend_member(uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.suspend_member(uuid, integer, text) TO app_runtime;
`.execute(db);
}
