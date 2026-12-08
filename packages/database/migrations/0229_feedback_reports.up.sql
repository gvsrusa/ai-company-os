/**
 * ADR-0239 (Cowork 27): reviewed diagnostic disclosure. A person reviews exactly what a support
 * report will send, to which company support destination, and confirms that payload once.
 *
 * - `feedback_destinations`: one operator-configured support intake per company (owners and
 *   admins). Credentials stay in the scoped secret store: the row holds references only. Every
 *   change is a new `revision`; a review bound to an older revision is stale. The intake adapter
 *   is not yet qualified: delivery runs only against a loopback stand-in where loopback
 *   integration targets are allowed, so any other destination is stored but never reached.
 * - `feedback_reports`: a person's own report (person and company scoped; nobody else reads it).
 *   Diagnostics and the description are stored only after server-side redaction; the removed
 *   values are never stored, only which key was removed and why. Any change to the payload bumps
 *   `revision` and clears the review. `reviewed_*` binds the payload digest the person saw to the
 *   report revision and destination revision. Once delivered or discarded, the content is wiped
 *   and the row is a content-free receipt.
 * - `feedback_screenshots`: the exact image bytes to send (at most one per report). Replacing,
 *   removing, discarding or delivering deletes the bytes in the same transaction.
 * - `feedback_delivery_attempts`: one claimed attempt per confirmation. The attempt id is the
 *   idempotency key sent to the intake. It is claimed (`sending`) and committed before any byte
 *   leaves, and keeps the exact payload until it finishes. `delivered` requires the intake's
 *   authenticated acceptance ID; an ambiguous outcome stays `unknown` and is reconciled by the
 *   same key. At most one open or delivered attempt per report.
 */
-- plpgsql: a SQL-language body would be rewritten under the migration's row_security = off.
CREATE FUNCTION feedback_manager(t uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN RETURN coalesce(auth.membership_role(t) IN ('owner', 'admin'), false); END $$;
REVOKE ALL ON FUNCTION feedback_manager(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feedback_manager(uuid) TO app_runtime;

CREATE FUNCTION feedback_reporter(t uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN RETURN coalesce(auth.membership_role(t) IN ('owner', 'admin', 'member'), false); END $$;
REVOKE ALL ON FUNCTION feedback_reporter(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feedback_reporter(uuid) TO app_runtime;

CREATE FUNCTION feedback_service(t uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN RETURN coalesce(auth.membership_role(t) = 'service', false); END $$;
REVOKE ALL ON FUNCTION feedback_service(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feedback_service(uuid) TO app_runtime;

CREATE TABLE feedback_destinations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
  intake_url text NOT NULL CHECK (intake_url ~ '^https?://[^[:space:]?#@]+$' AND length(intake_url) <= 500),
  token_ref text NOT NULL CHECK (token_ref ~ '^(vault|env):[A-Za-z0-9_.-]{1,128}$'),
  acceptance_key_ref text NOT NULL
    CHECK (acceptance_key_ref ~ '^(vault|env):[A-Za-z0-9_.-]{1,128}$'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id),
  CHECK (token_ref <> acceptance_key_ref),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE feedback_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  user_id uuid NOT NULL,
  module text NOT NULL CHECK (module IN ('cowork', 'tasks', 'runs', 'approvals', 'knowledge',
    'integrations', 'channels', 'settings', 'other')),
  description text CHECK (char_length(description) BETWEEN 1 AND 4000),
  contact text CHECK (char_length(contact) BETWEEN 1 AND 254),
  diagnostics jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(diagnostics) = 'array' AND jsonb_array_length(diagnostics) <= 10),
  redactions jsonb NOT NULL DEFAULT '{"removed":[],"descriptionRedactions":0}'::jsonb
    CHECK (jsonb_typeof(redactions) = 'object'),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted', 'delivered', 'discarded')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  reviewed_revision integer,
  reviewed_digest text CHECK (reviewed_digest ~ '^sha256:[0-9a-f]{64}$'),
  reviewed_destination_id uuid,
  reviewed_destination_revision integer,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, id, user_id),
  -- Draft and submitted reports keep their content; delivered and discarded ones are receipts.
  CHECK ((status IN ('draft', 'submitted')) = (description IS NOT NULL)),
  CHECK (status IN ('draft', 'submitted')
         OR (contact IS NULL AND diagnostics = '[]'::jsonb)),
  CHECK ((status IN ('delivered', 'discarded')) = (finished_at IS NOT NULL)),
  CHECK ((reviewed_revision IS NULL) = (reviewed_digest IS NULL)
         AND (reviewed_revision IS NULL) = (reviewed_destination_id IS NULL)
         AND (reviewed_revision IS NULL) = (reviewed_destination_revision IS NULL)
         AND (reviewed_revision IS NULL) = (reviewed_at IS NULL)),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, reviewed_destination_id)
    REFERENCES feedback_destinations (tenant_id, company_id, id)
);
CREATE INDEX feedback_reports_person
  ON feedback_reports (tenant_id, company_id, user_id, updated_at DESC);

-- The payload changes only in a draft, always as a new revision with no review; a submitted
-- report changes only by its attempt finishing; a delivered or discarded report is final.
CREATE FUNCTION feedback_report_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.user_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.user_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a report keeps its owner and company' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('delivered', 'discarded') THEN
    RAISE EXCEPTION 'a delivered or discarded report is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IN ('delivered', 'discarded') THEN
    IF NOT (OLD.status = 'submitted' AND NEW.status = 'delivered'
            OR OLD.status = 'draft' AND NEW.status = 'discarded') THEN
      RAISE EXCEPTION 'only a submitted report is delivered and only a draft is discarded'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.module, NEW.description, NEW.contact, NEW.diagnostics, NEW.redactions)
     IS DISTINCT FROM (OLD.module, OLD.description, OLD.contact, OLD.diagnostics, OLD.redactions)
     OR NEW.revision <> OLD.revision THEN
    IF OLD.status <> 'draft' OR NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'a submitted report is not edited' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.revision <> OLD.revision + 1 OR NEW.reviewed_revision IS NOT NULL THEN
      RAISE EXCEPTION 'an edited report is a new revision that needs a fresh review'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.status = 'submitted' AND OLD.status = 'draft'
     AND (NEW.reviewed_revision IS DISTINCT FROM NEW.revision) THEN
    RAISE EXCEPTION 'only a reviewed revision is submitted' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION feedback_report_guard() FROM PUBLIC;
CREATE TRIGGER feedback_reports_guard BEFORE UPDATE ON feedback_reports
  FOR EACH ROW EXECUTE FUNCTION feedback_report_guard();

CREATE TABLE feedback_screenshots (
  tenant_id uuid NOT NULL,
  report_id uuid NOT NULL,
  user_id uuid NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 524288),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, report_id),
  CHECK (octet_length(bytes) = byte_size),
  FOREIGN KEY (tenant_id, report_id, user_id)
    REFERENCES feedback_reports (tenant_id, id, user_id) ON DELETE CASCADE
);
CREATE TRIGGER feedback_screenshots_immutable BEFORE UPDATE ON feedback_screenshots
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE feedback_delivery_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  report_id uuid NOT NULL,
  user_id uuid NOT NULL,
  client_key_hash text NOT NULL CHECK (client_key_hash ~ '^[0-9a-f]{64}$'),
  destination_id uuid NOT NULL,
  destination_revision integer NOT NULL CHECK (destination_revision > 0),
  report_revision integer NOT NULL CHECK (report_revision > 0),
  payload bytea,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^sha256:[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'sending'
    CHECK (state IN ('sending', 'delivered', 'rejected', 'unknown', 'not_sent')),
  reason text CHECK (reason ~ '^[a-z_]{1,64}$'),
  provider_status integer CHECK (provider_status BETWEEN 100 AND 599),
  acceptance_id text CHECK (acceptance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  boot_id text NOT NULL CHECK (boot_id ~ '^[0-9a-f]{32}$'),
  send_count integer NOT NULL DEFAULT 1 CHECK (send_count BETWEEN 1 AND 20),
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_checked_at timestamptz,
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, user_id, client_key_hash),
  CHECK ((state = 'delivered') = (acceptance_id IS NOT NULL)),
  CHECK ((state IN ('delivered', 'rejected', 'not_sent')) = (finished_at IS NOT NULL)),
  -- A finished attempt is a content-free receipt; an open one keeps the exact reviewed bytes.
  CHECK ((finished_at IS NULL) = (payload IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, report_id) REFERENCES feedback_reports (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, report_id, user_id) REFERENCES feedback_reports (tenant_id, id, user_id),
  FOREIGN KEY (tenant_id, company_id, destination_id)
    REFERENCES feedback_destinations (tenant_id, company_id, id)
);
CREATE UNIQUE INDEX feedback_attempts_one_open ON feedback_delivery_attempts (tenant_id, report_id)
  WHERE state IN ('sending', 'unknown', 'delivered');
-- One remote acceptance ID names one report at a destination.
CREATE UNIQUE INDEX feedback_attempts_acceptance
  ON feedback_delivery_attempts (tenant_id, destination_id, acceptance_id)
  WHERE acceptance_id IS NOT NULL;
CREATE INDEX feedback_attempts_report
  ON feedback_delivery_attempts (tenant_id, report_id, claimed_at DESC);

-- An attempt keeps its binding (report revision, digest, destination revision, key); it records
-- each outcome once, and a finished attempt is immutable.
CREATE FUNCTION feedback_attempt_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'a finished delivery attempt is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.report_id, NEW.user_id, NEW.client_key_hash,
      NEW.destination_id, NEW.destination_revision, NEW.report_revision, NEW.payload_digest)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.report_id, OLD.user_id, OLD.client_key_hash,
      OLD.destination_id, OLD.destination_revision, OLD.report_revision, OLD.payload_digest) THEN
    RAISE EXCEPTION 'a delivery attempt keeps its reviewed binding' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.payload IS NOT NULL AND NEW.payload IS DISTINCT FROM OLD.payload THEN
    RAISE EXCEPTION 'a delivery attempt sends only the reviewed bytes' USING ERRCODE = 'check_violation';
  END IF;
  -- Nothing was sent only when no connection was made, and a resend uses the same key.
  IF NEW.state = 'not_sent' AND OLD.state <> 'sending' THEN
    RAISE EXCEPTION 'an attempt that may have arrived is reconciled, not dropped'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'sending' AND OLD.state = 'sending' AND NEW.send_count = OLD.send_count
     AND NEW.boot_id = OLD.boot_id THEN
    RAISE EXCEPTION 'an attempt is claimed once per send' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION feedback_attempt_guard() FROM PUBLIC;
CREATE TRIGGER feedback_delivery_attempts_guard BEFORE UPDATE ON feedback_delivery_attempts
  FOR EACH ROW EXECUTE FUNCTION feedback_attempt_guard();

ALTER TABLE feedback_destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback_destinations FORCE ROW LEVEL SECURITY;
ALTER TABLE feedback_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE feedback_screenshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback_screenshots FORCE ROW LEVEL SECURITY;
ALTER TABLE feedback_delivery_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback_delivery_attempts FORCE ROW LEVEL SECURITY;

-- Every member sees which destination reports go to; owners and admins configure it.
CREATE POLICY feedback_destinations_read ON feedback_destinations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY feedback_destinations_insert ON feedback_destinations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND feedback_manager(tenant_id) AND created_by = auth.current_user_id()
              AND updated_by = auth.current_user_id());
CREATE POLICY feedback_destinations_update ON feedback_destinations FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND feedback_manager(tenant_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND feedback_manager(tenant_id) AND updated_by = auth.current_user_id());

-- A report, its screenshot and its attempts are the reporting person's own. The tenant's service
-- principal records an attempt's outcome after the request returns (the person may have lost
-- access meanwhile; the outcome still has to be recorded).
CREATE POLICY feedback_reports_read ON feedback_reports FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR feedback_service(tenant_id)));
CREATE POLICY feedback_reports_insert ON feedback_reports FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id() AND feedback_reporter(tenant_id));
CREATE POLICY feedback_reports_update ON feedback_reports FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND ((user_id = auth.current_user_id() AND feedback_reporter(tenant_id))
              OR feedback_service(tenant_id)))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND ((user_id = auth.current_user_id() AND feedback_reporter(tenant_id))
                   OR feedback_service(tenant_id)));

CREATE POLICY feedback_screenshots_read ON feedback_screenshots FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR feedback_service(tenant_id)));
CREATE POLICY feedback_screenshots_insert ON feedback_screenshots FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id() AND feedback_reporter(tenant_id));
CREATE POLICY feedback_screenshots_delete ON feedback_screenshots FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND ((user_id = auth.current_user_id() AND feedback_reporter(tenant_id))
              OR feedback_service(tenant_id)));

CREATE POLICY feedback_attempts_read ON feedback_delivery_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR feedback_service(tenant_id)));
CREATE POLICY feedback_attempts_insert ON feedback_delivery_attempts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id() AND feedback_reporter(tenant_id));
CREATE POLICY feedback_attempts_update ON feedback_delivery_attempts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND ((user_id = auth.current_user_id() AND feedback_reporter(tenant_id))
              OR feedback_service(tenant_id)))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND ((user_id = auth.current_user_id() AND feedback_reporter(tenant_id))
                   OR feedback_service(tenant_id)));

REVOKE ALL ON feedback_destinations, feedback_reports, feedback_screenshots,
  feedback_delivery_attempts FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, label, intake_url, token_ref, acceptance_key_ref, created_by,
          updated_by),
  UPDATE (label, intake_url, token_ref, acceptance_key_ref, revision, updated_by, updated_at)
  ON feedback_destinations TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, user_id, module, description, contact, diagnostics, redactions),
  UPDATE (module, description, contact, diagnostics, redactions, status, revision,
          reviewed_revision, reviewed_digest, reviewed_destination_id,
          reviewed_destination_revision, reviewed_at, updated_at, finished_at)
  ON feedback_reports TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, report_id, user_id, content_type, byte_size, sha256, bytes)
  ON feedback_screenshots TO app_runtime;
GRANT SELECT,
  INSERT (id, tenant_id, company_id, report_id, user_id, client_key_hash, destination_id,
          destination_revision, report_revision, payload, payload_digest, boot_id),
  UPDATE (payload, state, reason, provider_status, acceptance_id, boot_id, send_count,
          claimed_at, last_checked_at, finished_at)
  ON feedback_delivery_attempts TO app_runtime;
