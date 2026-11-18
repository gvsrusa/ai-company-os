import { sql, type Kysely } from 'kysely';

/**
 * Organization invitations (PRD ORG-001 memberships). An owner/admin creates a single-use,
 * expiring invitation for a role; only a SHA-256 hash of the code is stored. The invited person
 * signs in through OIDC and redeems the code, which creates their active membership through a
 * narrow SECURITY DEFINER function (they are not yet a member, so RLS would otherwise deny it).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  role text NOT NULL CHECK (role IN ('admin','member','auditor')),
  code_sha256 text NOT NULL UNIQUE CHECK (code_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  redeemed_by uuid,
  redeemed_at timestamptz,
  revoked_at timestamptz,
  CHECK ((redeemed_by IS NULL) = (redeemed_at IS NULL))
);
CREATE INDEX invitations_tenant_idx ON invitations (tenant_id, created_at DESC);
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY invitations_runtime ON invitations FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON invitations FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON invitations TO app_runtime;

-- Redemption runs as the owner, gated by a transaction-local flag like the webhook functions.
CREATE POLICY invitations_redeem ON invitations FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'invite') WITH CHECK (current_setting('app.definer', true) = 'invite');
CREATE POLICY memberships_invite ON memberships FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'invite') WITH CHECK (current_setting('app.definer', true) = 'invite');

-- Returns the tenant joined, or NULL for an unknown/expired/revoked/used code. Requires app.user_id.
CREATE FUNCTION auth.redeem_invitation(p_code_sha256 text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user uuid := auth.current_user_id();
  v_inv record;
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
  -- Existing members keep their membership; an invitation never changes an existing role.
  INSERT INTO public.memberships (tenant_id, user_id, role, state)
  VALUES (v_inv.tenant_id, v_user, v_inv.role, 'active')
  ON CONFLICT (tenant_id, user_id) DO NOTHING;
  UPDATE public.invitations SET redeemed_by = v_user, redeemed_at = now() WHERE id = v_inv.id;
  PERFORM set_config('app.definer', '', true);
  RETURN v_inv.tenant_id;
END $$;
REVOKE ALL ON FUNCTION auth.redeem_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.redeem_invitation(text) TO app_runtime;
`.execute(db);
}
