/**
 * ADR-0241 amendment (Cowork slice 21 follow-up; cross-references ADR-0232): resolve provider
 * ingress before tenant context, and record pairing decisions for every provider.
 *
 * - `auth.channel_account_endpoint_target(text, uuid)`: the only unauthenticated read of a
 *   non-Telegram account. It matches the exact provider and account ID (a Telegram account is
 *   never returned: Telegram keeps `auth.telegram_endpoint_target`) and returns routing metadata,
 *   the external account identity, status and credential **references** only. Owned by
 *   `aicos_owner`, fixed `search_path`, scoped definer setting restored on exit, `app_runtime`-only
 *   execute. Promoted unchanged from the prototype slice 21 tests installed.
 * - `channel_pairing_decisions` was Telegram-shaped (a bot was required), so approving a
 *   non-Telegram claim could not record its receipt. It now names the provider, the account and
 *   the account-scoped actor and conversation references of the decision. Existing rows keep
 *   their IDs, bot, numeric IDs, decision, decider, timestamp and binding revision; the new
 *   columns are backfilled from their challenge and binding. A rejection before any claim has no
 *   actor or conversation. A trigger keeps each receipt consistent with its challenge's tenant,
 *   company, provider and account, its binding, and the kind of each reference.
 * - `channel_pairing_record()` writes the provider-neutral receipt for approve, reject and remove,
 *   keeping immutability, RLS (the decider is the acting person) and disconnect fencing.
 */
ALTER TABLE channel_pairing_decisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_binding_challenges NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_bindings NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_accounts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_external_ids NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------ ingress endpoint resolver
CREATE FUNCTION auth.channel_account_endpoint_target(p_provider text, p_account uuid)
  RETURNS TABLE (tenant_id uuid, company_id uuid, account_id uuid, external_account_id text,
                 credential_refs jsonb, status text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := current_setting('app.definer', true);
BEGIN
  PERFORM set_config('app.definer', 'channel-identity', true);
  RETURN QUERY SELECT a.tenant_id, a.company_id, a.id, a.external_account_id, a.credential_refs,
                      a.status
                 FROM public.channel_accounts a
                WHERE a.id = p_account AND a.provider = p_provider AND a.provider <> 'telegram';
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
END $$;
ALTER FUNCTION auth.channel_account_endpoint_target(text, uuid) OWNER TO aicos_owner;
REVOKE ALL ON FUNCTION auth.channel_account_endpoint_target(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.channel_account_endpoint_target(text, uuid) TO app_runtime;

-- ------------------------------------------------------------ provider-scoped pairing receipts
ALTER TABLE channel_pairing_decisions
  ADD COLUMN provider text,
  ADD COLUMN account_id uuid,
  ADD COLUMN actor_ref_id uuid,
  ADD COLUMN conversation_ref_id uuid,
  ALTER COLUMN bot_id DROP NOT NULL;

ALTER TABLE channel_pairing_decisions DISABLE TRIGGER USER;
UPDATE channel_pairing_decisions d
   SET provider = c.provider,
       account_id = c.account_id,
       actor_ref_id = coalesce(
         (SELECT b.actor_ref_id FROM channel_bindings b
           WHERE b.tenant_id = d.tenant_id AND b.id = d.binding_id),
         c.claimed_actor_ref_id,
         (SELECT x.id FROM channel_external_ids x
           WHERE x.tenant_id = d.tenant_id AND x.account_id = c.account_id AND x.kind = 'actor'
             AND x.external_id = d.external_user_id::text)),
       conversation_ref_id = coalesce(
         (SELECT b.conversation_ref_id FROM channel_bindings b
           WHERE b.tenant_id = d.tenant_id AND b.id = d.binding_id),
         c.claimed_conversation_ref_id,
         (SELECT x.id FROM channel_external_ids x
           WHERE x.tenant_id = d.tenant_id AND x.account_id = c.account_id
             AND x.kind = 'conversation' AND x.external_id = d.chat_id::text))
  FROM channel_binding_challenges c
 WHERE c.tenant_id = d.tenant_id AND c.id = d.challenge_id;
ALTER TABLE channel_pairing_decisions ENABLE TRIGGER USER;

ALTER TABLE channel_pairing_decisions
  ALTER COLUMN provider SET NOT NULL,
  ALTER COLUMN account_id SET NOT NULL,
  ADD CONSTRAINT channel_pairing_decisions_provider CHECK (public.channel_provider_valid(provider)),
  ADD CONSTRAINT channel_pairing_decisions_telegram CHECK ((provider = 'telegram') = (bot_id IS NOT NULL)
    AND (bot_id IS NULL OR account_id = bot_id)
    AND (provider = 'telegram' OR (external_user_id IS NULL AND chat_id IS NULL))),
  -- An approval or removal names the bound identity; a rejection names the claim, if any.
  ADD CONSTRAINT channel_pairing_decisions_identity CHECK (
    (actor_ref_id IS NULL) = (conversation_ref_id IS NULL)
    AND (decision = 'rejected' OR actor_ref_id IS NOT NULL)),
  ADD CONSTRAINT channel_pairing_decisions_account
    FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES channel_accounts (tenant_id, company_id, id),
  ADD CONSTRAINT channel_pairing_decisions_actor_ref
    FOREIGN KEY (tenant_id, company_id, actor_ref_id)
    REFERENCES channel_external_ids (tenant_id, company_id, id),
  ADD CONSTRAINT channel_pairing_decisions_conversation_ref
    FOREIGN KEY (tenant_id, company_id, conversation_ref_id)
    REFERENCES channel_external_ids (tenant_id, company_id, id);
CREATE INDEX channel_pairing_decisions_account
  ON channel_pairing_decisions (tenant_id, account_id, decided_at DESC);

-- A receipt is of its challenge's provider account, its binding, and references of that account
-- and of the right kind. Runs as the deciding person: the challenge and binding it checks are
-- the ones that person may see (their own, or the company's for an owner or admin).
CREATE FUNCTION public.channel_pairing_decision_check() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_ok boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM public.channel_binding_challenges c
     WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND c.id = NEW.challenge_id
       AND c.provider = NEW.provider AND c.account_id = NEW.account_id
       AND c.bot_id IS NOT DISTINCT FROM NEW.bot_id)
    AND (NEW.binding_id IS NULL OR EXISTS (
      SELECT 1 FROM public.channel_bindings b
       WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.binding_id
         AND b.challenge_id = NEW.challenge_id AND b.provider = NEW.provider
         AND b.account_id = NEW.account_id AND b.actor_ref_id = NEW.actor_ref_id
         AND b.conversation_ref_id = NEW.conversation_ref_id))
    AND public.channel_ref_matches(NEW.tenant_id, NEW.actor_ref_id, NEW.account_id, 'actor')
    AND public.channel_ref_matches(NEW.tenant_id, NEW.conversation_ref_id, NEW.account_id,
                                   'conversation')
    INTO v_ok;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a pairing decision is of its challenge''s account, binding and identity'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.channel_pairing_decision_check() FROM PUBLIC;
CREATE TRIGGER channel_pairing_decisions_check BEFORE INSERT ON channel_pairing_decisions
  FOR EACH ROW EXECUTE FUNCTION public.channel_pairing_decision_check();

-- 0226's receipt trigger, now provider-neutral (Telegram rows still carry the bot and numeric IDs).
CREATE OR REPLACE FUNCTION channel_pairing_record() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'channel_bindings' THEN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO channel_pairing_decisions (tenant_id, company_id, provider, account_id, bot_id,
          challenge_id, binding_id, decision, external_user_id, chat_id, actor_ref_id,
          conversation_ref_id, binding_revision, decided_by)
        VALUES (NEW.tenant_id, NEW.company_id, NEW.provider, NEW.account_id, NEW.bot_id,
          NEW.challenge_id, NEW.id, 'approved', NEW.external_user_id, NEW.chat_id,
          NEW.actor_ref_id, NEW.conversation_ref_id, NEW.revision, auth.current_user_id());
    ELSIF OLD.status = 'active' AND NEW.status = 'disconnected' THEN
      INSERT INTO channel_pairing_decisions (tenant_id, company_id, provider, account_id, bot_id,
          challenge_id, binding_id, decision, external_user_id, chat_id, actor_ref_id,
          conversation_ref_id, binding_revision, decided_by)
        VALUES (NEW.tenant_id, NEW.company_id, NEW.provider, NEW.account_id, NEW.bot_id,
          NEW.challenge_id, NEW.id, 'removed', NEW.external_user_id, NEW.chat_id,
          NEW.actor_ref_id, NEW.conversation_ref_id, NEW.revision, NEW.disconnected_by);
      -- Unbind fences every queued file return of this binding in the same transaction.
      UPDATE channel_return_attempts SET state = 'fenced', reason = 'binding_disconnected',
          finished_at = now()
        WHERE binding_id = NEW.id AND state = 'queued';
      UPDATE channel_return_attempts SET in_flight_at_disconnect = true
        WHERE binding_id = NEW.id AND state = 'sending';
    END IF;
  ELSIF OLD.state IS DISTINCT FROM 'rejected' AND NEW.state = 'rejected' THEN
    INSERT INTO channel_pairing_decisions (tenant_id, company_id, provider, account_id, bot_id,
        challenge_id, decision, external_user_id, chat_id, actor_ref_id, conversation_ref_id,
        decided_by)
      VALUES (NEW.tenant_id, NEW.company_id, NEW.provider, NEW.account_id, NEW.bot_id, NEW.id,
        'rejected', NEW.external_user_id, NEW.chat_id, NEW.claimed_actor_ref_id,
        NEW.claimed_conversation_ref_id, auth.current_user_id());
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION channel_pairing_record() FROM PUBLIC;

GRANT INSERT (provider, account_id, actor_ref_id, conversation_ref_id)
  ON channel_pairing_decisions TO app_runtime;

ALTER TABLE channel_pairing_decisions FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_binding_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_bindings FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_external_ids FORCE ROW LEVEL SECURITY;
