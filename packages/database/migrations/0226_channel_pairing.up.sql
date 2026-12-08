/**
 * ADR-0232 addendum (Cowork 20b): review pairing requests, test the provider per operation and
 * return one approved file to the verified requester. Extends 0217.
 *
 * - Commands: a binding may also allow `file` (ask for a file from the chat). A challenge may be
 *   `rejected` (by its person, or by an owner/admin reviewing the pairing queue); owners and admins
 *   read the company's challenges to review them.
 * - `channel_pairing_decisions`: immutable approve / reject / remove receipts, written by triggers in
 *   the same transaction as the binding insert, the challenge rejection or the disconnect.
 * - `channel_provider_tests`: immutable per-operation observations (credential, text send, document
 *   send, image send) pinned to the bot version and identity, with an expiry.
 * - `channel_return_requests`: a `/file` request from a bound chat, pinned to the binding revision,
 *   provider account, sender, conversation and inbound update. One decision: selected or rejected.
 * - `channel_return_selections`: the immutable reviewed selection: exact artifact, digest, MIME,
 *   size, file kind and the approved destination (bot version and identity, binding revision, chat).
 * - `channel_return_attempts`: one keyed delivery attempt per selection. Queued → sending →
 *   delivered (provider message id) / rejected / unknown (never resent), or fenced before any byte
 *   leaves. Unbind and bot replacement fence queued attempts in the same transaction.
 *
 * Retention: receipts (decisions, tests, finished requests and attempts) are content-free and kept
 * 90 days; a request's note is cleared once it is decided.
 */

-- ------------------------------------------------------------------ 0217 extensions
ALTER TABLE channel_binding_challenges DROP CONSTRAINT channel_binding_challenges_commands_check;
ALTER TABLE channel_binding_challenges ADD CONSTRAINT channel_binding_challenges_commands_check
  CHECK (cardinality(commands) BETWEEN 1 AND 3
         AND commands <@ ARRAY['status', 'draft', 'file']::text[]);
ALTER TABLE channel_bindings DROP CONSTRAINT channel_bindings_commands_check;
ALTER TABLE channel_bindings ADD CONSTRAINT channel_bindings_commands_check
  CHECK (cardinality(commands) BETWEEN 1 AND 3
         AND commands <@ ARRAY['status', 'draft', 'file']::text[]);
ALTER TABLE channel_binding_challenges DROP CONSTRAINT channel_binding_challenges_state_check;
ALTER TABLE channel_binding_challenges ADD CONSTRAINT channel_binding_challenges_state_check
  CHECK (state IN ('pending', 'claimed', 'confirmed', 'superseded', 'rejected'));
ALTER TABLE channel_inbound_updates DROP CONSTRAINT channel_inbound_updates_disposition_check;
ALTER TABLE channel_inbound_updates ADD CONSTRAINT channel_inbound_updates_disposition_check
  CHECK (disposition IN (
    'challenge_claimed', 'challenge_invalid', 'status', 'draft', 'help', 'unbound',
    'actor_mismatch', 'not_private', 'stale', 'command_not_allowed', 'person_ineligible',
    'ignored', 'file_request'));
ALTER TABLE channel_outbound_attempts DROP CONSTRAINT channel_outbound_attempts_purpose_check;
ALTER TABLE channel_outbound_attempts ADD CONSTRAINT channel_outbound_attempts_purpose_check
  CHECK (purpose IN ('challenge_reply', 'status', 'draft', 'notice', 'file_request'));

-- Owners and admins review the company's pairing requests: they read them and may reject one.
CREATE POLICY channel_binding_challenges_review ON channel_binding_challenges FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_manager(tenant_id));
CREATE POLICY channel_binding_challenges_reject ON channel_binding_challenges FOR UPDATE
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_manager(tenant_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND channel_manager(tenant_id) AND state = 'rejected');

-- A rejection is final and changes nothing but the state (and drops a pending code).
CREATE FUNCTION channel_challenge_review_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.state = 'rejected' THEN
    RAISE EXCEPTION 'a rejected pairing request is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'rejected' AND (OLD.state NOT IN ('pending', 'claimed')
     OR NEW.code_hash IS NOT NULL
     OR (NEW.external_user_id, NEW.chat_id, NEW.external_display, NEW.claimed_update_id,
         NEW.claimed_at, NEW.confirmed_at)
        IS DISTINCT FROM
        (OLD.external_user_id, OLD.chat_id, OLD.external_display, OLD.claimed_update_id,
         OLD.claimed_at, OLD.confirmed_at)) THEN
    RAISE EXCEPTION 'only an open pairing request is rejected, and only its state changes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION channel_challenge_review_guard() FROM PUBLIC;
CREATE TRIGGER channel_binding_challenges_review_guard BEFORE UPDATE ON channel_binding_challenges
  FOR EACH ROW EXECUTE FUNCTION channel_challenge_review_guard();

-- ------------------------------------------------------------------ pairing decisions
CREATE TABLE channel_pairing_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  challenge_id uuid NOT NULL,
  binding_id uuid,
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected', 'removed')),
  external_user_id bigint,
  chat_id bigint,
  binding_revision integer CHECK (binding_revision > 0),
  decided_by uuid NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, challenge_id, decision),
  CHECK ((decision = 'rejected') = (binding_id IS NULL)),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, challenge_id)
    REFERENCES channel_binding_challenges (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX channel_pairing_decisions_company
  ON channel_pairing_decisions (tenant_id, company_id, decided_at DESC);
CREATE TRIGGER channel_pairing_decisions_immutable BEFORE UPDATE ON channel_pairing_decisions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE FUNCTION channel_pairing_record() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'channel_bindings' THEN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO channel_pairing_decisions (tenant_id, company_id, bot_id, challenge_id, binding_id,
          decision, external_user_id, chat_id, binding_revision, decided_by)
        VALUES (NEW.tenant_id, NEW.company_id, NEW.bot_id, NEW.challenge_id, NEW.id, 'approved',
          NEW.external_user_id, NEW.chat_id, NEW.revision, auth.current_user_id());
    ELSIF OLD.status = 'active' AND NEW.status = 'disconnected' THEN
      INSERT INTO channel_pairing_decisions (tenant_id, company_id, bot_id, challenge_id, binding_id,
          decision, external_user_id, chat_id, binding_revision, decided_by)
        VALUES (NEW.tenant_id, NEW.company_id, NEW.bot_id, NEW.challenge_id, NEW.id, 'removed',
          NEW.external_user_id, NEW.chat_id, NEW.revision, NEW.disconnected_by);
      -- Unbind fences every queued file return of this binding in the same transaction.
      UPDATE channel_return_attempts SET state = 'fenced', reason = 'binding_disconnected',
          finished_at = now()
        WHERE binding_id = NEW.id AND state = 'queued';
      UPDATE channel_return_attempts SET in_flight_at_disconnect = true
        WHERE binding_id = NEW.id AND state = 'sending';
    END IF;
  ELSIF OLD.state IS DISTINCT FROM 'rejected' AND NEW.state = 'rejected' THEN
    INSERT INTO channel_pairing_decisions (tenant_id, company_id, bot_id, challenge_id, decision,
        external_user_id, chat_id, decided_by)
      VALUES (NEW.tenant_id, NEW.company_id, NEW.bot_id, NEW.id, 'rejected', NEW.external_user_id,
        NEW.chat_id, auth.current_user_id());
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION channel_pairing_record() FROM PUBLIC;
CREATE TRIGGER channel_bindings_pairing_record AFTER INSERT OR UPDATE ON channel_bindings
  FOR EACH ROW EXECUTE FUNCTION channel_pairing_record();
CREATE TRIGGER channel_binding_challenges_pairing_record AFTER UPDATE ON channel_binding_challenges
  FOR EACH ROW EXECUTE FUNCTION channel_pairing_record();

-- ------------------------------------------------------------------ provider tests
CREATE TABLE channel_provider_tests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  bot_version integer NOT NULL CHECK (bot_version > 0),
  bot_user_id bigint CHECK (bot_user_id > 0),
  operation text NOT NULL
    CHECK (operation IN ('credential', 'text_send', 'document_send', 'image_send')),
  binding_id uuid,
  binding_revision integer CHECK (binding_revision > 0),
  chat_id bigint,
  outcome text NOT NULL
    CHECK (outcome IN ('passed', 'failed', 'unavailable', 'rate_limited', 'unknown')),
  reason text CHECK (reason ~ '^[a-z_]{1,64}$'),
  provider_status integer,
  provider_message_id bigint,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  tested_by uuid NOT NULL,
  UNIQUE (tenant_id, id),
  CHECK (expires_at > observed_at),
  CHECK ((operation = 'credential') = (binding_id IS NULL)),
  CHECK ((binding_id IS NULL) = (chat_id IS NULL) AND (binding_id IS NULL) = (binding_revision IS NULL)),
  -- A send passes only with the provider's message id; a credential test only with the bot id.
  CHECK (outcome <> 'passed' OR (operation = 'credential' AND bot_user_id IS NOT NULL)
         OR (operation <> 'credential' AND provider_message_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, tested_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX channel_provider_tests_latest
  ON channel_provider_tests (tenant_id, bot_id, operation, observed_at DESC);
CREATE TRIGGER channel_provider_tests_immutable BEFORE UPDATE ON channel_provider_tests
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ file return requests
CREATE TABLE channel_return_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  binding_revision integer NOT NULL CHECK (binding_revision > 0),
  user_id uuid NOT NULL,
  external_user_id bigint NOT NULL CHECK (external_user_id > 0),
  chat_id bigint NOT NULL,
  update_id bigint NOT NULL CHECK (update_id >= 0),
  message_id bigint NOT NULL,
  note text CHECK (char_length(note) BETWEEN 1 AND 500),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'selected', 'rejected')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  expires_at timestamptz NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, bot_id, update_id),
  CHECK ((state = 'pending') = (decided_at IS NULL)),
  CHECK ((decided_at IS NULL) = (decided_by IS NULL)),
  CHECK (state = 'pending' OR note IS NULL),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX channel_return_requests_company
  ON channel_return_requests (tenant_id, company_id, created_at DESC);

CREATE FUNCTION channel_return_request_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Written while the ingress acts as the bound person, from that binding's own conversation.
    IF NEW.user_id IS DISTINCT FROM auth.current_user_id() OR NEW.state <> 'pending'
       OR NEW.version <> 1 OR NOT EXISTS (
         SELECT 1 FROM channel_bindings b
          WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.binding_id AND b.status = 'active'
            AND b.company_id = NEW.company_id AND b.bot_id = NEW.bot_id
            AND b.project_id = NEW.project_id AND b.user_id = NEW.user_id
            AND b.revision = NEW.binding_revision AND b.chat_id = NEW.chat_id
            AND b.external_user_id = NEW.external_user_id AND 'file' = ANY (b.commands)) THEN
      RAISE EXCEPTION 'a file request comes from an active binding that allows it'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state <> 'pending' OR NEW.state NOT IN ('selected', 'rejected')
     OR NEW.version <> OLD.version + 1 OR NEW.decided_by IS DISTINCT FROM auth.current_user_id()
     OR (NEW.state = 'selected' AND OLD.expires_at <= now())
     OR (NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.bot_id, NEW.binding_id,
         NEW.binding_revision, NEW.user_id, NEW.external_user_id, NEW.chat_id, NEW.update_id,
         NEW.message_id, NEW.expires_at, NEW.created_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.bot_id, OLD.binding_id,
         OLD.binding_revision, OLD.user_id, OLD.external_user_id, OLD.chat_id, OLD.update_id,
         OLD.message_id, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a file request is decided once, by its reviewer, before it expires'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION channel_return_request_check() FROM PUBLIC;
CREATE TRIGGER channel_return_requests_check BEFORE INSERT OR UPDATE ON channel_return_requests
  FOR EACH ROW EXECUTE FUNCTION channel_return_request_check();

-- ------------------------------------------------------------------ reviewed selections
CREATE TABLE channel_return_selections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  request_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  bot_version integer NOT NULL CHECK (bot_version > 0),
  bot_user_id bigint NOT NULL CHECK (bot_user_id > 0),
  binding_id uuid NOT NULL,
  binding_revision integer NOT NULL CHECK (binding_revision > 0),
  chat_id bigint NOT NULL,
  external_user_id bigint NOT NULL CHECK (external_user_id > 0),
  source_kind text NOT NULL DEFAULT 'artifact' CHECK (source_kind = 'artifact'),
  artifact_id uuid NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  mime text NOT NULL
    CHECK (mime IN ('image/png', 'text/plain; charset=utf-8', 'text/csv; charset=utf-8')),
  file_kind text NOT NULL CHECK (file_kind IN ('document', 'image')),
  file_name text NOT NULL CHECK (file_name ~ '^[A-Za-z0-9._-]{1,80}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  reviewed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, request_id),
  CHECK ((file_kind = 'image') = (mime = 'image/png')),
  FOREIGN KEY (tenant_id, company_id, request_id)
    REFERENCES channel_return_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, artifact_id) REFERENCES artifacts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, reviewed_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER channel_return_selections_immutable BEFORE UPDATE ON channel_return_selections
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A selection pins what the reviewer saw: the request's own destination, the binding at its
-- revision, the verified bot at its version and identity, and the artifact's recorded bytes.
CREATE FUNCTION channel_return_selection_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.reviewed_by IS DISTINCT FROM auth.current_user_id() OR NOT EXISTS (
       SELECT 1 FROM channel_return_requests r
         JOIN channel_bindings b ON b.tenant_id = r.tenant_id AND b.id = r.binding_id
         JOIN channel_telegram_bots t ON t.tenant_id = r.tenant_id AND t.id = r.bot_id
         JOIN artifacts a ON a.tenant_id = r.tenant_id AND a.id = NEW.artifact_id
        WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.request_id AND r.state = 'pending'
          AND r.expires_at > now() AND r.company_id = NEW.company_id
          AND r.bot_id = NEW.bot_id AND r.binding_id = NEW.binding_id
          AND r.binding_revision = NEW.binding_revision AND r.chat_id = NEW.chat_id
          AND r.external_user_id = NEW.external_user_id
          AND b.status = 'active' AND b.revision = NEW.binding_revision
          AND t.status = 'verified' AND t.version = NEW.bot_version
          AND t.bot_user_id = NEW.bot_user_id
          AND a.company_id = NEW.company_id AND a.kind <> 'data_export'
          AND a.sha256 = NEW.sha256 AND a.size_bytes = NEW.size_bytes
          AND a.content_type = NEW.mime) THEN
    RAISE EXCEPTION 'a return selection pins an open request, its current destination and source'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION channel_return_selection_check() FROM PUBLIC;
CREATE TRIGGER channel_return_selections_check BEFORE INSERT ON channel_return_selections
  FOR EACH ROW EXECUTE FUNCTION channel_return_selection_check();

-- ------------------------------------------------------------------ keyed delivery attempts
CREATE TABLE channel_return_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  request_id uuid NOT NULL,
  selection_id uuid NOT NULL,
  chat_id bigint NOT NULL,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'sending', 'delivered', 'rejected', 'unknown', 'fenced')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  not_before timestamptz,
  provider_message_id bigint,
  provider_status integer,
  reason text CHECK (reason ~ '^[a-z_]{1,64}$'),
  in_flight_at_disconnect boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claimed_at timestamptz,
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  -- The key: one delivery attempt per reviewed selection, so a retried confirmation never sends twice.
  UNIQUE (tenant_id, selection_id),
  CHECK ((state IN ('delivered', 'rejected', 'unknown', 'fenced')) = (finished_at IS NOT NULL)),
  CHECK ((state = 'delivered') = (provider_message_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, request_id)
    REFERENCES channel_return_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, selection_id)
    REFERENCES channel_return_selections (tenant_id, company_id, id)
);
CREATE INDEX channel_return_attempts_due ON channel_return_attempts (bot_id, created_at)
  WHERE state IN ('queued', 'sending');

CREATE FUNCTION channel_return_attempt_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'queued' OR NOT EXISTS (
         SELECT 1 FROM channel_return_selections s
          WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.selection_id
            AND s.request_id = NEW.request_id AND s.binding_id = NEW.binding_id
            AND s.bot_id = NEW.bot_id AND s.chat_id = NEW.chat_id
            AND s.company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'a return attempt delivers its own selection to its pinned chat'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'a finished delivery attempt is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.bot_id, NEW.binding_id, NEW.request_id,
      NEW.selection_id, NEW.chat_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.bot_id, OLD.binding_id, OLD.request_id,
      OLD.selection_id, OLD.chat_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a delivery attempt keeps its destination' USING ERRCODE = 'check_violation';
  END IF;
  -- A claimed send records its outcome; it returns to the queue only when nothing can have been
  -- delivered (429 or no connection), and it is never fenced.
  IF OLD.state = 'sending' AND (NEW.state = 'fenced' OR (NEW.state = 'queued'
     AND NEW.reason IS DISTINCT FROM 'rate_limited'
     AND NEW.reason IS DISTINCT FROM 'provider_unreachable')) THEN
    RAISE EXCEPTION 'a claimed send is never re-queued or fenced: its outcome is recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION channel_return_attempt_guard() FROM PUBLIC;
CREATE TRIGGER channel_return_attempts_guard BEFORE INSERT OR UPDATE ON channel_return_attempts
  FOR EACH ROW EXECUTE FUNCTION channel_return_attempt_guard();

-- Replacing the bot's credentials (a new version) fences file returns approved for the old one.
CREATE FUNCTION channel_return_bot_fence() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE channel_return_attempts SET state = 'fenced', reason = 'bot_replaced', finished_at = now()
   WHERE bot_id = NEW.id AND state = 'queued';
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION channel_return_bot_fence() FROM PUBLIC;
CREATE TRIGGER channel_telegram_bots_return_fence AFTER UPDATE ON channel_telegram_bots
  FOR EACH ROW WHEN (OLD.version IS DISTINCT FROM NEW.version)
  EXECUTE FUNCTION channel_return_bot_fence();

-- ------------------------------------------------------------------ RLS
ALTER TABLE channel_pairing_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_pairing_decisions FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_provider_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_provider_tests FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_return_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_return_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_return_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_return_selections FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_return_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_return_attempts FORCE ROW LEVEL SECURITY;

-- Decisions: owners/admins and the person whose request it was; written by whoever decided.
CREATE POLICY channel_pairing_decisions_read ON channel_pairing_decisions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (channel_manager(tenant_id)
              OR EXISTS (SELECT 1 FROM channel_binding_challenges c
                          WHERE c.tenant_id = channel_pairing_decisions.tenant_id
                            AND c.id = channel_pairing_decisions.challenge_id
                            AND c.user_id = auth.current_user_id())));
CREATE POLICY channel_pairing_decisions_insert ON channel_pairing_decisions FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND decided_by = auth.current_user_id());
CREATE POLICY channel_pairing_decisions_purge ON channel_pairing_decisions FOR DELETE
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_service(tenant_id) AND decided_at < now() - interval '90 days');

-- Provider tests: owners/admins see all; a person sees the sends tested on their own binding.
CREATE POLICY channel_provider_tests_read ON channel_provider_tests FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (channel_manager(tenant_id) OR tested_by = auth.current_user_id()
              OR operation = 'credential'));
CREATE POLICY channel_provider_tests_insert ON channel_provider_tests FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND tested_by = auth.current_user_id()
              AND ((operation = 'credential' AND channel_manager(tenant_id))
                   OR EXISTS (SELECT 1 FROM channel_bindings b
                               WHERE b.tenant_id = channel_provider_tests.tenant_id
                                 AND b.id = channel_provider_tests.binding_id
                                 AND b.user_id = auth.current_user_id()
                                 AND b.status = 'active'
                                 AND b.chat_id = channel_provider_tests.chat_id
                                 AND b.revision = channel_provider_tests.binding_revision)));
CREATE POLICY channel_provider_tests_purge ON channel_provider_tests FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_service(tenant_id) AND observed_at < now() - interval '90 days');

-- Requests, selections and attempts: the bound person and owners/admins (the service included).
CREATE POLICY channel_return_requests_read ON channel_return_requests FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR channel_manager(tenant_id)));
CREATE POLICY channel_return_requests_insert ON channel_return_requests FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
CREATE POLICY channel_return_requests_update ON channel_return_requests FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR channel_manager(tenant_id)))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (user_id = auth.current_user_id() OR channel_manager(tenant_id)));
CREATE POLICY channel_return_requests_purge ON channel_return_requests FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_service(tenant_id) AND state <> 'pending'
         AND decided_at < now() - interval '90 days');

CREATE POLICY channel_return_selections_read ON channel_return_selections FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (channel_manager(tenant_id)
              OR EXISTS (SELECT 1 FROM channel_bindings b
                          WHERE b.tenant_id = channel_return_selections.tenant_id
                            AND b.id = channel_return_selections.binding_id
                            AND b.user_id = auth.current_user_id())));
CREATE POLICY channel_return_selections_insert ON channel_return_selections FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND reviewed_by = auth.current_user_id()
              AND (channel_manager(tenant_id)
                   OR EXISTS (SELECT 1 FROM channel_bindings b
                               WHERE b.tenant_id = channel_return_selections.tenant_id
                                 AND b.id = channel_return_selections.binding_id
                                 AND b.user_id = auth.current_user_id())));
CREATE POLICY channel_return_selections_purge ON channel_return_selections FOR DELETE
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_service(tenant_id) AND created_at < now() - interval '90 days');

CREATE POLICY channel_return_attempts_read ON channel_return_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (channel_manager(tenant_id)
              OR EXISTS (SELECT 1 FROM channel_bindings b
                          WHERE b.tenant_id = channel_return_attempts.tenant_id
                            AND b.id = channel_return_attempts.binding_id
                            AND b.user_id = auth.current_user_id())));
CREATE POLICY channel_return_attempts_insert ON channel_return_attempts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM channel_return_selections s
                           WHERE s.tenant_id = channel_return_attempts.tenant_id
                             AND s.id = channel_return_attempts.selection_id
                             AND s.reviewed_by = auth.current_user_id()));
CREATE POLICY channel_return_attempts_update ON channel_return_attempts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (channel_manager(tenant_id)
              OR EXISTS (SELECT 1 FROM channel_bindings b
                          WHERE b.tenant_id = channel_return_attempts.tenant_id
                            AND b.id = channel_return_attempts.binding_id
                            AND b.user_id = auth.current_user_id())))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY channel_return_attempts_purge ON channel_return_attempts FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_service(tenant_id) AND finished_at < now() - interval '90 days');

REVOKE ALL ON channel_pairing_decisions, channel_provider_tests, channel_return_requests,
  channel_return_selections, channel_return_attempts FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, bot_id, challenge_id, binding_id, decision, external_user_id,
          chat_id, binding_revision, decided_by)
  ON channel_pairing_decisions TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, bot_id, bot_version, bot_user_id, operation, binding_id,
          binding_revision, chat_id, outcome, reason, provider_status, provider_message_id,
          expires_at, tested_by)
  ON channel_provider_tests TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, project_id, bot_id, binding_id, binding_revision, user_id,
          external_user_id, chat_id, update_id, message_id, note, expires_at),
  UPDATE (note, state, version, decided_by, decided_at)
  ON channel_return_requests TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, request_id, bot_id, bot_version, bot_user_id, binding_id,
          binding_revision, chat_id, external_user_id, artifact_id, sha256, mime, file_kind,
          file_name, size_bytes, reviewed_by)
  ON channel_return_selections TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, bot_id, binding_id, request_id, selection_id, chat_id),
  UPDATE (state, attempt_count, not_before, provider_message_id, provider_status, reason,
          in_flight_at_disconnect, claimed_at, finished_at)
  ON channel_return_attempts TO app_runtime;
