/**
 * ADR-0241 (Cowork slice 12c): remote transport identity. Two sections.
 *
 * Part 1, shared transport identity (Batch 6 integration decision, consumed by slice 21). The
 * channel schema of 0217/0226 was Telegram-shaped: bindings referenced a Telegram bot, stored
 * numeric remote IDs and accepted only `provider = 'telegram'`. This section adds a provider-scoped
 * layer under it without changing what any existing row means:
 * - `channel_accounts`: one messaging account per company and provider (telegram, slack, discord,
 *   wecom, lark, dingtalk, wechat) with an opaque external account ID. Every Telegram bot is its
 *   own account (same ID; backfilled and kept in step by a trigger). Credentials stay references
 *   (`vault:`/`env:`); Telegram's stay on the bot row. Gateway credentials are never stored here.
 * - `channel_external_ids`: opaque, account-scoped external actor and conversation IDs (text). A
 *   Telegram user or chat ID is its decimal text. Written only by `public.channel_external_ref`.
 * - Challenges, bindings and outbound attempts gain `account_id` and opaque identity references;
 *   the Telegram columns (`bot_id`, numeric IDs) stay and are filled exactly as before, and the
 *   references are derived from them by triggers, so existing code and rows keep their meaning.
 *   Other providers leave the Telegram columns null and use the references.
 * - `channel_inbound_receipts`: content-free deduplication receipts keyed by (account, opaque
 *   provider event ID). Every Telegram inbound update is mirrored (and backfilled) as a receipt.
 * - Outbound attempts gain `provider_message_ref` (opaque); a Telegram delivery's numeric message
 *   ID is copied into it, and delivery is now judged on the opaque reference.
 *
 * Part 2, OpenClaw gateway pairing on one enrolled private installation:
 * - `gateway_peers`: one route from an installation to one approved, normalized `wss://` endpoint.
 *   `revision` counts successful claims (each pins a peer identity); `generation` is the
 *   revocation generation: a disconnect or revocation advances it by one, and anything pinned to
 *   an older generation is fenced. Revocation is terminal.
 * - `gateway_challenges`: a five-minute, single-use pairing challenge. Only the SHA-256 of its
 *   nonce is stored; its digest binds the challenge, installation, installation generation (the
 *   installation's `version`), endpoint, route generation, nonce digest, expiry and credential
 *   references.
 * - `gateway_claims`: the immutable claim that consumed a challenge, which is also the pinned peer
 *   revision: observed endpoint, peer identity (TLS certificate or key digest), protocol, build,
 *   transport, modes and capability observations. Written only by `auth.worker_gateway_claim`
 *   with the installation's own credential, serialized against revocation on the route row.
 * - `gateway_connection_reports`: what the installation observed at each reconnect (connected,
 *   unreachable, identity changed, credentials required, fenced). Keeps the ten latest per route.
 * - `gateway_mode_tests`: immutable mode-test receipts pinned to the route's revision, generation,
 *   installation generation and peer tuple. Live remote OpenClaw use is not qualified, so the API
 *   (`app_runtime`) records only `refused`; no login role may record an executed outcome.
 * - `gateway_revocations`: immutable disconnect and revoke receipts (one revoke per route).
 * - `public.gateway_route_fence`: why a route may not be used now under a pinned tuple (NULL: it
 *   may). Checked at reconnect, at every mode test and by any future dispatch or effect.
 *
 * RLS: ENABLE + FORCE everywhere; owners and admins (active members) read and act on gateways;
 * channel rules follow 0217/0226. Composite FKs are declared against FORCE RLS tables; relaxed for
 * the owner inside this transaction only (0212, 0221).
 */
ALTER TABLE companies NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_telegram_bots NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_binding_challenges NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_bindings NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_inbound_updates NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_outbound_attempts NO FORCE ROW LEVEL SECURITY;

-- ============================================================ Part 1: shared transport identity

CREATE FUNCTION public.channel_provider_valid(p text) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT p IN ('telegram','slack','discord','wecom','lark','dingtalk','wechat') $$;
/** Account credential references: 0..8 `vault:`/`env:` references, never a value. */
CREATE FUNCTION public.channel_credential_refs_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array' AND jsonb_array_length(p) <= 8
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p) r
                      WHERE jsonb_typeof(r) <> 'string'
                         OR (r #>> '{}') !~ '^(vault|env):[A-Za-z0-9_.-]{1,128}$')
$$;
REVOKE ALL ON FUNCTION public.channel_provider_valid(text), public.channel_credential_refs_valid(jsonb)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.channel_provider_valid(text),
  public.channel_credential_refs_valid(jsonb) TO app_runtime;

CREATE TABLE channel_accounts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  provider text NOT NULL CHECK (public.channel_provider_valid(provider)),
  -- A Telegram account is its bot (same ID); every other provider has none.
  telegram_bot_id uuid,
  external_account_id text CHECK (char_length(external_account_id) BETWEEN 1 AND 256
    AND external_account_id !~ '[[:cntrl:]]'),
  display_name text CHECK (char_length(display_name) BETWEEN 1 AND 160
    AND display_name !~ '[[:cntrl:]]'),
  status text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'verified')),
  credential_refs jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (public.channel_credential_refs_valid(credential_refs)),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, provider),
  CHECK ((provider = 'telegram') = (telegram_bot_id IS NOT NULL)),
  CHECK (telegram_bot_id IS NULL OR telegram_bot_id = id),
  CHECK (provider <> 'telegram' OR credential_refs = '[]'::jsonb),
  CHECK (status <> 'verified' OR external_account_id IS NOT NULL),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, telegram_bot_id)
    REFERENCES channel_telegram_bots (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE channel_external_ids (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('actor', 'conversation')),
  external_id text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 256
    AND external_id !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, account_id, kind, external_id),
  FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES channel_accounts (tenant_id, company_id, id)
);
CREATE TRIGGER channel_external_ids_immutable BEFORE UPDATE OR DELETE ON channel_external_ids
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------ backfill accounts and identities
INSERT INTO channel_accounts (id, tenant_id, company_id, provider, telegram_bot_id,
    external_account_id, display_name, status, version, created_by, created_at, updated_at)
  SELECT b.id, b.tenant_id, b.company_id, 'telegram', b.id, b.bot_user_id::text, b.bot_username,
         b.status, b.version, b.created_by, b.created_at, b.updated_at
    FROM channel_telegram_bots b;

INSERT INTO channel_external_ids (tenant_id, company_id, account_id, kind, external_id)
  SELECT DISTINCT tenant_id, company_id, bot_id, 'actor', external_user_id::text
    FROM (SELECT tenant_id, company_id, bot_id, external_user_id FROM channel_binding_challenges
           WHERE external_user_id IS NOT NULL
          UNION SELECT tenant_id, company_id, bot_id, external_user_id FROM channel_bindings
          UNION SELECT tenant_id, company_id, bot_id, external_user_id FROM channel_inbound_updates
           WHERE external_user_id IS NOT NULL) s
  ON CONFLICT DO NOTHING;
INSERT INTO channel_external_ids (tenant_id, company_id, account_id, kind, external_id)
  SELECT DISTINCT tenant_id, company_id, bot_id, 'conversation', chat_id::text
    FROM (SELECT tenant_id, company_id, bot_id, chat_id FROM channel_binding_challenges
           WHERE chat_id IS NOT NULL
          UNION SELECT tenant_id, company_id, bot_id, chat_id FROM channel_bindings
          UNION SELECT tenant_id, company_id, bot_id, chat_id FROM channel_outbound_attempts
          UNION SELECT tenant_id, company_id, bot_id, chat_id FROM channel_inbound_updates
           WHERE chat_id IS NOT NULL) s
  ON CONFLICT DO NOTHING;

/*
 * The internal upsert of one opaque external ID (no authorization: only definers call it). The
 * account must be the tenant's and company's.
 */
CREATE FUNCTION public.channel_external_ref_upsert(
  p_tenant uuid, p_company uuid, p_account uuid, p_kind text, p_external text)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_id uuid;
BEGIN
  IF p_external IS NULL THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.channel_accounts a
                  WHERE a.tenant_id = p_tenant AND a.company_id = p_company AND a.id = p_account) THEN
    RAISE EXCEPTION 'an external ID belongs to an account of its company'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.channel_external_ids AS x (tenant_id, company_id, account_id, kind, external_id)
    VALUES (p_tenant, p_company, p_account, p_kind, p_external)
    ON CONFLICT (tenant_id, account_id, kind, external_id) DO NOTHING
    RETURNING x.id INTO v_id;
  IF v_id IS NULL THEN
    SELECT x.id INTO v_id FROM public.channel_external_ids x
     WHERE x.tenant_id = p_tenant AND x.account_id = p_account AND x.kind = p_kind
       AND x.external_id = p_external;
  END IF;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.channel_external_ref_upsert(uuid, uuid, uuid, text, text) FROM PUBLIC;

/*
 * The reference of one opaque external ID of an account of the caller's tenant (created on first
 * use). Adapters and the identity triggers call it inside the acting member's transaction.
 */
CREATE FUNCTION public.channel_external_ref(
  p_company uuid, p_account uuid, p_kind text, p_external text)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := auth.current_tenant_id();
  v_prev text := current_setting('app.definer', true);
  v_id uuid;
BEGIN
  IF v_tenant IS NULL OR NOT auth.is_active_member() THEN
    RAISE EXCEPTION 'an external ID is recorded in an active member''s tenant context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('actor', 'conversation') THEN
    RAISE EXCEPTION 'unknown external ID kind' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('app.definer', 'channel-identity', true);
  v_id := public.channel_external_ref_upsert(v_tenant, p_company, p_account, p_kind, p_external);
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.channel_external_ref(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.channel_external_ref(uuid, uuid, text, text) TO app_runtime;

/*
 * The identity triggers' path: the reference of a Telegram row's own numeric ID, in the row's
 * tenant. The row itself is still checked by its table's RLS (a row of another tenant is refused
 * and this upsert rolls back with it), so a superuser or service arrangement needs no member
 * context. Only the definer trigger functions below call it.
 */
CREATE FUNCTION public.channel_trigger_ref(
  p_tenant uuid, p_company uuid, p_account uuid, p_kind text, p_external text)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := current_setting('app.definer', true); v_id uuid;
BEGIN
  PERFORM set_config('app.definer', 'channel-identity', true);
  v_id := public.channel_external_ref_upsert(p_tenant, p_company, p_account, p_kind, p_external);
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.channel_trigger_ref(uuid, uuid, uuid, text, text) FROM PUBLIC;

-- An opaque reference given for another provider must be of the row's account and kind.
CREATE FUNCTION public.channel_ref_matches(p_tenant uuid, p_ref uuid, p_account uuid, p_kind text)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := current_setting('app.definer', true); v_ok boolean;
BEGIN
  IF p_ref IS NULL THEN
    RETURN true;
  END IF;
  PERFORM set_config('app.definer', 'channel-identity', true);
  SELECT EXISTS (SELECT 1 FROM public.channel_external_ids x
                  WHERE x.tenant_id = p_tenant AND x.id = p_ref AND x.account_id = p_account
                    AND x.kind = p_kind) INTO v_ok;
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
  RETURN v_ok;
END $$;
REVOKE ALL ON FUNCTION public.channel_ref_matches(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.channel_ref_matches(uuid, uuid, uuid, text) TO app_runtime;

-- Every Telegram bot is mirrored as its account (same ID, version and verified identity).
CREATE FUNCTION public.channel_telegram_account_mirror() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := current_setting('app.definer', true);
BEGIN
  PERFORM set_config('app.definer', 'channel-identity', true);
  INSERT INTO public.channel_accounts AS a (id, tenant_id, company_id, provider, telegram_bot_id,
      external_account_id, display_name, status, version, created_by, created_at, updated_at)
    VALUES (NEW.id, NEW.tenant_id, NEW.company_id, 'telegram', NEW.id, NEW.bot_user_id::text,
      NEW.bot_username, NEW.status, NEW.version, NEW.created_by, NEW.created_at, NEW.updated_at)
    ON CONFLICT (tenant_id, id) DO UPDATE
      SET external_account_id = EXCLUDED.external_account_id,
          display_name = EXCLUDED.display_name, status = EXCLUDED.status,
          version = EXCLUDED.version, updated_at = EXCLUDED.updated_at;
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.channel_telegram_account_mirror() FROM PUBLIC;
CREATE TRIGGER channel_telegram_bots_account_mirror AFTER INSERT OR UPDATE ON channel_telegram_bots
  FOR EACH ROW EXECUTE FUNCTION public.channel_telegram_account_mirror();

-- ------------------------------------------------------------ challenges
ALTER TABLE channel_binding_challenges
  ADD COLUMN provider text NOT NULL DEFAULT 'telegram' CHECK (public.channel_provider_valid(provider)),
  ADD COLUMN account_id uuid,
  ADD COLUMN claimed_actor_ref_id uuid,
  ADD COLUMN claimed_conversation_ref_id uuid,
  ALTER COLUMN bot_id DROP NOT NULL;
ALTER TABLE channel_binding_challenges DISABLE TRIGGER USER;
UPDATE channel_binding_challenges c SET account_id = c.bot_id,
    claimed_actor_ref_id = (SELECT x.id FROM channel_external_ids x
      WHERE x.tenant_id = c.tenant_id AND x.account_id = c.bot_id AND x.kind = 'actor'
        AND x.external_id = c.external_user_id::text),
    claimed_conversation_ref_id = (SELECT x.id FROM channel_external_ids x
      WHERE x.tenant_id = c.tenant_id AND x.account_id = c.bot_id AND x.kind = 'conversation'
        AND x.external_id = c.chat_id::text);
ALTER TABLE channel_binding_challenges ENABLE TRIGGER USER;
ALTER TABLE channel_binding_challenges ALTER COLUMN account_id SET NOT NULL;
-- The claimed-identity rule moves from the numeric Telegram IDs to the opaque references.
DO $$
DECLARE r record; n integer := 0;
BEGIN
  FOR r IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'public.channel_binding_challenges'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%external_user_id IS NOT NULL%chat_id IS NOT NULL%claimed_at IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE channel_binding_challenges DROP CONSTRAINT %I', r.conname);
    n := n + 1;
  END LOOP;
  IF n <> 1 THEN
    RAISE EXCEPTION 'expected one claimed-identity constraint on channel_binding_challenges, found %', n;
  END IF;
END $$;
ALTER TABLE channel_binding_challenges
  ADD CONSTRAINT channel_binding_challenges_claimed_refs CHECK (state NOT IN ('claimed', 'confirmed')
    OR (claimed_actor_ref_id IS NOT NULL AND claimed_conversation_ref_id IS NOT NULL
        AND claimed_at IS NOT NULL)),
  ADD CONSTRAINT channel_binding_challenges_telegram CHECK ((provider = 'telegram') = (bot_id IS NOT NULL)
    AND (bot_id IS NULL OR account_id = bot_id)
    AND (provider <> 'telegram' OR state NOT IN ('claimed', 'confirmed')
         OR (external_user_id IS NOT NULL AND chat_id IS NOT NULL))),
  ADD CONSTRAINT channel_binding_challenges_account
    FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES channel_accounts (tenant_id, company_id, id),
  ADD CONSTRAINT channel_binding_challenges_actor_ref
    FOREIGN KEY (tenant_id, company_id, claimed_actor_ref_id)
    REFERENCES channel_external_ids (tenant_id, company_id, id),
  ADD CONSTRAINT channel_binding_challenges_conversation_ref
    FOREIGN KEY (tenant_id, company_id, claimed_conversation_ref_id)
    REFERENCES channel_external_ids (tenant_id, company_id, id);

-- Fills the account and opaque references from the Telegram columns; other providers give them.
CREATE FUNCTION public.channel_challenge_identity() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.provider, NEW.account_id, NEW.bot_id)
     IS DISTINCT FROM (OLD.provider, OLD.account_id, OLD.bot_id) THEN
    RAISE EXCEPTION 'a challenge keeps its provider account' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.provider = 'telegram' THEN
    IF TG_OP = 'INSERT' THEN
      NEW.account_id := NEW.bot_id;
    END IF;
    IF TG_OP = 'INSERT' OR NEW.external_user_id IS DISTINCT FROM OLD.external_user_id
       OR NEW.chat_id IS DISTINCT FROM OLD.chat_id THEN
      NEW.claimed_actor_ref_id := public.channel_trigger_ref(NEW.tenant_id, NEW.company_id, NEW.account_id,
        'actor', NEW.external_user_id::text);
      NEW.claimed_conversation_ref_id := public.channel_trigger_ref(NEW.tenant_id, NEW.company_id, NEW.account_id,
        'conversation', NEW.chat_id::text);
    END IF;
  ELSIF NOT public.channel_ref_matches(NEW.tenant_id, NEW.claimed_actor_ref_id, NEW.account_id, 'actor')
     OR NOT public.channel_ref_matches(NEW.tenant_id, NEW.claimed_conversation_ref_id,
                                       NEW.account_id, 'conversation') THEN
    RAISE EXCEPTION 'a claimed identity is of the challenge''s account' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.channel_challenge_identity() FROM PUBLIC;
-- Named to fire before the 0226 review guard (triggers fire in name order).
CREATE TRIGGER channel_binding_challenges_account_identity
  BEFORE INSERT OR UPDATE ON channel_binding_challenges
  FOR EACH ROW EXECUTE FUNCTION public.channel_challenge_identity();

-- 0226's review guard, now also keeping the opaque claimed identity of a rejected request.
CREATE OR REPLACE FUNCTION channel_challenge_review_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.state = 'rejected' THEN
    RAISE EXCEPTION 'a rejected pairing request is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'rejected' AND (OLD.state NOT IN ('pending', 'claimed')
     OR NEW.code_hash IS NOT NULL
     OR (NEW.external_user_id, NEW.chat_id, NEW.external_display, NEW.claimed_update_id,
         NEW.claimed_at, NEW.confirmed_at, NEW.claimed_actor_ref_id, NEW.claimed_conversation_ref_id)
        IS DISTINCT FROM
        (OLD.external_user_id, OLD.chat_id, OLD.external_display, OLD.claimed_update_id,
         OLD.claimed_at, OLD.confirmed_at, OLD.claimed_actor_ref_id, OLD.claimed_conversation_ref_id)) THEN
    RAISE EXCEPTION 'only an open pairing request is rejected, and only its state changes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------ bindings
ALTER TABLE channel_bindings DROP CONSTRAINT channel_bindings_provider_check;
ALTER TABLE channel_bindings
  ADD CONSTRAINT channel_bindings_provider_check CHECK (public.channel_provider_valid(provider)),
  ADD COLUMN account_id uuid,
  ADD COLUMN actor_ref_id uuid,
  ADD COLUMN conversation_ref_id uuid,
  ALTER COLUMN bot_id DROP NOT NULL,
  ALTER COLUMN external_user_id DROP NOT NULL,
  ALTER COLUMN chat_id DROP NOT NULL;
ALTER TABLE channel_bindings DISABLE TRIGGER USER;
UPDATE channel_bindings b SET account_id = b.bot_id,
    actor_ref_id = (SELECT x.id FROM channel_external_ids x
      WHERE x.tenant_id = b.tenant_id AND x.account_id = b.bot_id AND x.kind = 'actor'
        AND x.external_id = b.external_user_id::text),
    conversation_ref_id = (SELECT x.id FROM channel_external_ids x
      WHERE x.tenant_id = b.tenant_id AND x.account_id = b.bot_id AND x.kind = 'conversation'
        AND x.external_id = b.chat_id::text);
ALTER TABLE channel_bindings ENABLE TRIGGER USER;
ALTER TABLE channel_bindings
  ALTER COLUMN account_id SET NOT NULL,
  ALTER COLUMN actor_ref_id SET NOT NULL,
  ALTER COLUMN conversation_ref_id SET NOT NULL,
  ADD CONSTRAINT channel_bindings_telegram CHECK ((provider = 'telegram') = (bot_id IS NOT NULL)
    AND (bot_id IS NULL OR account_id = bot_id)
    AND (provider <> 'telegram' OR (external_user_id IS NOT NULL AND chat_id IS NOT NULL))),
  ADD CONSTRAINT channel_bindings_account
    FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES channel_accounts (tenant_id, company_id, id),
  ADD CONSTRAINT channel_bindings_actor_ref
    FOREIGN KEY (tenant_id, company_id, actor_ref_id) REFERENCES channel_external_ids (tenant_id, company_id, id),
  ADD CONSTRAINT channel_bindings_conversation_ref
    FOREIGN KEY (tenant_id, company_id, conversation_ref_id)
    REFERENCES channel_external_ids (tenant_id, company_id, id);
CREATE UNIQUE INDEX channel_bindings_one_per_account_conversation
  ON channel_bindings (account_id, conversation_ref_id) WHERE status = 'active';
CREATE UNIQUE INDEX channel_bindings_one_per_account_actor
  ON channel_bindings (account_id, actor_ref_id) WHERE status = 'active';
CREATE UNIQUE INDEX channel_bindings_one_per_account_person
  ON channel_bindings (account_id, user_id) WHERE status = 'active';

CREATE FUNCTION public.channel_binding_identity() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.provider, NEW.account_id, NEW.actor_ref_id, NEW.conversation_ref_id)
       IS DISTINCT FROM (OLD.provider, OLD.account_id, OLD.actor_ref_id, OLD.conversation_ref_id) THEN
      RAISE EXCEPTION 'a binding keeps its account and external identity'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.provider = 'telegram' THEN
    NEW.account_id := NEW.bot_id;
    NEW.actor_ref_id := public.channel_trigger_ref(NEW.tenant_id, NEW.company_id, NEW.account_id, 'actor',
      NEW.external_user_id::text);
    NEW.conversation_ref_id := public.channel_trigger_ref(NEW.tenant_id, NEW.company_id, NEW.account_id,
      'conversation', NEW.chat_id::text);
  ELSIF NOT public.channel_ref_matches(NEW.tenant_id, NEW.actor_ref_id, NEW.account_id, 'actor')
     OR NOT public.channel_ref_matches(NEW.tenant_id, NEW.conversation_ref_id, NEW.account_id,
                                       'conversation') THEN
    RAISE EXCEPTION 'a binding''s identity is of its account' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.channel_binding_identity() FROM PUBLIC;
-- Fires before 0217's `channel_bindings_check`, which compares the filled references.
CREATE TRIGGER channel_bindings_account_identity BEFORE INSERT OR UPDATE ON channel_bindings
  FOR EACH ROW EXECUTE FUNCTION public.channel_binding_identity();

-- 0217's binding rule, judged on the account and opaque identity (equal to the Telegram IDs for
-- a Telegram binding, which still must match its challenge's numeric IDs).
CREATE OR REPLACE FUNCTION channel_binding_check() RETURNS trigger LANGUAGE plpgsql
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
         AND c.company_id = NEW.company_id AND c.provider = NEW.provider
         AND c.account_id = NEW.account_id AND c.bot_id IS NOT DISTINCT FROM NEW.bot_id
         AND c.project_id = NEW.project_id AND c.commands = NEW.commands
         AND c.state = 'claimed' AND c.expires_at > now()
         AND c.claimed_actor_ref_id = NEW.actor_ref_id
         AND c.claimed_conversation_ref_id = NEW.conversation_ref_id
         AND c.external_user_id IS NOT DISTINCT FROM NEW.external_user_id
         AND c.chat_id IS NOT DISTINCT FROM NEW.chat_id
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

-- ------------------------------------------------------------ outbound attempts
ALTER TABLE channel_outbound_attempts
  ADD COLUMN account_id uuid,
  ADD COLUMN conversation_ref_id uuid,
  ADD COLUMN provider_message_ref text CHECK (char_length(provider_message_ref) BETWEEN 1 AND 256
    AND provider_message_ref !~ '[[:cntrl:]]'),
  ALTER COLUMN bot_id DROP NOT NULL,
  ALTER COLUMN chat_id DROP NOT NULL;
ALTER TABLE channel_outbound_attempts DISABLE TRIGGER USER;
UPDATE channel_outbound_attempts o SET account_id = o.bot_id,
    provider_message_ref = o.provider_message_id::text,
    conversation_ref_id = (SELECT x.id FROM channel_external_ids x
      WHERE x.tenant_id = o.tenant_id AND x.account_id = o.bot_id AND x.kind = 'conversation'
        AND x.external_id = o.chat_id::text);
ALTER TABLE channel_outbound_attempts ENABLE TRIGGER USER;
DO $$
DECLARE r record; n integer := 0;
BEGIN
  FOR r IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'public.channel_outbound_attempts'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%delivered%'
              AND pg_get_constraintdef(oid) LIKE '%provider_message_id IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE channel_outbound_attempts DROP CONSTRAINT %I', r.conname);
    n := n + 1;
  END LOOP;
  IF n <> 1 THEN
    RAISE EXCEPTION 'expected one delivery constraint on channel_outbound_attempts, found %', n;
  END IF;
END $$;
ALTER TABLE channel_outbound_attempts
  ALTER COLUMN account_id SET NOT NULL,
  ALTER COLUMN conversation_ref_id SET NOT NULL,
  ADD CONSTRAINT channel_outbound_attempts_delivered
    CHECK ((state = 'delivered') = (provider_message_ref IS NOT NULL)),
  ADD CONSTRAINT channel_outbound_attempts_message_id
    CHECK (provider_message_id IS NULL OR provider_message_ref = provider_message_id::text),
  ADD CONSTRAINT channel_outbound_attempts_telegram
    CHECK ((bot_id IS NULL) = (chat_id IS NULL) AND (bot_id IS NULL OR account_id = bot_id)
           AND (bot_id IS NOT NULL OR provider_message_id IS NULL)),
  ADD CONSTRAINT channel_outbound_attempts_account
    FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES channel_accounts (tenant_id, company_id, id),
  ADD CONSTRAINT channel_outbound_attempts_conversation_ref
    FOREIGN KEY (tenant_id, company_id, conversation_ref_id)
    REFERENCES channel_external_ids (tenant_id, company_id, id);
CREATE INDEX channel_outbound_attempts_account_due ON channel_outbound_attempts (account_id, created_at)
  WHERE state = 'queued';

CREATE FUNCTION public.channel_attempt_identity() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.bot_id IS NOT NULL THEN
      NEW.account_id := NEW.bot_id;
      NEW.conversation_ref_id := public.channel_trigger_ref(NEW.tenant_id, NEW.company_id, NEW.account_id,
        'conversation', NEW.chat_id::text);
    ELSIF NOT public.channel_ref_matches(NEW.tenant_id, NEW.conversation_ref_id, NEW.account_id,
                                         'conversation') THEN
      RAISE EXCEPTION 'an attempt''s conversation is of its account' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF (NEW.account_id, NEW.conversation_ref_id)
        IS DISTINCT FROM (OLD.account_id, OLD.conversation_ref_id) THEN
    RAISE EXCEPTION 'a delivery attempt keeps its destination' USING ERRCODE = 'check_violation';
  END IF;
  -- A Telegram delivery's numeric message ID is its opaque reference.
  IF NEW.provider_message_id IS NOT NULL THEN
    NEW.provider_message_ref := NEW.provider_message_id::text;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.channel_attempt_identity() FROM PUBLIC;
-- Fires before 0217's `channel_outbound_attempts_guard`.
CREATE TRIGGER channel_outbound_attempts_account_identity
  BEFORE INSERT OR UPDATE ON channel_outbound_attempts
  FOR EACH ROW EXECUTE FUNCTION public.channel_attempt_identity();

-- ------------------------------------------------------------ inbound receipts
CREATE TABLE channel_inbound_receipts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  account_id uuid NOT NULL,
  external_event_id text NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 256
    AND external_event_id !~ '[[:cntrl:]]'),
  actor_ref_id uuid,
  conversation_ref_id uuid,
  binding_id uuid,
  disposition text NOT NULL CHECK (disposition ~ '^[a-z][a-z_]{1,63}$'),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, account_id, external_event_id),
  FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES channel_accounts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, actor_ref_id)
    REFERENCES channel_external_ids (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, conversation_ref_id)
    REFERENCES channel_external_ids (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, binding_id) REFERENCES channel_bindings (tenant_id, company_id, id)
);
CREATE INDEX channel_inbound_receipts_received ON channel_inbound_receipts (tenant_id, received_at);

INSERT INTO channel_inbound_receipts (tenant_id, company_id, account_id, external_event_id,
    actor_ref_id, conversation_ref_id, binding_id, disposition, received_at)
  SELECT u.tenant_id, u.company_id, u.bot_id, u.update_id::text,
         (SELECT x.id FROM channel_external_ids x WHERE x.tenant_id = u.tenant_id
             AND x.account_id = u.bot_id AND x.kind = 'actor'
             AND x.external_id = u.external_user_id::text),
         (SELECT x.id FROM channel_external_ids x WHERE x.tenant_id = u.tenant_id
             AND x.account_id = u.bot_id AND x.kind = 'conversation'
             AND x.external_id = u.chat_id::text),
         u.binding_id, u.disposition, u.received_at
    FROM channel_inbound_updates u;

-- Every Telegram inbound update is also its account's receipt (same disposition and time).
CREATE FUNCTION public.channel_inbound_receipt_mirror() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := current_setting('app.definer', true);
BEGIN
  PERFORM set_config('app.definer', 'channel-identity', true);
  INSERT INTO public.channel_inbound_receipts (tenant_id, company_id, account_id, external_event_id,
      actor_ref_id, conversation_ref_id, binding_id, disposition, received_at)
    VALUES (NEW.tenant_id, NEW.company_id, NEW.bot_id, NEW.update_id::text,
      public.channel_external_ref_upsert(NEW.tenant_id, NEW.company_id, NEW.bot_id, 'actor',
        NEW.external_user_id::text),
      public.channel_external_ref_upsert(NEW.tenant_id, NEW.company_id, NEW.bot_id, 'conversation',
        NEW.chat_id::text),
      NEW.binding_id, NEW.disposition, NEW.received_at)
    ON CONFLICT DO NOTHING;
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.channel_inbound_receipt_mirror() FROM PUBLIC;
CREATE TRIGGER channel_inbound_updates_receipt_mirror AFTER INSERT ON channel_inbound_updates
  FOR EACH ROW EXECUTE FUNCTION public.channel_inbound_receipt_mirror();

-- ------------------------------------------------------------ RLS (Part 1)
ALTER TABLE channel_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_external_ids ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_external_ids FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_inbound_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_inbound_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON channel_accounts, channel_external_ids, channel_inbound_receipts
  FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY channel_accounts_identity ON channel_accounts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'channel-identity')
  WITH CHECK (current_setting('app.definer', true) = 'channel-identity');
CREATE POLICY channel_external_ids_identity ON channel_external_ids FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'channel-identity')
  WITH CHECK (current_setting('app.definer', true) = 'channel-identity');
CREATE POLICY channel_inbound_receipts_identity ON channel_inbound_receipts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'channel-identity')
  WITH CHECK (current_setting('app.definer', true) = 'channel-identity');

-- Every member sees the company's accounts (as with bots); owners, admins and the service
-- principal configure non-Telegram accounts (a Telegram account follows its bot).
CREATE POLICY channel_accounts_read ON channel_accounts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY channel_accounts_insert ON channel_accounts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND channel_manager(tenant_id) AND created_by = auth.current_user_id()
              AND provider <> 'telegram');
CREATE POLICY channel_accounts_update ON channel_accounts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_manager(tenant_id) AND provider <> 'telegram')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND channel_manager(tenant_id) AND provider <> 'telegram');

-- External IDs: managers, and a person for the IDs of their own bindings and challenges.
CREATE POLICY channel_external_ids_read ON channel_external_ids FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (channel_manager(tenant_id)
              OR EXISTS (SELECT 1 FROM channel_bindings b
                          WHERE b.tenant_id = channel_external_ids.tenant_id
                            AND b.user_id = auth.current_user_id()
                            AND channel_external_ids.id IN (b.actor_ref_id, b.conversation_ref_id))
              OR EXISTS (SELECT 1 FROM channel_binding_challenges c
                          WHERE c.tenant_id = channel_external_ids.tenant_id
                            AND c.user_id = auth.current_user_id()
                            AND channel_external_ids.id IN (c.claimed_actor_ref_id,
                                                            c.claimed_conversation_ref_id))));

-- Receipts are content-free; managers read them, the service records and purges them.
CREATE POLICY channel_inbound_receipts_read ON channel_inbound_receipts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_manager(tenant_id));
CREATE POLICY channel_inbound_receipts_service ON channel_inbound_receipts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND channel_service(tenant_id));
CREATE POLICY channel_inbound_receipts_purge ON channel_inbound_receipts FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND channel_service(tenant_id) AND received_at < now() - interval '90 days');

GRANT SELECT,
  INSERT (tenant_id, company_id, provider, external_account_id, display_name, status,
          credential_refs, created_by),
  UPDATE (external_account_id, display_name, status, credential_refs, version, updated_at)
  ON channel_accounts TO app_runtime;
GRANT SELECT ON channel_external_ids TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, company_id, account_id, external_event_id, actor_ref_id, conversation_ref_id,
          binding_id, disposition)
  ON channel_inbound_receipts TO app_runtime;
-- Other providers name their account and opaque identity explicitly.
GRANT INSERT (provider, account_id) ON channel_binding_challenges TO app_runtime;
GRANT UPDATE (claimed_actor_ref_id, claimed_conversation_ref_id) ON channel_binding_challenges
  TO app_runtime;
GRANT INSERT (provider, account_id, actor_ref_id, conversation_ref_id) ON channel_bindings
  TO app_runtime;
GRANT INSERT (account_id, conversation_ref_id) ON channel_outbound_attempts TO app_runtime;
GRANT UPDATE (provider_message_ref) ON channel_outbound_attempts TO app_runtime;

-- ============================================================ Part 2: OpenClaw gateway pairing

/** A normalized approved endpoint: `wss://host[:port][/path]`, lower-case host, no query. */
CREATE FUNCTION public.gateway_endpoint_valid(p text) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND length(p) <= 512
     AND p ~ '^wss://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?(/[A-Za-z0-9._~!$&''()*+,;=:@%/-]*)?$'
     AND p !~ '^wss://[^/]*:443(/|$)' AND p !~ '/$' AND p !~ '//.*//'
     AND p !~ '(^wss://[^/]*)?/\.\.?(/|$)'
$$;
/** Gateway credential references: 0..2 `{secretId, secretName, version}` (never a value). */
CREATE FUNCTION public.gateway_credential_refs_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array' AND jsonb_array_length(p) <= 2
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) c
        WHERE jsonb_typeof(c) <> 'object'
           OR (SELECT count(*) FROM jsonb_object_keys(c)) <> 3
           OR NOT (c ?& ARRAY['secretId','secretName','version'])
           OR (c ->> 'secretId') IS NULL
           OR (c ->> 'secretId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR (c ->> 'secretName') IS NULL OR (c ->> 'secretName') !~ '^[A-Z][A-Z0-9_]{2,63}$'
           OR jsonb_typeof(c -> 'version') <> 'number' OR (c ->> 'version')::numeric < 1)
$$;
/** Capability observations: fixed names, nothing unobserved counts as present. */
CREATE FUNCTION public.gateway_capabilities_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array' AND jsonb_array_length(p) <= 8
     AND (SELECT count(DISTINCT c ->> 'capability') FROM jsonb_array_elements(p) c)
         = jsonb_array_length(p)
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) c
        WHERE jsonb_typeof(c) <> 'object'
           OR (SELECT count(*) FROM jsonb_object_keys(c)) <> 3
           OR NOT (c ?& ARRAY['capability','present','observedBy'])
           OR (c ->> 'capability') IS NULL
           OR (c ->> 'capability') NOT IN ('commandStop','mcpSync','boundedFullAuto','streaming')
           OR jsonb_typeof(c -> 'present') <> 'boolean'
           OR (c ->> 'observedBy') IS NULL OR (c ->> 'observedBy') NOT IN ('peer','notObserved')
           OR ((c ->> 'observedBy') = 'notObserved' AND (c -> 'present') = 'true'::jsonb))
$$;
/** Advertised modes: 0..16 `{id, name}`. */
CREATE FUNCTION public.gateway_modes_valid(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p IS NOT NULL AND jsonb_typeof(p) = 'array' AND jsonb_array_length(p) <= 16
     AND octet_length(p::text) <= 4096
     AND (SELECT count(DISTINCT m ->> 'id') FROM jsonb_array_elements(p) m) = jsonb_array_length(p)
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) m
        WHERE jsonb_typeof(m) <> 'object'
           OR (SELECT count(*) FROM jsonb_object_keys(m)) <> 2
           OR (m ->> 'id') IS NULL OR (m ->> 'id') !~ '^[A-Za-z0-9._:-]{1,64}$'
           OR jsonb_typeof(m -> 'name') <> 'string' OR length(m ->> 'name') NOT BETWEEN 1 AND 100
           OR (m ->> 'name') ~ '[[:cntrl:]]')
$$;
REVOKE ALL ON FUNCTION public.gateway_endpoint_valid(text), public.gateway_credential_refs_valid(jsonb),
  public.gateway_capabilities_valid(jsonb), public.gateway_modes_valid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.gateway_endpoint_valid(text),
  public.gateway_credential_refs_valid(jsonb), public.gateway_capabilities_valid(jsonb),
  public.gateway_modes_valid(jsonb) TO app_runtime;

CREATE TABLE gateway_peers (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  endpoint text NOT NULL CHECK (public.gateway_endpoint_valid(endpoint)),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 80 AND label !~ '[[:cntrl:]]'),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paired', 'disconnected', 'revoked')),
  -- Successful claims so far (each pins a peer identity).
  revision integer NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 100000),
  -- The revocation generation: advanced by each disconnect or revocation.
  generation integer NOT NULL DEFAULT 1 CHECK (generation BETWEEN 1 AND 100000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  CHECK (status <> 'paired' OR revision >= 1),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id) REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
-- One live route per installation and approved endpoint.
CREATE UNIQUE INDEX gateway_peers_one_route ON gateway_peers (tenant_id, installation_id, endpoint)
  WHERE status <> 'revoked';
CREATE INDEX gateway_peers_installation ON gateway_peers (tenant_id, installation_id, created_at DESC);

-- A route keeps its scope and endpoint. Only a claim pairs it (revision + 1); only a disconnect
-- or revocation advances the generation (by one); a revoked route never changes.
CREATE FUNCTION gateway_peer_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a gateway route is revoked, never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.installation_id, NEW.endpoint,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.installation_id,
      OLD.endpoint, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a gateway route keeps its installation and endpoint'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'a revoked gateway route is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'paired' THEN
    IF NEW.revision <> OLD.revision + 1 OR NEW.generation <> OLD.generation THEN
      RAISE EXCEPTION 'a claim pairs the route as its next revision' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status IN ('disconnected', 'revoked') THEN
    IF NEW.generation <> OLD.generation + 1 OR NEW.revision <> OLD.revision
       OR (NEW.status = 'disconnected' AND OLD.status NOT IN ('pending', 'paired')) THEN
      RAISE EXCEPTION 'a disconnect or revocation is the route''s next generation'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF (NEW.status, NEW.revision, NEW.generation) IS DISTINCT FROM
        (OLD.status, OLD.revision, OLD.generation) THEN
    RAISE EXCEPTION 'a gateway route changes only by a claim, disconnect or revocation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gateway_peers_guard BEFORE UPDATE OR DELETE ON gateway_peers
  FOR EACH ROW EXECUTE FUNCTION gateway_peer_guard();

CREATE TABLE gateway_challenges (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  peer_id uuid NOT NULL,
  endpoint text NOT NULL CHECK (public.gateway_endpoint_valid(endpoint)),
  nonce_sha256 text NOT NULL CHECK (nonce_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  challenge_digest text NOT NULL CHECK (challenge_digest ~ '^sha256:[0-9a-f]{64}$'),
  installation_generation integer NOT NULL CHECK (installation_generation >= 1),
  generation integer NOT NULL CHECK (generation >= 1),
  credential_refs jsonb NOT NULL CHECK (public.gateway_credential_refs_valid(credential_refs)),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'claimed', 'superseded', 'cancelled')),
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (nonce_sha256),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '5 minutes'),
  CHECK ((state = 'open') = (closed_at IS NULL)),
  FOREIGN KEY (tenant_id, company_id, peer_id) REFERENCES gateway_peers (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id) REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX gateway_challenges_one_open ON gateway_challenges (tenant_id, peer_id)
  WHERE state = 'open';

-- A challenge is of its route's installation, endpoint and current generation, at the
-- installation's current generation, and never of a revoked route. It only closes, once.
CREATE FUNCTION gateway_challenge_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE g gateway_peers; v_version integer; v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a gateway challenge is kept' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state <> 'open' OR NEW.state = 'open'
       OR (NEW.id, NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.installation_id, NEW.peer_id,
           NEW.endpoint, NEW.nonce_sha256, NEW.challenge_digest, NEW.installation_generation,
           NEW.generation, NEW.credential_refs, NEW.expires_at, NEW.created_by, NEW.request_id,
           NEW.created_at)
          IS DISTINCT FROM
          (OLD.id, OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.installation_id, OLD.peer_id,
           OLD.endpoint, OLD.nonce_sha256, OLD.challenge_digest, OLD.installation_generation,
           OLD.generation, OLD.credential_refs, OLD.expires_at, OLD.created_by, OLD.request_id,
           OLD.created_at) THEN
      RAISE EXCEPTION 'a gateway challenge closes once and keeps what it binds'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO g FROM gateway_peers WHERE tenant_id = NEW.tenant_id AND id = NEW.peer_id FOR SHARE;
  IF NOT FOUND OR g.status = 'revoked' OR NEW.state <> 'open'
     OR (g.company_id, g.pool_id, g.installation_id, g.endpoint, g.generation)
        IS DISTINCT FROM (NEW.company_id, NEW.pool_id, NEW.installation_id, NEW.endpoint,
                          NEW.generation) THEN
    RAISE EXCEPTION 'a challenge is of an unrevoked route at its current generation'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT i.version, i.status INTO v_version, v_status FROM worker_installations i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.installation_id;
  IF v_status IS DISTINCT FROM 'active' OR v_version IS DISTINCT FROM NEW.installation_generation THEN
    RAISE EXCEPTION 'a challenge is of an active installation at its current generation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gateway_challenges_guard BEFORE INSERT OR UPDATE OR DELETE ON gateway_challenges
  FOR EACH ROW EXECUTE FUNCTION gateway_challenge_guard();

CREATE TABLE gateway_claims (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  peer_id uuid NOT NULL,
  challenge_id uuid NOT NULL,
  -- The route revision this claim pinned.
  revision integer NOT NULL CHECK (revision >= 1),
  challenge_digest text NOT NULL CHECK (challenge_digest ~ '^sha256:[0-9a-f]{64}$'),
  installation_generation integer NOT NULL CHECK (installation_generation >= 1),
  generation integer NOT NULL CHECK (generation >= 1),
  endpoint text NOT NULL CHECK (public.gateway_endpoint_valid(endpoint)),
  peer_identity text NOT NULL CHECK (peer_identity ~ '^sha256:[0-9a-f]{64}$'),
  identity_kind text NOT NULL CHECK (identity_kind IN ('tlsCertificate', 'tlsPublicKey')),
  transport text NOT NULL CHECK (transport = 'wss'),
  -- What the peer said about itself (null: not observed).
  protocol text CHECK (protocol ~ '^[a-z0-9][a-z0-9._/-]{0,63}$'),
  build text CHECK (build ~ '^[A-Za-z0-9][A-Za-z0-9 ._:+/-]{0,99}$'),
  modes jsonb NOT NULL CHECK (public.gateway_modes_valid(modes)),
  capabilities jsonb NOT NULL CHECK (public.gateway_capabilities_valid(capabilities)),
  credential_refs jsonb NOT NULL CHECK (public.gateway_credential_refs_valid(credential_refs)),
  observed_at timestamptz NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  -- A challenge is consumed once.
  UNIQUE (tenant_id, challenge_id),
  UNIQUE (tenant_id, peer_id, revision),
  UNIQUE (tenant_id, company_id, peer_id, revision),
  FOREIGN KEY (tenant_id, company_id, challenge_id)
    REFERENCES gateway_challenges (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, peer_id) REFERENCES gateway_peers (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id) REFERENCES worker_installations (tenant_id, pool_id, id)
);
CREATE TRIGGER gateway_claims_immutable BEFORE UPDATE OR DELETE ON gateway_claims
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE gateway_connection_reports (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  peer_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 0),
  generation integer NOT NULL CHECK (generation >= 1),
  installation_generation integer NOT NULL CHECK (installation_generation >= 1),
  outcome text NOT NULL CHECK (outcome IN ('connected', 'unreachable', 'identityChanged',
    'credentialsRequired', 'fenced')),
  fence_reason text CHECK (fence_reason ~ '^[a-z][a-z_]{1,40}$'),
  observed_identity text CHECK (observed_identity ~ '^sha256:[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK ((outcome = 'fenced') = (fence_reason IS NOT NULL)),
  CHECK (outcome NOT IN ('connected', 'identityChanged') OR observed_identity IS NOT NULL),
  FOREIGN KEY (tenant_id, company_id, peer_id) REFERENCES gateway_peers (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, pool_id, installation_id) REFERENCES worker_installations (tenant_id, pool_id, id)
);
CREATE INDEX gateway_connection_reports_latest
  ON gateway_connection_reports (tenant_id, peer_id, received_at DESC);
CREATE TRIGGER gateway_connection_reports_immutable BEFORE UPDATE
  ON gateway_connection_reports FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE gateway_mode_tests (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  peer_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  generation integer NOT NULL CHECK (generation >= 1),
  installation_generation integer NOT NULL CHECK (installation_generation >= 1),
  peer_identity text NOT NULL CHECK (peer_identity ~ '^sha256:[0-9a-f]{64}$'),
  protocol text,
  build text,
  transport text NOT NULL CHECK (transport = 'wss'),
  mode text NOT NULL CHECK (mode ~ '^[A-Za-z0-9._:-]{1,64}$'),
  autonomy text NOT NULL CHECK (autonomy IN ('supervised', 'fullAuto')),
  outcome text NOT NULL CHECK (outcome IN ('refused', 'passed', 'failed', 'timedOut', 'stopped',
    'fenced')),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z_]{1,40}$'),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
  checks jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'array'
    AND jsonb_array_length(checks) BETWEEN 1 AND 16 AND octet_length(checks::text) <= 8192),
  -- The receipt of an executed bounded task (exit, usage, cleanup); none for a refusal.
  task_receipt jsonb CHECK (task_receipt IS NULL
    OR (jsonb_typeof(task_receipt) = 'object' AND octet_length(task_receipt::text) <= 4096)),
  requested_by uuid NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  CHECK (outcome NOT IN ('refused', 'fenced') OR task_receipt IS NULL),
  CHECK (outcome IN ('refused', 'fenced') OR task_receipt IS NOT NULL),
  FOREIGN KEY (tenant_id, company_id, peer_id, revision)
    REFERENCES gateway_claims (tenant_id, company_id, peer_id, revision),
  FOREIGN KEY (tenant_id, pool_id, installation_id) REFERENCES worker_installations (tenant_id, pool_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX gateway_mode_tests_peer ON gateway_mode_tests (tenant_id, peer_id, created_at DESC);
CREATE TRIGGER gateway_mode_tests_immutable BEFORE UPDATE OR DELETE ON gateway_mode_tests
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE gateway_revocations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  peer_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('disconnect', 'revoke')),
  revision integer NOT NULL CHECK (revision >= 0),
  -- The generation the route moved to.
  generation integer NOT NULL CHECK (generation >= 2),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
  revoked_by uuid NOT NULL,
  request_id uuid NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, peer_id, generation),
  FOREIGN KEY (tenant_id, company_id, peer_id) REFERENCES gateway_peers (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX gateway_revocations_one_revoke ON gateway_revocations (tenant_id, peer_id)
  WHERE kind = 'revoke';
CREATE TRIGGER gateway_revocations_immutable BEFORE UPDATE OR DELETE ON gateway_revocations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A receipt names the generation and state its route moved to in the same transaction.
CREATE FUNCTION gateway_revocation_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE g gateway_peers;
BEGIN
  SELECT * INTO g FROM gateway_peers WHERE tenant_id = NEW.tenant_id AND id = NEW.peer_id;
  IF NOT FOUND OR g.generation <> NEW.generation OR g.revision <> NEW.revision
     OR g.status <> (CASE NEW.kind WHEN 'revoke' THEN 'revoked' ELSE 'disconnected' END) THEN
    RAISE EXCEPTION 'a revocation receipt names its route''s new generation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gateway_revocations_guard BEFORE INSERT ON gateway_revocations
  FOR EACH ROW EXECUTE FUNCTION gateway_revocation_guard();

-- A new generation cancels the route's open challenge in the same transaction.
CREATE FUNCTION gateway_peer_generation_fence() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE gateway_challenges SET state = 'cancelled', closed_at = now()
   WHERE tenant_id = NEW.tenant_id AND peer_id = NEW.id AND state = 'open';
  RETURN NULL;
END $$;
CREATE TRIGGER gateway_peers_generation_fence AFTER UPDATE ON gateway_peers
  FOR EACH ROW WHEN (OLD.generation IS DISTINCT FROM NEW.generation)
  EXECUTE FUNCTION gateway_peer_generation_fence();

/*
 * Why a route may not be used now under the pinned tuple (revision, generation, installation
 * generation), or NULL when it may: `unknown`, `revoked`, `pool_revoked`, `installation_revoked`,
 * `installation_generation_stale`, `generation_stale` (disconnected or revoked since), `not_paired`,
 * `repaired` (a newer claim pinned another identity) or `identity_changed` (the installation last
 * observed another peer identity). Invoker: owners/admins in the API, or the worker definers.
 */
CREATE FUNCTION public.gateway_route_fence(
  p_peer uuid, p_revision integer, p_generation integer, p_installation_generation integer)
  RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE g gateway_peers; v_pool text; v_inst text; v_version integer; v_last text;
BEGIN
  SELECT * INTO g FROM gateway_peers WHERE id = p_peer;
  IF NOT FOUND THEN
    RETURN 'unknown';
  END IF;
  IF g.status = 'revoked' THEN
    RETURN 'revoked';
  END IF;
  SELECT p.status, i.status, i.version INTO v_pool, v_inst, v_version
    FROM worker_installations i JOIN worker_pools p ON p.tenant_id = i.tenant_id AND p.id = i.pool_id
   WHERE i.tenant_id = g.tenant_id AND i.id = g.installation_id;
  IF v_pool IS DISTINCT FROM 'active' THEN
    RETURN 'pool_revoked';
  END IF;
  IF v_inst IS DISTINCT FROM 'active' THEN
    RETURN 'installation_revoked';
  END IF;
  IF v_version IS DISTINCT FROM p_installation_generation THEN
    RETURN 'installation_generation_stale';
  END IF;
  IF g.generation IS DISTINCT FROM p_generation THEN
    RETURN 'generation_stale';
  END IF;
  IF g.status <> 'paired' THEN
    RETURN 'not_paired';
  END IF;
  IF g.revision IS DISTINCT FROM p_revision THEN
    RETURN 'repaired';
  END IF;
  SELECT r.outcome INTO v_last FROM gateway_connection_reports r
   WHERE r.tenant_id = g.tenant_id AND r.peer_id = g.id AND r.revision = g.revision
     AND r.generation = g.generation AND r.outcome <> 'fenced'
   ORDER BY r.received_at DESC, r.id DESC LIMIT 1;
  IF v_last = 'identityChanged' THEN
    RETURN 'identity_changed';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.gateway_route_fence(uuid, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.gateway_route_fence(uuid, integer, integer, integer) TO app_runtime;

-- A mode test is of the route's current pinned tuple and passes the fence; it holds the route
-- against a concurrent claim, disconnect or revocation.
CREATE FUNCTION gateway_mode_test_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE g gateway_peers; c gateway_claims; v_reason text;
BEGIN
  SELECT * INTO g FROM gateway_peers WHERE tenant_id = NEW.tenant_id AND id = NEW.peer_id FOR SHARE;
  IF NOT FOUND OR (g.company_id, g.pool_id, g.installation_id)
       IS DISTINCT FROM (NEW.company_id, NEW.pool_id, NEW.installation_id) THEN
    RAISE EXCEPTION 'a mode test is of its route' USING ERRCODE = 'check_violation';
  END IF;
  v_reason := public.gateway_route_fence(NEW.peer_id, NEW.revision, NEW.generation,
                                         NEW.installation_generation);
  IF v_reason IS NOT NULL AND NEW.outcome <> 'fenced' THEN
    RAISE EXCEPTION 'gateway route fenced: %', v_reason USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO c FROM gateway_claims
   WHERE tenant_id = NEW.tenant_id AND peer_id = NEW.peer_id AND revision = NEW.revision;
  IF (c.peer_identity, c.protocol, c.build, c.transport)
     IS DISTINCT FROM (NEW.peer_identity, NEW.protocol, NEW.build, NEW.transport) THEN
    RAISE EXCEPTION 'a mode test repeats its revision''s pinned tuple' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gateway_mode_tests_guard BEFORE INSERT ON gateway_mode_tests
  FOR EACH ROW EXECUTE FUNCTION gateway_mode_test_guard();

ALTER TABLE companies FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_telegram_bots FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_binding_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_bindings FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_inbound_updates FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_outbound_attempts FORCE ROW LEVEL SECURITY;

ALTER TABLE gateway_peers ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_peers FORCE ROW LEVEL SECURITY;
ALTER TABLE gateway_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE gateway_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_claims FORCE ROW LEVEL SECURITY;
ALTER TABLE gateway_connection_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_connection_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE gateway_mode_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_mode_tests FORCE ROW LEVEL SECURITY;
ALTER TABLE gateway_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_revocations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON gateway_peers, gateway_challenges, gateway_claims, gateway_connection_reports,
  gateway_mode_tests, gateway_revocations FROM PUBLIC, app_runtime, aicos_worker;

-- Gateways are an operator view and action: owners and admins, never members or auditors.
CREATE POLICY gateway_peers_read ON gateway_peers FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY gateway_peers_insert ON gateway_peers FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id() AND status = 'pending' AND revision = 0
              AND generation = 1
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY gateway_peers_update ON gateway_peers FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND status IN ('disconnected', 'revoked'));
CREATE POLICY gateway_challenges_read ON gateway_challenges FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY gateway_challenges_insert ON gateway_challenges FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
-- Owners and admins only supersede or cancel a challenge; a claim is the installation's.
CREATE POLICY gateway_challenges_close ON gateway_challenges FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND state IN ('superseded', 'cancelled'));
CREATE POLICY gateway_claims_read ON gateway_claims FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY gateway_connection_reports_read ON gateway_connection_reports FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY gateway_mode_tests_read ON gateway_mode_tests FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
-- The API records only refusals: live remote OpenClaw use is not qualified.
CREATE POLICY gateway_mode_tests_refusal ON gateway_mode_tests FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id() AND outcome = 'refused'
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY gateway_revocations_read ON gateway_revocations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY gateway_revocations_insert ON gateway_revocations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND revoked_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
GRANT SELECT,
  INSERT (tenant_id, company_id, pool_id, installation_id, endpoint, label, created_by),
  UPDATE (status, generation, updated_at)
  ON gateway_peers TO app_runtime;
GRANT SELECT,
  -- The API names the challenge ID itself: the challenge digest binds it.
  INSERT (id, tenant_id, company_id, pool_id, installation_id, peer_id, endpoint, nonce_sha256,
          challenge_digest, installation_generation, generation, credential_refs, expires_at,
          created_by, request_id),
  UPDATE (state, closed_at)
  ON gateway_challenges TO app_runtime;
GRANT SELECT ON gateway_claims, gateway_connection_reports TO app_runtime;
GRANT SELECT, INSERT ON gateway_mode_tests, gateway_revocations TO app_runtime;

-- The installation's definers (`app.definer = 'gateway-worker'`).
CREATE POLICY gateway_peers_worker ON gateway_peers FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'gateway-worker')
  WITH CHECK (current_setting('app.definer', true) = 'gateway-worker');
CREATE POLICY gateway_challenges_worker ON gateway_challenges FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'gateway-worker')
  WITH CHECK (current_setting('app.definer', true) = 'gateway-worker');
CREATE POLICY gateway_claims_worker ON gateway_claims FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'gateway-worker')
  WITH CHECK (current_setting('app.definer', true) = 'gateway-worker');
CREATE POLICY gateway_connection_reports_worker ON gateway_connection_reports FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'gateway-worker')
  WITH CHECK (current_setting('app.definer', true) = 'gateway-worker');
CREATE POLICY worker_installations_gateway ON worker_installations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'gateway-worker');
CREATE POLICY worker_pools_gateway ON worker_pools FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'gateway-worker');

/*
 * One claim of a pairing challenge by the installation it was issued for, with that
 * installation's own credential (never the shared pool token). No row: unknown credential or
 * revoked installation/pool (401). `outcome`: `claimed`, `mismatch` (another installation's
 * credential or the shared token), `unknown_challenge` (not this installation's, or the nonce does
 * not match), `replayed` (already claimed), `superseded` (replaced, cancelled, or the route was
 * disconnected since), `revoked`, `expired`, `generation_stale` (the installation's generation
 * changed), `redirected` / `endpoint_mismatch` (the connection was not to the approved endpoint:
 * the challenge is cancelled), `invalid_time` or `invalid`. Serialized against a disconnect or
 * revocation on the route row.
 */
CREATE FUNCTION auth.worker_gateway_claim(
  p_token_sha256 text, p_installation uuid, p_challenge uuid, p_nonce_sha256 text,
  p_endpoint text, p_redirected boolean, p_identity text, p_identity_kind text,
  p_transport text, p_protocol text, p_build text, p_modes jsonb, p_capabilities jsonb,
  p_observed_at timestamptz)
  RETURNS TABLE (outcome text, peer_id uuid, revision integer, generation integer,
                 installation_generation integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid;
  c public.gateway_challenges; g public.gateway_peers;
  v_version integer; v_status text; v_next integer;
BEGIN
  IF p_installation IS NULL OR p_challenge IS NULL OR p_observed_at IS NULL
     OR p_nonce_sha256 IS NULL OR p_nonce_sha256 !~ '^sha256:[0-9a-f]{64}$'
     OR p_endpoint IS NULL OR length(p_endpoint) > 512 OR p_redirected IS NULL
     OR p_identity IS NULL OR p_identity !~ '^sha256:[0-9a-f]{64}$'
     OR p_identity_kind IS NULL OR p_identity_kind NOT IN ('tlsCertificate','tlsPublicKey')
     OR p_transport IS DISTINCT FROM 'wss'
     OR (p_protocol IS NOT NULL AND p_protocol !~ '^[a-z0-9][a-z0-9._/-]{0,63}$')
     OR (p_build IS NOT NULL AND p_build !~ '^[A-Za-z0-9][A-Za-z0-9 ._:+/-]{0,99}$')
     OR NOT coalesce(public.gateway_modes_valid(p_modes), false)
     OR NOT coalesce(public.gateway_capabilities_valid(p_capabilities), false) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL OR v_inst <> p_installation THEN
    RETURN QUERY SELECT 'mismatch'::text, NULL::uuid, NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF p_observed_at > now() + interval '1 minute' OR p_observed_at < now() - interval '10 minutes' THEN
    RETURN QUERY SELECT 'invalid_time'::text, NULL::uuid, NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'gateway-worker', true);
  SELECT x.* INTO c FROM public.gateway_challenges x
   WHERE x.tenant_id = v_tenant AND x.id = p_challenge AND x.installation_id = v_inst;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'unknown_challenge'::text, NULL::uuid, NULL::integer, NULL::integer,
      NULL::integer;
    RETURN;
  END IF;
  -- The route row serializes a claim against a disconnect, revocation or another claim.
  SELECT x.* INTO g FROM public.gateway_peers x
   WHERE x.tenant_id = v_tenant AND x.id = c.peer_id FOR UPDATE;
  SELECT x.* INTO c FROM public.gateway_challenges x
   WHERE x.tenant_id = v_tenant AND x.id = p_challenge FOR UPDATE;
  IF c.nonce_sha256 <> p_nonce_sha256 THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'unknown_challenge'::text, NULL::uuid, NULL::integer, NULL::integer,
      NULL::integer;
    RETURN;
  END IF;
  outcome := NULL;
  IF c.state = 'claimed' THEN
    outcome := 'replayed';
  ELSIF g.status = 'revoked' THEN
    outcome := 'revoked';
  ELSIF c.state <> 'open' OR g.generation <> c.generation THEN
    outcome := 'superseded';
  ELSIF c.expires_at <= now() THEN
    outcome := 'expired';
  ELSE
    SELECT i.version, i.status INTO v_version, v_status FROM public.worker_installations i
     WHERE i.tenant_id = v_tenant AND i.id = v_inst;
    IF v_status IS DISTINCT FROM 'active' OR v_version IS DISTINCT FROM c.installation_generation THEN
      outcome := 'generation_stale';
    ELSIF p_redirected OR p_endpoint <> c.endpoint THEN
      outcome := CASE WHEN p_redirected THEN 'redirected' ELSE 'endpoint_mismatch' END;
      -- A connection that went elsewhere spends the challenge: pair again from a fresh one.
      UPDATE public.gateway_challenges SET state = 'cancelled', closed_at = now()
       WHERE tenant_id = v_tenant AND id = c.id;
    END IF;
  END IF;
  IF outcome IS NOT NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT outcome, NULL::uuid, NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  v_next := g.revision + 1;
  INSERT INTO public.gateway_claims (tenant_id, company_id, pool_id, installation_id, peer_id,
      challenge_id, revision, challenge_digest, installation_generation, generation, endpoint,
      peer_identity, identity_kind, transport, protocol, build, modes, capabilities,
      credential_refs, observed_at)
    VALUES (v_tenant, c.company_id, c.pool_id, v_inst, g.id, c.id, v_next, c.challenge_digest,
      c.installation_generation, c.generation, c.endpoint, p_identity, p_identity_kind,
      p_transport, p_protocol, p_build, p_modes, p_capabilities, c.credential_refs, p_observed_at);
  UPDATE public.gateway_challenges SET state = 'claimed', closed_at = now()
   WHERE tenant_id = v_tenant AND id = c.id;
  UPDATE public.gateway_peers SET status = 'paired', revision = v_next, updated_at = now()
   WHERE tenant_id = v_tenant AND id = g.id;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT 'claimed'::text, g.id, v_next, g.generation, c.installation_generation;
END $$;
REVOKE ALL ON FUNCTION auth.worker_gateway_claim(text, uuid, uuid, text, text, boolean, text, text,
  text, text, text, jsonb, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_gateway_claim(text, uuid, uuid, text, text, boolean, text,
  text, text, text, text, jsonb, jsonb, timestamptz) TO app_runtime;

/*
 * The paired routes of the installation the credential resolves to (never the shared token):
 * each paired route with its pinned tuple. No row: 401. One `mismatch` row; otherwise one `ok`
 * row per route, or a single `ok` row with nulls when there is none.
 */
CREATE FUNCTION auth.worker_gateway_routes(p_token_sha256 text, p_installation uuid)
  RETURNS TABLE (outcome text, peer_id uuid, endpoint text, revision integer, generation integer,
                 installation_generation integer, peer_identity text, identity_kind text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_pool uuid; v_tenant uuid; v_inst uuid; v_version integer; v_any boolean := false; r record;
BEGIN
  SELECT p.pool_id, p.tenant_id, p.installation_id INTO v_pool, v_tenant, v_inst
    FROM public.worker_pool_principal(p_token_sha256) p;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL OR p_installation IS NULL OR v_inst <> p_installation THEN
    RETURN QUERY SELECT 'mismatch'::text, NULL::uuid, NULL::text, NULL::integer, NULL::integer,
      NULL::integer, NULL::text, NULL::text;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'gateway-worker', true);
  SELECT i.version INTO v_version FROM public.worker_installations i
   WHERE i.tenant_id = v_tenant AND i.id = v_inst;
  FOR r IN
    SELECT g.id, g.endpoint AS ep, g.revision AS rev, g.generation AS gen, k.peer_identity AS ident,
           k.identity_kind AS kind
      FROM public.gateway_peers g
      JOIN public.gateway_claims k
        ON k.tenant_id = g.tenant_id AND k.peer_id = g.id AND k.revision = g.revision
     WHERE g.tenant_id = v_tenant AND g.installation_id = v_inst AND g.status = 'paired'
     ORDER BY g.created_at, g.id
     LIMIT 50
  LOOP
    v_any := true;
    outcome := 'ok'; peer_id := r.id; endpoint := r.ep; revision := r.rev; generation := r.gen;
    installation_generation := v_version; peer_identity := r.ident; identity_kind := r.kind;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.definer', '', true);
  IF NOT v_any THEN
    RETURN QUERY SELECT 'ok'::text, NULL::uuid, NULL::text, NULL::integer, NULL::integer,
      NULL::integer, NULL::text, NULL::text;
  END IF;
END $$;
REVOKE ALL ON FUNCTION auth.worker_gateway_routes(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_gateway_routes(text, uuid) TO app_runtime;

/*
 * One reconnect observation of a route by its installation, checked against the fence at the
 * pinned (revision, generation, installation generation). No row: 401. `outcome`: `recorded`
 * (the route may be used), `fenced` with `reason` (a fence reason, or `identity_changed` when the
 * observed identity is not the pinned one: recorded as such), `mismatch`, `unknown_route`,
 * `invalid_time` or `invalid`. Keeps the ten latest reports of each route.
 */
CREATE FUNCTION auth.worker_gateway_connection(
  p_token_sha256 text, p_installation uuid, p_peer uuid, p_revision integer, p_generation integer,
  p_installation_generation integer, p_outcome text, p_identity text, p_observed_at timestamptz)
  RETURNS TABLE (outcome text, reason text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_inst uuid; g public.gateway_peers;
  v_pinned text; v_reason text; v_changed boolean := false;
BEGIN
  IF p_installation IS NULL OR p_peer IS NULL OR p_revision IS NULL OR p_generation IS NULL
     OR p_installation_generation IS NULL OR p_observed_at IS NULL OR p_outcome IS NULL
     OR p_outcome NOT IN ('connected','unreachable','credentialsRequired')
     OR (p_identity IS NOT NULL AND p_identity !~ '^sha256:[0-9a-f]{64}$')
     OR (p_outcome = 'connected' AND p_identity IS NULL) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::text;
    RETURN;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.company_id, r.installation_id
    INTO v_pool, v_tenant, v_company, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  IF v_inst IS NULL OR v_inst <> p_installation THEN
    RETURN QUERY SELECT 'mismatch'::text, NULL::text;
    RETURN;
  END IF;
  IF p_observed_at > now() + interval '1 minute' OR p_observed_at < now() - interval '10 minutes' THEN
    RETURN QUERY SELECT 'invalid_time'::text, NULL::text;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'gateway-worker', true);
  SELECT x.* INTO g FROM public.gateway_peers x
   WHERE x.tenant_id = v_tenant AND x.id = p_peer AND x.installation_id = v_inst FOR SHARE;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT 'unknown_route'::text, NULL::text;
    RETURN;
  END IF;
  v_reason := public.gateway_route_fence(p_peer, p_revision, p_generation, p_installation_generation);
  IF v_reason IS NULL AND p_outcome = 'connected' THEN
    SELECT k.peer_identity INTO v_pinned FROM public.gateway_claims k
     WHERE k.tenant_id = v_tenant AND k.peer_id = p_peer AND k.revision = p_revision;
    IF v_pinned IS DISTINCT FROM p_identity THEN
      v_changed := true;
      v_reason := 'identity_changed';
    END IF;
  END IF;
  INSERT INTO public.gateway_connection_reports (tenant_id, company_id, pool_id, installation_id,
      peer_id, revision, generation, installation_generation, outcome, fence_reason,
      observed_identity, observed_at)
    VALUES (v_tenant, g.company_id, g.pool_id, v_inst, p_peer, p_revision, p_generation,
      p_installation_generation,
      -- A newly observed identity is recorded as such; it fences the route until fresh pairing.
      CASE WHEN v_changed THEN 'identityChanged' WHEN v_reason IS NOT NULL THEN 'fenced'
           ELSE p_outcome END,
      CASE WHEN v_changed THEN NULL ELSE v_reason END,
      p_identity, p_observed_at);
  DELETE FROM public.gateway_connection_reports d
   WHERE d.tenant_id = v_tenant AND d.peer_id = p_peer
     AND d.id NOT IN (SELECT k.id FROM public.gateway_connection_reports k
                       WHERE k.tenant_id = v_tenant AND k.peer_id = p_peer
                       ORDER BY k.received_at DESC, k.id DESC LIMIT 10);
  PERFORM set_config('app.definer', '', true);
  IF v_reason IS NOT NULL THEN
    RETURN QUERY SELECT 'fenced'::text, v_reason;
  ELSE
    RETURN QUERY SELECT 'recorded'::text, NULL::text;
  END IF;
END $$;
REVOKE ALL ON FUNCTION auth.worker_gateway_connection(text, uuid, uuid, integer, integer, integer,
  text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_gateway_connection(text, uuid, uuid, integer, integer, integer,
  text, text, timestamptz) TO app_runtime;
