import { sql, type Kysely } from 'kysely';

/**
 * ADR-0154: an invitation is redeemed only by someone who joins (no membership in the tenant
 * yet) or is already an active member there. A person whose membership exists but is not active
 * (suspended, or the unused `invited` state) gets the same NULL as an unknown, expired, revoked
 * or used code, and the invitation stays open for an eligible person: `redeemed_by` and
 * `redeemed_at` are never set for them.
 *
 * Ordering inside auth.redeem_invitation, all in the caller's transaction:
 *   1. the invitation row FOR UPDATE (as before), so a revocation and a redemption of one code
 *      are ordered by that row lock (revocation updates it only while still open);
 *   2. the tenant's membership-change advisory lock (the one auth.suspend_member and
 *      auth.reinstate_member take first), then the caller's membership row FOR UPDATE, so a
 *      suspension or reinstatement of this person is ordered before or after the decision,
 *      never in the middle of it;
 *   3. the eligibility decision, then the membership insert (a new person) and the redemption.
 * A concurrent insert of the same membership (another invitation redeemed at the same moment)
 * is waited for by ON CONFLICT and re-read under its row lock before deciding.
 *
 * Replaces the function body only (same signature, owner and grants); no table changes, so it
 * succeeds on any data.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE OR REPLACE FUNCTION auth.redeem_invitation(p_code_sha256 text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user uuid := auth.current_user_id();
  v_inv record;
  v_state text;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'verified user context required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('app.definer', 'invite', true);
  SELECT * INTO v_inv FROM public.invitations
   WHERE code_sha256 = p_code_sha256 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
   FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('aicos:memberships:' || v_inv.tenant_id::text, 0));
  SELECT m.state INTO v_state FROM public.memberships m
   WHERE m.tenant_id = v_inv.tenant_id AND m.user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.memberships (tenant_id, user_id, role, state)
    VALUES (v_inv.tenant_id, v_user, v_inv.role, 'active')
    ON CONFLICT (tenant_id, user_id) DO NOTHING;
    IF NOT FOUND THEN
      SELECT m.state INTO v_state FROM public.memberships m
       WHERE m.tenant_id = v_inv.tenant_id AND m.user_id = v_user FOR UPDATE;
    ELSE
      v_state := 'active';
    END IF;
  END IF;
  -- Existing active members keep their role; an invitation never changes it. Anyone else with a
  -- membership here cannot use the code, which stays open.
  IF v_state IS DISTINCT FROM 'active' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN NULL;
  END IF;
  UPDATE public.invitations SET redeemed_by = v_user, redeemed_at = now() WHERE id = v_inv.id;
  PERFORM set_config('app.definer', '', true);
  RETURN v_inv.tenant_id;
END $$;
`.execute(db);
}
