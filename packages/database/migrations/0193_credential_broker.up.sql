/**
 * ADR-0207: a credential broker for scoped REST reads, individually delegated connector
 * credentials (R8) and service-owned AI employees (4a).
 *
 * - `connections.delegation_required`: an owner/admin may require that brokered calls on a
 *   connection use the run sponsor's own delegated credential; with it set there is no fallback to
 *   the connection's shared credential.
 * - `connection_delegations`: a member attaches their own credential reference to a connection.
 *   At most one active delegation per (connection, member). Only revocation changes a row, once.
 * - `agents.service_owner_id`: the accountable human owner of a service-owned AI employee. Its
 *   runs record that owner as `initiated_by`; a suspended owner blocks new runs and brokered calls.
 * - `credential_broker_receipts`: one immutable row per brokered call, performed or denied: the
 *   destination, method, status, sponsor, effective downstream identity, which credential (shared
 *   or delegated) and which credential path (`broker`; `private_host` is reserved for calls a
 *   private host reports, which the platform does not see) was used. Written only by the tenant's
 *   service principal (the broker); readable by owners, admins and auditors.
 *
 * The broker passes the existing `run_effect_fence()` (not redefined here) before every call.
 */
ALTER TABLE connections NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;

ALTER TABLE connections ADD COLUMN delegation_required boolean NOT NULL DEFAULT false;
GRANT UPDATE (delegation_required) ON connections TO app_runtime;

ALTER TABLE agents ADD COLUMN service_owner_id uuid;
ALTER TABLE agents ADD CONSTRAINT agents_service_owner
  FOREIGN KEY (tenant_id, service_owner_id) REFERENCES memberships (tenant_id, user_id) NOT VALID;
GRANT UPDATE (service_owner_id) ON agents TO app_runtime;

CREATE TABLE connection_delegations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  user_id uuid NOT NULL,
  credential_ref text NOT NULL CHECK (credential_ref ~ '^(env|vault):[A-Z][A-Z0-9_]{2,63}$'),
  account_label text CHECK (length(btrim(account_label)) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  revoked_by uuid,
  revoked_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX connection_delegations_active
  ON connection_delegations (tenant_id, connection_id, user_id) WHERE status = 'active';
-- A credential reference backs at most one active delegation: a member cannot attach a reference
-- someone else already delegated (refs name company-scoped secrets, not per-person ones).
CREATE UNIQUE INDEX connection_delegations_reference
  ON connection_delegations (tenant_id, credential_ref) WHERE status = 'active';
CREATE INDEX connection_delegations_connection
  ON connection_delegations (tenant_id, connection_id, created_at);

CREATE TABLE credential_broker_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  tool_seq integer NOT NULL CHECK (tool_seq >= 0),
  operation text NOT NULL CHECK (operation IN ('http.read')),
  method text NOT NULL CHECK (method ~ '^[A-Z]{1,10}$'),
  destination_host text NOT NULL CHECK (length(destination_host) BETWEEN 1 AND 300),
  path text NOT NULL CHECK (length(path) BETWEEN 1 AND 600),
  outcome text NOT NULL CHECK (outcome IN ('performed','failed','denied')),
  status_code integer CHECK (status_code BETWEEN 100 AND 599),
  denial_code text CHECK (denial_code ~ '^[a-z_]{1,64}$'),
  detail text CHECK (length(detail) <= 500),
  credential_path text NOT NULL CHECK (credential_path IN ('broker','private_host')),
  credential_source text NOT NULL CHECK (credential_source IN ('shared','delegated','none')),
  delegation_id uuid,
  sponsor_id uuid,
  sponsor_kind text CHECK (sponsor_kind IN ('run_initiator','mandate_sponsor','service_owner')),
  downstream_identity text CHECK (length(downstream_identity) BETWEEN 1 AND 300),
  response_sha256 text CHECK (response_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  CHECK ((outcome = 'denied') = (denial_code IS NOT NULL)),
  CHECK (outcome <> 'performed' OR status_code IS NOT NULL),
  CHECK ((credential_source = 'delegated') = (delegation_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, delegation_id) REFERENCES connection_delegations (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, sponsor_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX credential_broker_receipts_company
  ON credential_broker_receipts (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX credential_broker_receipts_run ON credential_broker_receipts (tenant_id, run_id);
CREATE TRIGGER credential_broker_receipts_immutable BEFORE UPDATE OR DELETE ON credential_broker_receipts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE connections FORCE ROW LEVEL SECURITY;
ALTER TABLE agents FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

-- A delegation's reference and owner never change; only an active one is revoked, once.
CREATE FUNCTION connection_delegation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'active' OR NEW.status <> 'revoked'
     OR (NEW.tenant_id, NEW.company_id, NEW.connection_id, NEW.user_id, NEW.credential_ref,
         NEW.account_label, NEW.created_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.company_id, OLD.connection_id, OLD.user_id, OLD.credential_ref,
         OLD.account_label, OLD.created_at) THEN
    RAISE EXCEPTION 'a delegation never changes; only an active delegation can be revoked'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION connection_delegation_guard() FROM PUBLIC;
CREATE TRIGGER connection_delegations_guard BEFORE UPDATE ON connection_delegations
  FOR EACH ROW EXECUTE FUNCTION connection_delegation_guard();
CREATE TRIGGER connection_delegations_no_delete BEFORE DELETE ON connection_delegations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE connection_delegations ENABLE ROW LEVEL SECURITY;
ALTER TABLE connection_delegations FORCE ROW LEVEL SECURITY;
ALTER TABLE credential_broker_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE credential_broker_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON connection_delegations, credential_broker_receipts FROM PUBLIC, app_runtime, aicos_worker;

-- A member sees their own delegations; owners, admins, auditors and the broker see all.
CREATE POLICY connection_delegations_read ON connection_delegations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id()
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','auditor','service')));
CREATE POLICY connection_delegations_create ON connection_delegations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND user_id = auth.current_user_id());
CREATE POLICY connection_delegations_revoke ON connection_delegations FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id()
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND revoked_by = auth.current_user_id());
GRANT SELECT ON connection_delegations TO app_runtime;
GRANT INSERT (tenant_id, company_id, connection_id, user_id, credential_ref, account_label)
  ON connection_delegations TO app_runtime;
GRANT UPDATE (status, revoked_by) ON connection_delegations TO app_runtime;

CREATE POLICY credential_broker_receipts_read ON credential_broker_receipts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','auditor','service'));
CREATE POLICY credential_broker_receipts_write ON credential_broker_receipts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service');
GRANT SELECT ON credential_broker_receipts TO app_runtime;
GRANT INSERT (tenant_id, company_id, run_id, connection_id, tool_seq, operation, method,
              destination_host, path, outcome, status_code, denial_code, detail, credential_path,
              credential_source, delegation_id, sponsor_id, sponsor_kind, downstream_identity,
              response_sha256)
  ON credential_broker_receipts TO app_runtime;
