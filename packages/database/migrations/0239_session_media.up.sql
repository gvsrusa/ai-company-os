/**
 * ADR-0245 (Cowork 14g): media and transcript custody, and the shared media/output-custody
 * section agreed for Batch 6 (BATCH6.md "Batch 5 follow-ups and integration decisions").
 *
 * Part 1 - session media (14g)
 *
 * - `cowork_session_media`: one staged handle per upload or recording, owned by the person who
 *   made it, inside one session they hold a role on. It records the sniffed type, size, digest,
 *   image dimensions or measured audio duration, the source (`file` or `recording`, which needs
 *   an explicit opt-in) and the privacy class (`privateOnly` never goes to a cloud destination).
 *   States: `staged` (personal, expires 24 hours after intake) -> `sent` (pinned to one session
 *   message, readable by the session's role holders) | `discarded` | `expired`; `sent` ->
 *   `revoked`. Disposed rows keep only content-free facts (digest, size, type).
 * - `cowork_session_media_bytes`: the bytes, apart from the handle, so disposal removes them
 *   while the receipt keeps the digest.
 * - `cowork_session_media_consents`: each reviewed preview (immutable): the destination, location,
 *   model, estimate/cap and retention the person saw for one purpose (`send` or `transcribe`),
 *   and the digest that binds a confirmation to exactly that review. A changed destination or
 *   audience yields another digest, so an older consent no longer confirms anything.
 * - `cowork_session_media_transcriptions`: transcription attempts and the draft transcript and
 *   its revision. With no qualified speech backend an attempt is recorded `unavailable`: no byte
 *   left, nothing was charged, and that is what the person is shown.
 * - `cowork_session_media_disposals`: content-free disposal receipts (discard, expiry, revoke,
 *   session purge) with a verification that no byte row survived. Kept 90 days; they do not go
 *   with the session.
 *
 * Disposal runs only in the definer functions below. `auth.cowork_session_media_expire` is the
 * crash-safe sweeper: anything still staged past its deadline is disposed by whichever API
 * instance runs it next, whatever happened to the request that staged it.
 *
 * Part 2 - shared output custody (artifact production, ADR-0238 extended)
 *
 * Typed job formats beyond `xlsx`, qualified locations with their reference, several identified
 * outputs per role, permitted artifact kind/MIME and output role/MIME pairs, per-output losses
 * and reader observations bound to the delivered digest. Existing XLSX jobs, outputs, receipts
 * and their download URLs keep their meaning: every new column has a default that describes an
 * existing row, and the legacy roles keep exactly one output (ordinal 0).
 */

-- ============================================================================ part 1: media
CREATE TABLE cowork_session_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  user_id uuid NOT NULL,
  client_upload_id uuid NOT NULL,
  modality text NOT NULL CHECK (modality IN ('image', 'audio')),
  source text NOT NULL CHECK (source IN ('file', 'recording')),
  recording_opt_in boolean NOT NULL DEFAULT false,
  privacy_class text NOT NULL CHECK (privacy_class IN ('standard', 'privateOnly')),
  file_name text CHECK (char_length(file_name) BETWEEN 1 AND 200),
  declared_type text NOT NULL CHECK (char_length(declared_type) BETWEEN 3 AND 100),
  sniffed_type text NOT NULL CHECK (sniffed_type IN (
    'image/png', 'image/jpeg', 'image/webp', 'image/gif',
    'audio/wav', 'audio/ogg', 'audio/webm', 'audio/mpeg', 'audio/mp4')),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 524288),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  width integer CHECK (width BETWEEN 1 AND 8192),
  height integer CHECK (height BETWEEN 1 AND 8192),
  duration_ms integer CHECK (duration_ms BETWEEN 0 AND 600000),
  state text NOT NULL DEFAULT 'staged'
    CHECK (state IN ('staged', 'sent', 'discarded', 'expired', 'revoked')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  consent_revision integer NOT NULL DEFAULT 0 CHECK (consent_revision >= 0),
  message_id uuid,
  sent_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  disposed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, session_id, id),
  CONSTRAINT cowork_session_media_client
    UNIQUE (tenant_id, session_id, user_id, client_upload_id),
  CHECK (split_part(sniffed_type, '/', 1) = modality),
  CHECK ((modality = 'image') = (width IS NOT NULL AND height IS NOT NULL)),
  CHECK (modality = 'audio' OR duration_ms IS NULL),
  -- Recording needs its own opt-in; only audio is recorded.
  CHECK (source = 'file' OR (modality = 'audio' AND recording_opt_in)),
  CHECK ((state IN ('sent', 'revoked')) = (message_id IS NOT NULL AND sent_at IS NOT NULL)),
  CHECK ((state IN ('discarded', 'expired', 'revoked')) = (disposed_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, message_id)
    REFERENCES cowork_session_messages (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX cowork_session_media_session_idx
  ON cowork_session_media (tenant_id, session_id, created_at, id);
CREATE INDEX cowork_session_media_expiry_idx
  ON cowork_session_media (expires_at) WHERE state = 'staged';

CREATE TABLE cowork_session_media_bytes (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  media_id uuid NOT NULL,
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 524288),
  PRIMARY KEY (tenant_id, media_id),
  FOREIGN KEY (tenant_id, session_id, media_id)
    REFERENCES cowork_session_media (tenant_id, session_id, id) ON DELETE CASCADE
);
CREATE TRIGGER cowork_session_media_bytes_immutable BEFORE UPDATE ON cowork_session_media_bytes
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE cowork_session_media_consents (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  media_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  purpose text NOT NULL CHECK (purpose IN ('send', 'transcribe')),
  user_id uuid NOT NULL,
  destination jsonb NOT NULL CHECK (jsonb_typeof(destination) = 'object'),
  available boolean NOT NULL,
  refusal_code text CHECK (refusal_code ~ '^[a-z_]{1,64}$'),
  consent_digest text NOT NULL CHECK (consent_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, media_id, revision, purpose),
  CHECK (available = (refusal_code IS NULL)),
  FOREIGN KEY (tenant_id, session_id, media_id)
    REFERENCES cowork_session_media (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER cowork_session_media_consents_immutable
  BEFORE UPDATE ON cowork_session_media_consents
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE cowork_session_media_transcriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  media_id uuid NOT NULL,
  user_id uuid NOT NULL,
  client_attempt_id uuid NOT NULL,
  consent_revision integer NOT NULL CHECK (consent_revision > 0),
  consent_digest text NOT NULL CHECK (consent_digest ~ '^sha256:[0-9a-f]{64}$'),
  consent_purpose text NOT NULL DEFAULT 'transcribe' CHECK (consent_purpose = 'transcribe'),
  state text NOT NULL
    CHECK (state IN ('unavailable', 'pending', 'completed', 'failed', 'discarded')),
  code text CHECK (code ~ '^[a-z_]{1,64}$'),
  reason text CHECK (char_length(reason) BETWEEN 1 AND 500),
  backend text CHECK (char_length(backend) BETWEEN 1 AND 200),
  location text CHECK (location IN ('privateLocal', 'configuredEndpoint')),
  destination text CHECK (char_length(destination) BETWEEN 1 AND 300),
  requests_sent smallint NOT NULL DEFAULT 0 CHECK (requests_sent BETWEEN 0 AND 1),
  cap_micros bigint CHECK (cap_micros >= 0),
  settlement text NOT NULL DEFAULT 'none' CHECK (settlement IN ('none', 'free', 'settled', 'ambiguous')),
  settled_micros bigint CHECK (settled_micros >= 0),
  transcript text CHECK (char_length(transcript) <= 20000),
  transcript_revision integer NOT NULL DEFAULT 0 CHECK (transcript_revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT cowork_session_media_transcriptions_client
    UNIQUE (tenant_id, media_id, user_id, client_attempt_id),
  -- Unavailable means nothing left and nothing was charged.
  CHECK (state <> 'unavailable' OR (requests_sent = 0 AND settlement = 'none' AND code IS NOT NULL)),
  CHECK (state <> 'completed' OR transcript IS NOT NULL),
  CHECK (state = 'completed' OR transcript IS NULL),
  CHECK ((state = 'pending') = (completed_at IS NULL)),
  CHECK ((settlement IN ('settled', 'free')) = (settled_micros IS NOT NULL)),
  FOREIGN KEY (tenant_id, session_id, media_id)
    REFERENCES cowork_session_media (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, media_id, consent_revision, consent_purpose)
    REFERENCES cowork_session_media_consents (tenant_id, media_id, revision, purpose),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE cowork_session_media_disposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  -- Plain ids, not foreign keys: the receipt outlives the session and its media (90 days).
  session_id uuid NOT NULL,
  media_id uuid NOT NULL,
  user_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('discarded', 'expired', 'revoked', 'session_purged')),
  modality text NOT NULL CHECK (modality IN ('image', 'audio')),
  sniffed_type text NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  byte_size integer NOT NULL CHECK (byte_size > 0),
  bytes_removed boolean NOT NULL,
  attempts_closed integer NOT NULL DEFAULT 0 CHECK (attempts_closed >= 0),
  disposed_by uuid,
  disposed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, media_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX cowork_session_media_disposals_age_idx ON cowork_session_media_disposals (disposed_at);
CREATE TRIGGER cowork_session_media_disposals_immutable
  BEFORE UPDATE ON cowork_session_media_disposals
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

/*
 * A person's transaction can stage, review and send their own media. Disposal (and anything it
 * implies: removed bytes, closed attempts, a cleared file name) happens only in the custody
 * definer, so a disposal always has its receipt.
 */
CREATE FUNCTION cowork_session_media_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('app.definer', true) = 'cowork-media-custody' THEN
    RETURN NEW;
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state
     AND NOT (OLD.state = 'staged' AND NEW.state = 'sent') THEN
    RAISE EXCEPTION 'media is disposed only through its custody functions' USING ERRCODE = '42501';
  END IF;
  IF OLD.state <> 'staged' AND (NEW.message_id IS DISTINCT FROM OLD.message_id
                                OR NEW.consent_revision IS DISTINCT FROM OLD.consent_revision) THEN
    RAISE EXCEPTION 'only staged media is reviewed or sent' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION cowork_session_media_guard() FROM PUBLIC;
CREATE TRIGGER cowork_session_media_guard BEFORE UPDATE ON cowork_session_media
  FOR EACH ROW EXECUTE FUNCTION cowork_session_media_guard();

-- The person edits only a completed transcript's draft, one revision at a time.
CREATE FUNCTION cowork_session_media_transcription_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('app.definer', true) = 'cowork-media-custody' THEN
    RETURN NEW;
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state OR OLD.state <> 'completed'
     OR NEW.transcript IS NULL OR NEW.transcript_revision <> OLD.transcript_revision + 1 THEN
    RAISE EXCEPTION 'only a completed transcript''s draft is edited' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION cowork_session_media_transcription_guard() FROM PUBLIC;
CREATE TRIGGER cowork_session_media_transcriptions_guard
  BEFORE UPDATE ON cowork_session_media_transcriptions
  FOR EACH ROW EXECUTE FUNCTION cowork_session_media_transcription_guard();

ALTER TABLE cowork_session_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media_bytes ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media_bytes FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media_consents FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media_transcriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media_transcriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media_disposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_media_disposals FORCE ROW LEVEL SECURITY;

-- Staged media is personal; sent (and revoked) media is visible to the session's role holders.
CREATE POLICY cowork_session_media_read ON cowork_session_media FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL
         AND (user_id = auth.current_user_id() OR state IN ('sent', 'revoked')));
CREATE POLICY cowork_session_media_insert ON cowork_session_media FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL
              AND state = 'staged' AND message_id IS NULL AND disposed_at IS NULL
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_media.tenant_id
                             AND s.id = cowork_session_media.session_id
                             AND s.company_id = cowork_session_media.company_id));
CREATE POLICY cowork_session_media_update ON cowork_session_media FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL)
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL);
-- Bytes are as visible as their handle (the subquery is itself row-secured).
CREATE POLICY cowork_session_media_bytes_read ON cowork_session_media_bytes FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_session_media m
                      WHERE m.tenant_id = cowork_session_media_bytes.tenant_id
                        AND m.id = cowork_session_media_bytes.media_id
                        AND m.state IN ('staged', 'sent')));
CREATE POLICY cowork_session_media_bytes_insert ON cowork_session_media_bytes
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM cowork_session_media m
                           WHERE m.tenant_id = cowork_session_media_bytes.tenant_id
                             AND m.id = cowork_session_media_bytes.media_id
                             AND m.session_id = cowork_session_media_bytes.session_id
                             AND m.user_id = auth.current_user_id() AND m.state = 'staged'));
CREATE POLICY cowork_session_media_consents_own ON cowork_session_media_consents
  FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL)
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL);
CREATE POLICY cowork_session_media_transcriptions_own ON cowork_session_media_transcriptions
  FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL)
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL);
-- A receipt: to the person whose media it was, and to role holders of a session still visible.
CREATE POLICY cowork_session_media_disposals_read ON cowork_session_media_disposals
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id()
              OR auth.cowork_session_role(tenant_id, session_id) IS NOT NULL));

-- The custody definer and the 0208/0214 session maintenance run as aicos_owner.
CREATE POLICY cowork_session_media_custody ON cowork_session_media FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_media_bytes_custody ON cowork_session_media_bytes FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_media_consents_custody ON cowork_session_media_consents
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_media_transcriptions_custody ON cowork_session_media_transcriptions
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_media_disposals_custody ON cowork_session_media_disposals
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-media-custody', 'cowork-session-maintenance'));

REVOKE ALL ON cowork_session_media, cowork_session_media_bytes, cowork_session_media_consents,
  cowork_session_media_transcriptions, cowork_session_media_disposals
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, session_id, user_id, client_upload_id, modality, source,
          recording_opt_in, privacy_class, file_name, declared_type, sniffed_type, byte_size,
          digest, width, height, duration_ms),
  UPDATE (state, revision, consent_revision, message_id, sent_at, updated_at)
  ON cowork_session_media TO app_runtime;
GRANT SELECT, INSERT (tenant_id, session_id, media_id, bytes) ON cowork_session_media_bytes TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, session_id, media_id, revision, purpose, user_id, destination, available,
          refusal_code, consent_digest)
  ON cowork_session_media_consents TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, session_id, media_id, user_id, client_attempt_id, consent_revision,
          consent_digest, state, code, reason, backend, location, destination, requests_sent,
          cap_micros, settlement, settled_micros, completed_at),
  UPDATE (transcript, transcript_revision, updated_at)
  ON cowork_session_media_transcriptions TO app_runtime;
GRANT SELECT ON cowork_session_media_disposals TO app_runtime;

/*
 * Dispose of one media item now (internal; callers hold the custody definer setting): remove its
 * bytes, discard any pending or completed transcript (the derived text goes with the bytes),
 * clear its file name, move it to its disposed state and write the receipt, verifying that no
 * byte row is left. Returns the receipt id.
 */
CREATE FUNCTION public.cowork_session_media_dispose_now(
  p_tenant uuid, p_media uuid, p_reason text, p_by uuid
) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  m record; v_closed integer; v_removed boolean; v_receipt uuid;
BEGIN
  SELECT x.* INTO m FROM public.cowork_session_media x
   WHERE x.tenant_id = p_tenant AND x.id = p_media FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  DELETE FROM public.cowork_session_media_bytes b WHERE b.tenant_id = p_tenant AND b.media_id = p_media;
  UPDATE public.cowork_session_media_transcriptions t
     SET state = 'discarded', transcript = NULL, completed_at = coalesce(t.completed_at, now()),
         updated_at = now()
   WHERE t.tenant_id = p_tenant AND t.media_id = p_media AND t.state IN ('pending', 'completed');
  GET DIAGNOSTICS v_closed = ROW_COUNT;
  v_removed := NOT EXISTS (SELECT 1 FROM public.cowork_session_media_bytes b
                            WHERE b.tenant_id = p_tenant AND b.media_id = p_media);
  UPDATE public.cowork_session_media x
     SET state = CASE p_reason WHEN 'revoked' THEN 'revoked'
                               WHEN 'expired' THEN 'expired' ELSE 'discarded' END,
         disposed_at = now(), file_name = NULL, revision = x.revision + 1, updated_at = now()
   WHERE x.tenant_id = p_tenant AND x.id = p_media;
  INSERT INTO public.cowork_session_media_disposals
    (tenant_id, company_id, session_id, media_id, user_id, reason, modality, sniffed_type, digest,
     byte_size, bytes_removed, attempts_closed, disposed_by)
  VALUES (p_tenant, m.company_id, m.session_id, p_media, m.user_id, p_reason, m.modality,
          m.sniffed_type, m.digest, m.byte_size, v_removed, v_closed, p_by)
  RETURNING id INTO v_receipt;
  RETURN v_receipt;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_media_dispose_now(uuid, uuid, text, uuid) FROM PUBLIC;

/*
 * The person discards their staged media (`discarded`) or revokes their sent attachment
 * (`revoked`) at the revision they saw. Returns (code, receipt): `ok`, `missing` (not theirs or
 * not visible), `stale` (another revision) or `state` (already disposed, or the wrong state).
 */
CREATE FUNCTION public.cowork_session_media_discard(p_media uuid, p_expected integer, p_reason text)
  RETURNS TABLE (code text, receipt_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_tenant uuid := auth.current_tenant_id();
  m record; v_receipt uuid;
BEGIN
  IF v_tenant IS NULL OR NOT auth.is_active_member() OR p_reason NOT IN ('discarded', 'revoked') THEN
    RETURN QUERY SELECT 'missing'::text, NULL::uuid;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'cowork-media-custody', true);
  SELECT x.* INTO m FROM public.cowork_session_media x
   WHERE x.tenant_id = v_tenant AND x.id = p_media FOR UPDATE;
  IF NOT FOUND OR m.user_id IS DISTINCT FROM auth.current_user_id()
     OR auth.cowork_session_role(v_tenant, m.session_id) IS NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'missing'::text, NULL::uuid;
    RETURN;
  END IF;
  IF m.revision <> p_expected THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'stale'::text, NULL::uuid;
    RETURN;
  END IF;
  IF (p_reason = 'discarded' AND m.state <> 'staged') OR (p_reason = 'revoked' AND m.state <> 'sent') THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'state'::text, NULL::uuid;
    RETURN;
  END IF;
  v_receipt := public.cowork_session_media_dispose_now(v_tenant, p_media, p_reason, auth.current_user_id());
  PERFORM set_config('app.definer', v_prev, true);
  RETURN QUERY SELECT 'ok'::text, v_receipt;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_media_discard(uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cowork_session_media_discard(uuid, integer, text) TO app_runtime;

/*
 * The sweeper (any API instance, no tenant context): dispose of up to `p_limit` staged media past
 * their 24-hour deadline, whichever request staged them and whatever became of it; drop disposal
 * receipts older than 90 days and disposed staged handles older than 90 days. Content-free: it
 * returns only how many items it disposed.
 */
CREATE FUNCTION auth.cowork_session_media_expire(p_limit integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  r record; v_count integer := 0;
BEGIN
  PERFORM set_config('app.definer', 'cowork-media-custody', true);
  FOR r IN
    SELECT x.tenant_id, x.id FROM public.cowork_session_media x
     WHERE x.state = 'staged' AND x.expires_at <= now()
     ORDER BY x.expires_at
     LIMIT greatest(1, least(coalesce(p_limit, 50), 500))
     FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.cowork_session_media_dispose_now(r.tenant_id, r.id, 'expired', NULL);
    v_count := v_count + 1;
  END LOOP;
  DELETE FROM public.cowork_session_media_disposals d WHERE d.disposed_at < now() - interval '90 days';
  DELETE FROM public.cowork_session_media x
   WHERE x.state IN ('discarded', 'expired') AND x.disposed_at < now() - interval '90 days';
  PERFORM set_config('app.definer', v_prev, true);
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION auth.cowork_session_media_expire(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.cowork_session_media_expire(integer) TO app_runtime;

-- Media that goes with its session (the 0208/0214 purge) still leaves its receipt.
CREATE FUNCTION public.cowork_session_media_purged() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), '');
BEGIN
  IF OLD.state IN ('staged', 'sent') THEN
    PERFORM set_config('app.definer', 'cowork-media-custody', true);
    INSERT INTO public.cowork_session_media_disposals
      (tenant_id, company_id, session_id, media_id, user_id, reason, modality, sniffed_type,
       digest, byte_size, bytes_removed, disposed_by)
    VALUES (OLD.tenant_id, OLD.company_id, OLD.session_id, OLD.id, OLD.user_id, 'session_purged',
            OLD.modality, OLD.sniffed_type, OLD.digest, OLD.byte_size, true, NULL)
    ON CONFLICT (tenant_id, media_id) DO NOTHING;
    PERFORM set_config('app.definer', v_prev, true);
  END IF;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_media_purged() FROM PUBLIC;
CREATE TRIGGER cowork_session_media_purged AFTER DELETE ON cowork_session_media
  FOR EACH ROW EXECUTE FUNCTION public.cowork_session_media_purged();

-- ================================================================ part 2: output custody
-- Artifacts: the new output kinds and media types, each kind with its permitted types. Legacy
-- kinds and the 0228 workbook pairing are unchanged.
ALTER TABLE artifacts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE artifacts DROP CONSTRAINT artifacts_kind_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_kind_check
  CHECK (kind IN ('screenshot','test_log','diff','file_content','prototype','data_export',
                  'workbook','workbook_csv',
                  'production_image','document','form','deck','markdown','pdf','display'))
  NOT VALID;
ALTER TABLE artifacts DROP CONSTRAINT artifacts_content_type_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_content_type_check
  CHECK (content_type IN ('image/png','text/plain; charset=utf-8','text/html; charset=utf-8',
                          'text/csv; charset=utf-8',
                          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                          'image/jpeg','image/webp',
                          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                          'text/markdown; charset=utf-8','application/pdf'))
  NOT VALID;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_production_type CHECK (
  CASE kind
    WHEN 'production_image' THEN content_type IN ('image/png','image/jpeg','image/webp')
    WHEN 'document' THEN content_type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    WHEN 'form' THEN content_type IN ('application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                                      'application/pdf')
    WHEN 'deck' THEN content_type = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    WHEN 'markdown' THEN content_type = 'text/markdown; charset=utf-8'
    WHEN 'pdf' THEN content_type = 'application/pdf'
    WHEN 'display' THEN content_type IN ('image/png','application/pdf')
    -- A legacy kind never carries one of the new media types.
    ELSE content_type NOT IN ('image/jpeg','image/webp',
                              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                              'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                              'text/markdown; charset=utf-8','application/pdf')
  END
) NOT VALID;
ALTER TABLE artifacts FORCE ROW LEVEL SECURITY;

-- Jobs: typed formats and qualified locations (a non-platform location names its installation
-- or endpoint). Existing rows are `xlsx` at `platform_network_denied` without a reference.
ALTER TABLE artifact_production_jobs DROP CONSTRAINT artifact_production_jobs_format_check;
ALTER TABLE artifact_production_jobs ADD CONSTRAINT artifact_production_jobs_format_check
  CHECK (format IN ('xlsx','image','docx','pptx','markdown','pdf','conversion'));
ALTER TABLE artifact_production_jobs DROP CONSTRAINT artifact_production_jobs_location_check;
ALTER TABLE artifact_production_jobs ADD CONSTRAINT artifact_production_jobs_location_check
  CHECK (location IN ('platform_network_denied','private_installation','configured_endpoint'));
ALTER TABLE artifact_production_jobs ADD COLUMN location_ref uuid;
ALTER TABLE artifact_production_jobs ADD CONSTRAINT artifact_production_jobs_location_ref
  CHECK ((location = 'platform_network_denied') = (location_ref IS NULL));

-- Outputs: identified members per role, permitted role/type pairs and stated losses.
ALTER TABLE artifact_production_outputs ADD COLUMN ordinal integer NOT NULL DEFAULT 0
  CHECK (ordinal BETWEEN 0 AND 99);
ALTER TABLE artifact_production_outputs ADD COLUMN output_key text
  CHECK (output_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$');
ALTER TABLE artifact_production_outputs ADD COLUMN losses jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(losses) = 'array' AND jsonb_array_length(losses) <= 500);
ALTER TABLE artifact_production_outputs DROP CONSTRAINT artifact_production_outputs_role_check;
ALTER TABLE artifact_production_outputs ADD CONSTRAINT artifact_production_outputs_role_check
  CHECK (role IN ('workbook','csv','image','document','form','deck','markdown','pdf','display'));
ALTER TABLE artifact_production_outputs DROP CONSTRAINT artifact_production_outputs_mime_check;
ALTER TABLE artifact_production_outputs ADD CONSTRAINT artifact_production_outputs_mime_check
  CHECK (mime IN ('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                  'text/csv; charset=utf-8','image/png','image/jpeg','image/webp',
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                  'text/markdown; charset=utf-8','application/pdf'));
-- Replaces the 0228 workbook-only pairing with every permitted pair (the workbook pair is kept).
ALTER TABLE artifact_production_outputs DROP CONSTRAINT artifact_production_outputs_check;
ALTER TABLE artifact_production_outputs ADD CONSTRAINT artifact_production_outputs_role_mime CHECK (
  CASE role
    WHEN 'workbook' THEN mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    WHEN 'csv' THEN mime = 'text/csv; charset=utf-8'
    WHEN 'image' THEN mime IN ('image/png','image/jpeg','image/webp')
    WHEN 'document' THEN mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    WHEN 'form' THEN mime IN ('application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                              'application/pdf')
    WHEN 'deck' THEN mime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    WHEN 'markdown' THEN mime = 'text/markdown; charset=utf-8'
    WHEN 'pdf' THEN mime = 'application/pdf'
    WHEN 'display' THEN mime IN ('image/png','application/pdf')
    ELSE false
  END);
-- One output per legacy role (the single-role download URL); identified members otherwise.
ALTER TABLE artifact_production_outputs
  DROP CONSTRAINT artifact_production_outputs_tenant_id_job_id_role_key;
ALTER TABLE artifact_production_outputs ADD CONSTRAINT artifact_production_outputs_member
  UNIQUE (tenant_id, job_id, role, ordinal);
ALTER TABLE artifact_production_outputs ADD CONSTRAINT artifact_production_outputs_legacy_single
  CHECK (role NOT IN ('workbook','csv') OR ordinal = 0);
CREATE UNIQUE INDEX artifact_production_outputs_key
  ON artifact_production_outputs (tenant_id, job_id, role, output_key) WHERE output_key IS NOT NULL;
-- What a reader or validator observed is bound to the exact delivered digest.
ALTER TABLE artifact_production_outputs ADD CONSTRAINT artifact_production_outputs_digest
  UNIQUE (tenant_id, company_id, id, sha256);

/* An output's role must be one its job's format produces. */
CREATE FUNCTION artifact_production_output_role_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_format text;
BEGIN
  SELECT j.format INTO v_format FROM public.artifact_production_jobs j
   WHERE j.tenant_id = NEW.tenant_id AND j.id = NEW.job_id;
  IF v_format IS NULL OR NOT (NEW.role = ANY (CASE v_format
      WHEN 'xlsx' THEN ARRAY['workbook','csv']
      WHEN 'image' THEN ARRAY['image','display']
      WHEN 'docx' THEN ARRAY['document','form','display']
      WHEN 'pptx' THEN ARRAY['deck','display']
      WHEN 'markdown' THEN ARRAY['markdown','display']
      WHEN 'pdf' THEN ARRAY['pdf','form','display']
      WHEN 'conversion' THEN ARRAY['document','markdown','pdf','display']
      ELSE ARRAY[]::text[] END)) THEN
    RAISE EXCEPTION 'output role % is not produced by a % job', NEW.role, coalesce(v_format, '(none)')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION artifact_production_output_role_guard() FROM PUBLIC;
CREATE TRIGGER artifact_production_outputs_role_guard BEFORE INSERT ON artifact_production_outputs
  FOR EACH ROW EXECUTE FUNCTION artifact_production_output_role_guard();

-- Validations: one per output (was one per job), bound to the output's digest.
ALTER TABLE artifact_production_validations
  DROP CONSTRAINT artifact_production_validations_tenant_id_job_id_key;
ALTER TABLE artifact_production_validations ADD CONSTRAINT artifact_production_validations_output
  UNIQUE (tenant_id, job_id, output_id);
ALTER TABLE artifact_production_validations ADD CONSTRAINT artifact_production_validations_digest
  FOREIGN KEY (tenant_id, company_id, output_id, output_sha256)
  REFERENCES artifact_production_outputs (tenant_id, company_id, id, sha256) NOT VALID;

-- Reader receipts: a typed operation, a generic observation and stated losses, bound to the
-- delivered digest. Existing receipts are the workbook recalculate/edit/reopen operation.
ALTER TABLE artifact_production_reader_receipts ADD COLUMN operation text NOT NULL
  DEFAULT 'workbook_recalculate_edit_reopen'
  CHECK (operation IN ('workbook_recalculate_edit_reopen','open_render','edit_reopen',
                       'extract_text','fill_form','compare_pages'));
ALTER TABLE artifact_production_reader_receipts ADD COLUMN observation jsonb NOT NULL
  DEFAULT '{}'::jsonb CHECK (jsonb_typeof(observation) = 'object');
ALTER TABLE artifact_production_reader_receipts ADD COLUMN losses jsonb NOT NULL
  DEFAULT '[]'::jsonb CHECK (jsonb_typeof(losses) = 'array' AND jsonb_array_length(losses) <= 500);
ALTER TABLE artifact_production_reader_receipts ALTER COLUMN recalculated DROP NOT NULL;
ALTER TABLE artifact_production_reader_receipts ALTER COLUMN edit_reopen DROP NOT NULL;
ALTER TABLE artifact_production_reader_receipts ADD CONSTRAINT artifact_production_reader_receipts_workbook
  CHECK (operation <> 'workbook_recalculate_edit_reopen'
         OR (recalculated IS NOT NULL AND edit_reopen IS NOT NULL));
ALTER TABLE artifact_production_reader_receipts ADD CONSTRAINT artifact_production_reader_receipts_digest
  FOREIGN KEY (tenant_id, company_id, output_id, output_sha256)
  REFERENCES artifact_production_outputs (tenant_id, company_id, id, sha256) NOT VALID;

GRANT INSERT (location_ref) ON artifact_production_jobs TO app_runtime;
GRANT INSERT (ordinal, output_key, losses) ON artifact_production_outputs TO app_runtime;
GRANT INSERT (operation, observation, losses) ON artifact_production_reader_receipts TO app_runtime;
