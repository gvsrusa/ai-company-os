/**
 * ADR-0232 (Cowork 20): external identity and command authority for one remote channel
 * (Telegram), bound to one verified person, conversation, company, project and command scope.
 *
 * - `channel_telegram_bots`: one bot per company. Credentials stay in the scoped secret store:
 *   the row holds only references (`vault:` / `env:`). `endpoint_id` is the opaque webhook path;
 *   `auth.telegram_endpoint_target` is the only unauthenticated read (flag-gated definer). A bot
 *   is `verified` once the adapter read its identity (getMe); the live adapter is not yet
 *   qualified, so a deployment without a qualified adapter keeps every bot `unverified`.
 * - `channel_binding_challenges`: one-use chat binding challenges a signed-in person starts in
 *   web. Only the SHA-256 of the code is stored; the code itself is returned once. The provider
 *   callback (`/start <code>` in a private chat) claims it with the verified external user and
 *   chat; nothing is bound until the same person confirms in web before it expires.
 * - `channel_bindings`: the reviewed binding of (bot, external user, chat) to the person,
 *   company, project and allowed commands, with a revision. At most one active binding per chat,
 *   per external user and per person and bot. Disconnect is final.
 * - `channel_inbound_updates`: content-free deduplication keys (bot, provider update id) with the
 *   disposition the ingress gave the update.
 * - `channel_outbound_attempts`: durable outbound sends. A send is claimed (`sending`) before any
 *   byte leaves; it finishes once as `delivered` (provider-confirmed message id), `rejected`,
 *   `unknown` (ambiguous; never resent automatically) or `fenced` (stopped before sending). The
 *   message text is cleared when an attempt finishes, so finished rows are content-free receipts,
 *   kept 90 days.
 * - `channel_drafts`: editable work a bound person prepared with the draft command, opened only
 *   by that person in the governed composer. A draft starts, approves and charges nothing.
 * - `channel_web_handoffs`: short-lived opaque sign-in handoff nonces (hash only) carrying an
 *   approved local return path; redeemed once, by the person who created it, after ordinary
 *   sign-in. A new handoff supersedes the previous one.
 */
-- plpgsql: a SQL-language body would be rewritten under the migration's row_security = off.
CREATE FUNCTION channel_manager(t uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN RETURN coalesce(auth.membership_role(t) IN ('owner', 'admin', 'service'), false); END $$;
REVOKE ALL ON FUNCTION channel_manager(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel_manager(uuid) TO app_runtime;

CREATE FUNCTION channel_service(t uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN RETURN coalesce(auth.membership_role(t) = 'service', false); END $$;
REVOKE ALL ON FUNCTION channel_service(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel_service(uuid) TO app_runtime;

CREATE TABLE channel_telegram_bots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  endpoint_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  token_ref text NOT NULL CHECK (token_ref ~ '^(vault|env):[A-Za-z0-9_.-]{1,128}$'),
  webhook_secret_ref text NOT NULL
    CHECK (webhook_secret_ref ~ '^(vault|env):[A-Za-z0-9_.-]{1,128}$'),
  status text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'verified')),
  verification_note text CHECK (verification_note IN
    ('adapter_not_qualified', 'credential_unavailable', 'token_rejected', 'provider_unavailable')),
  bot_user_id bigint CHECK (bot_user_id > 0),
  bot_username text CHECK (bot_username ~ '^[A-Za-z0-9_]{5,64}$'),
  verified_at timestamptz,
  backoff_until timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id),
  CHECK ((status = 'verified')
         = (bot_user_id IS NOT NULL AND bot_username IS NOT NULL AND verified_at IS NOT NULL)),
  CHECK ((status = 'verified') = (verification_note IS NULL)),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE channel_binding_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  commands text[] NOT NULL
    CHECK (cardinality(commands) BETWEEN 1 AND 2 AND commands <@ ARRAY['status', 'draft']::text[]),
  code_hash text UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'claimed', 'confirmed', 'superseded')),
  expires_at timestamptz NOT NULL,
  external_user_id bigint CHECK (external_user_id > 0),
  chat_id bigint,
  external_display text CHECK (char_length(external_display) BETWEEN 1 AND 160),
  claimed_update_id bigint,
  claimed_at timestamptz,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CHECK (state NOT IN ('claimed', 'confirmed')
         OR (external_user_id IS NOT NULL AND chat_id IS NOT NULL AND claimed_at IS NOT NULL)),
  CHECK ((state = 'confirmed') = (confirmed_at IS NOT NULL)),
  -- The code is one-use: it is kept only while it can still be claimed.
  CHECK (state = 'pending' OR code_hash IS NULL),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX channel_binding_challenges_user
  ON channel_binding_challenges (tenant_id, user_id, created_at DESC);

CREATE TABLE channel_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  challenge_id uuid NOT NULL,
  provider text NOT NULL DEFAULT 'telegram' CHECK (provider = 'telegram'),
  external_user_id bigint NOT NULL CHECK (external_user_id > 0),
  chat_id bigint NOT NULL,
  external_display text CHECK (char_length(external_display) BETWEEN 1 AND 160),
  commands text[] NOT NULL
    CHECK (cardinality(commands) BETWEEN 1 AND 2 AND commands <@ ARRAY['status', 'draft']::text[]),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disconnected')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  membership_version integer NOT NULL CHECK (membership_version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disconnected_at timestamptz,
  disconnected_by uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, challenge_id),
  CHECK ((status = 'disconnected') = (disconnected_at IS NOT NULL AND disconnected_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, challenge_id)
    REFERENCES channel_binding_challenges (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, disconnected_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX channel_bindings_one_per_chat ON channel_bindings (bot_id, chat_id)
  WHERE status = 'active';
CREATE UNIQUE INDEX channel_bindings_one_per_actor ON channel_bindings (bot_id, external_user_id)
  WHERE status = 'active';
CREATE UNIQUE INDEX channel_bindings_one_per_person ON channel_bindings (bot_id, user_id)
  WHERE status = 'active';

-- A binding is made by the person who started the challenge, from its claimed identity, before
-- it expires, with the challenge's project and commands; once disconnected it stays so.
CREATE FUNCTION channel_binding_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.user_id IS DISTINCT FROM auth.current_user_id() OR NEW.status <> 'active'
       OR NEW.revision <> 1 THEN
      RAISE EXCEPTION 'a binding is confirmed by the person who started it'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM channel_binding_challenges c
       WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.challenge_id AND c.user_id = NEW.user_id
         AND c.company_id = NEW.company_id AND c.bot_id = NEW.bot_id
         AND c.project_id = NEW.project_id AND c.commands = NEW.commands
         AND c.state = 'claimed' AND c.expires_at > now()
         AND c.external_user_id = NEW.external_user_id AND c.chat_id = NEW.chat_id
    ) THEN
      RAISE EXCEPTION 'a binding confirms the claimed identity of an open challenge'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM memberships m
       WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.user_id AND m.state = 'active'
         AND m.role IN ('owner', 'admin', 'member') AND m.version = NEW.membership_version
    ) THEN
      RAISE EXCEPTION 'the person''s membership revision is not current'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF OLD.status = 'disconnected' OR NEW.status <> 'disconnected'
       OR NEW.revision <> OLD.revision + 1
       OR (NEW.tenant_id, NEW.company_id, NEW.bot_id, NEW.project_id, NEW.user_id,
           NEW.challenge_id, NEW.external_user_id, NEW.chat_id, NEW.commands,
           NEW.membership_version, NEW.created_at)
          IS DISTINCT FROM
          (OLD.tenant_id, OLD.company_id, OLD.bot_id, OLD.project_id, OLD.user_id,
           OLD.challenge_id, OLD.external_user_id, OLD.chat_id, OLD.commands,
           OLD.membership_version, OLD.created_at) THEN
      RAISE EXCEPTION 'a binding only changes by being disconnected once'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION channel_binding_check() FROM PUBLIC;
CREATE TRIGGER channel_bindings_check BEFORE INSERT OR UPDATE ON channel_bindings
  FOR EACH ROW EXECUTE FUNCTION channel_binding_check();

CREATE TABLE channel_inbound_updates (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  update_id bigint NOT NULL CHECK (update_id >= 0),
  message_id bigint,
  chat_id bigint,
  external_user_id bigint,
  binding_id uuid,
  disposition text NOT NULL CHECK (disposition IN (
    'challenge_claimed', 'challenge_invalid', 'status', 'draft', 'help', 'unbound',
    'actor_mismatch', 'not_private', 'stale', 'command_not_allowed', 'person_ineligible',
    'ignored')),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, bot_id, update_id),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id)
);
CREATE INDEX channel_inbound_updates_received ON channel_inbound_updates (tenant_id, received_at);

CREATE TABLE channel_outbound_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  binding_id uuid,
  challenge_id uuid,
  chat_id bigint NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('challenge_reply', 'status', 'draft', 'notice')),
  body text CHECK (char_length(body) BETWEEN 1 AND 4096),
  record_path text CHECK (record_path ~ '^/t/[0-9a-f-]{36}/[A-Za-z0-9/_-]{1,200}$'),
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
  CHECK ((state IN ('delivered', 'rejected', 'unknown', 'fenced')) = (finished_at IS NOT NULL)),
  CHECK (finished_at IS NULL OR body IS NULL),
  CHECK (finished_at IS NOT NULL OR body IS NOT NULL),
  CHECK ((state = 'delivered') = (provider_message_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, bot_id) REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, challenge_id)
    REFERENCES channel_binding_challenges (tenant_id, company_id, id)
);
CREATE INDEX channel_outbound_attempts_due ON channel_outbound_attempts (bot_id, created_at)
  WHERE state = 'queued';
CREATE INDEX channel_outbound_attempts_binding
  ON channel_outbound_attempts (tenant_id, binding_id, created_at DESC);

-- An attempt finishes once; a finished attempt is a content-free receipt.
CREATE FUNCTION channel_attempt_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'a finished delivery attempt is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.bot_id, NEW.binding_id, NEW.challenge_id,
      NEW.chat_id, NEW.purpose, NEW.record_path, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.bot_id, OLD.binding_id, OLD.challenge_id,
      OLD.chat_id, OLD.purpose, OLD.record_path, OLD.created_at) THEN
    RAISE EXCEPTION 'a delivery attempt keeps its destination' USING ERRCODE = 'check_violation';
  END IF;
  -- A claimed send records its outcome. It returns to the queue only when the provider refused
  -- it for rate (429) or no connection was ever made, so nothing can have been delivered.
  IF OLD.state = 'sending' AND (NEW.state = 'fenced' OR (NEW.state = 'queued'
     AND NEW.reason IS DISTINCT FROM 'rate_limited'
     AND NEW.reason IS DISTINCT FROM 'provider_unreachable')) THEN
    RAISE EXCEPTION 'a claimed send is never re-queued or fenced: its outcome is recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION channel_attempt_guard() FROM PUBLIC;
CREATE TRIGGER channel_outbound_attempts_guard BEFORE UPDATE ON channel_outbound_attempts
  FOR EACH ROW EXECUTE FUNCTION channel_attempt_guard();

CREATE TABLE channel_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  user_id uuid NOT NULL,
  intent text NOT NULL CHECK (char_length(intent) BETWEEN 1 AND 4000),
  source_update_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, binding_id, source_update_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER channel_drafts_immutable BEFORE UPDATE OR DELETE ON channel_drafts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE channel_web_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  user_id uuid NOT NULL,
  nonce_hash text UNIQUE CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
  return_path text NOT NULL CHECK (return_path ~ '^/t/[0-9a-f-]{36}(/[A-Za-z0-9_-]+)*$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'redeemed', 'superseded')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  redeemed_at timestamptz,
  UNIQUE (tenant_id, id),
  CHECK ((state = 'redeemed') = (redeemed_at IS NOT NULL)),
  CHECK (state = 'pending' OR nonce_hash IS NULL),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX channel_web_handoffs_user ON channel_web_handoffs (tenant_id, user_id, created_at DESC);

-- The only unauthenticated read: which company and bot a webhook endpoint belongs to, and the
-- reference of its secret. Everything after verification runs as the tenant's service principal.
CREATE FUNCTION auth.telegram_endpoint_target(p_endpoint uuid)
  RETURNS TABLE (tenant_id uuid, company_id uuid, bot_id uuid, webhook_secret_ref text,
                 status text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'telegram-webhook', true);
  RETURN QUERY SELECT b.tenant_id, b.company_id, b.id, b.webhook_secret_ref, b.status
    FROM public.channel_telegram_bots b WHERE b.endpoint_id = p_endpoint;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.telegram_endpoint_target(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.telegram_endpoint_target(uuid) TO app_runtime;

ALTER TABLE channel_telegram_bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_telegram_bots FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_binding_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_binding_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_bindings FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_inbound_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_inbound_updates FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_outbound_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_outbound_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_web_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_web_handoffs FORCE ROW LEVEL SECURITY;

CREATE POLICY channel_telegram_bots_webhook ON channel_telegram_bots FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'telegram-webhook');
-- Every member sees whether the company has a bot; owners and admins configure it, the service
-- principal records provider backoff.
CREATE POLICY channel_telegram_bots_read ON channel_telegram_bots FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY channel_telegram_bots_insert ON channel_telegram_bots FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND channel_manager(tenant_id) AND created_by = auth.current_user_id());
CREATE POLICY channel_telegram_bots_update ON channel_telegram_bots FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_manager(tenant_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND channel_manager(tenant_id));

-- A challenge belongs to the person who started it; the service principal claims it.
CREATE POLICY channel_binding_challenges_runtime ON channel_binding_challenges FOR ALL
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR channel_service(tenant_id)))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (user_id = auth.current_user_id() OR channel_service(tenant_id)));

-- A binding is visible to its person and to owners/admins (who may disconnect it).
CREATE POLICY channel_bindings_read ON channel_bindings FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR channel_manager(tenant_id)));
CREATE POLICY channel_bindings_insert ON channel_bindings FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());
CREATE POLICY channel_bindings_update ON channel_bindings FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id() OR channel_manager(tenant_id)))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (user_id = auth.current_user_id() OR channel_manager(tenant_id))
              AND disconnected_by = auth.current_user_id());

CREATE POLICY channel_inbound_updates_read ON channel_inbound_updates FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_manager(tenant_id));
CREATE POLICY channel_inbound_updates_service ON channel_inbound_updates FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND channel_service(tenant_id));
CREATE POLICY channel_inbound_updates_purge ON channel_inbound_updates FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_service(tenant_id) AND received_at < now() - interval '90 days');

-- Attempts follow their binding's visibility; challenge replies are the service's and managers'.
CREATE POLICY channel_outbound_attempts_read ON channel_outbound_attempts FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (channel_manager(tenant_id)
              OR EXISTS (SELECT 1 FROM channel_bindings b
                          WHERE b.tenant_id = channel_outbound_attempts.tenant_id
                            AND b.id = channel_outbound_attempts.binding_id
                            AND b.user_id = auth.current_user_id())));
CREATE POLICY channel_outbound_attempts_insert ON channel_outbound_attempts FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND channel_service(tenant_id));
CREATE POLICY channel_outbound_attempts_update ON channel_outbound_attempts FOR UPDATE
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (channel_manager(tenant_id)
              OR EXISTS (SELECT 1 FROM channel_bindings b
                          WHERE b.tenant_id = channel_outbound_attempts.tenant_id
                            AND b.id = channel_outbound_attempts.binding_id
                            AND b.user_id = auth.current_user_id())))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY channel_outbound_attempts_purge ON channel_outbound_attempts FOR DELETE
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_service(tenant_id) AND finished_at < now() - interval '90 days');

-- A draft is the bound person's own record (written while the ingress acts as that person).
CREATE POLICY channel_drafts_runtime ON channel_drafts FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());

CREATE POLICY channel_web_handoffs_runtime ON channel_web_handoffs FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());

REVOKE ALL ON channel_telegram_bots, channel_binding_challenges, channel_bindings,
  channel_inbound_updates, channel_outbound_attempts, channel_drafts, channel_web_handoffs
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, token_ref, webhook_secret_ref, status, verification_note,
          bot_user_id, bot_username, verified_at, created_by),
  UPDATE (token_ref, webhook_secret_ref, status, verification_note, bot_user_id, bot_username,
          verified_at, backoff_until, version, updated_at)
  ON channel_telegram_bots TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, bot_id, project_id, user_id, commands, code_hash, expires_at),
  UPDATE (code_hash, state, external_user_id, chat_id, external_display, claimed_update_id,
          claimed_at, confirmed_at)
  ON channel_binding_challenges TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, bot_id, project_id, user_id, challenge_id, external_user_id,
          chat_id, external_display, commands, membership_version),
  UPDATE (status, revision, disconnected_at, disconnected_by)
  ON channel_bindings TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, bot_id, update_id, message_id, chat_id, external_user_id,
          binding_id, disposition)
  ON channel_inbound_updates TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, bot_id, binding_id, challenge_id, chat_id, purpose, body,
          record_path),
  UPDATE (body, state, attempt_count, not_before, provider_message_id, provider_status, reason,
          in_flight_at_disconnect, claimed_at, finished_at)
  ON channel_outbound_attempts TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, binding_id, user_id, intent, source_update_id)
  ON channel_drafts TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, user_id, nonce_hash, return_path, expires_at),
  UPDATE (nonce_hash, state, redeemed_at)
  ON channel_web_handoffs TO app_runtime;
