/**
 * ADR-0231 addendum 2 (Cowork 19c): routines from presets or conversation history, Run now and
 * the per-conversation occurrence ledger.
 *
 * - `routines` gains where a recurring routine came from, written once at creation and never
 *   changed: the conversation it was created from (`session_id`, an id and not a foreign key, as
 *   with 0225's continuing context: sessions are purged under their own retention), the schedule
 *   preset and revision with its parameters, and, for a routine drafted from history, the
 *   ordered references to the selected messages (id, sequence, content digest, redaction ranges)
 *   with the digest of the reviewed selection. Message text is never stored here. A conversation
 *   may hold many routines; each keeps its own revisions, authority, caps and ledger. A routine
 *   names a conversation only if its creator can read it (restrictive policy).
 * - `routine_occurrences` gains `origin` (`scheduled` or `manual`) and, for a manual occurrence,
 *   the requester, the request key and the digest of the request. A manual occurrence (Run now)
 *   is uniquely identified by its routine and request key. It is written by the tenant's service
 *   principal already decided (`fired` with its task and run, or `denied` with why) in the same
 *   transaction that creates the task and run and holds the routine row lock the scheduler
 *   takes, so the same sponsor and cap ledger decides it. It is never `scheduled`: the one
 *   waiting occurrence, the scheduler's lease and the schedule cursor are untouched by it. A
 *   `catch_up` occurrence remains a scheduled occurrence fired late (`late`).
 */

-- Adding constraints validates existing rows as the owner, which FORCE RLS would refuse; it is
-- restored at the end of this migration.
ALTER TABLE routines NO FORCE ROW LEVEL SECURITY;
ALTER TABLE routine_occurrences NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ routines: provenance
ALTER TABLE routines
  ADD COLUMN session_id uuid,
  ADD COLUMN source_kind text CHECK (source_kind IN ('preset','history')),
  ADD COLUMN preset_id text CHECK (preset_id ~ '^[a-z_]{1,32}$'),
  ADD COLUMN preset_revision integer CHECK (preset_revision > 0),
  ADD COLUMN preset_params jsonb CHECK (jsonb_typeof(preset_params) = 'object'),
  ADD COLUMN source_messages jsonb CHECK (jsonb_typeof(source_messages) = 'array'
    AND jsonb_array_length(source_messages) BETWEEN 1 AND 20),
  ADD COLUMN source_digest text CHECK (source_digest ~ '^sha256:[0-9a-f]{64}$'),
  ADD CONSTRAINT routines_source_kind CHECK (source_kind IS NULL OR kind = 'recurring'),
  ADD CONSTRAINT routines_source_complete CHECK (
    (source_kind IS NULL AND num_nonnulls(session_id, preset_id, preset_revision, preset_params,
                                          source_messages, source_digest) = 0)
    OR (source_kind IS NOT NULL AND num_nonnulls(session_id, preset_id, preset_revision,
                                                 preset_params, source_digest) = 5)),
  ADD CONSTRAINT routines_source_history CHECK ((source_kind = 'history') = (source_messages IS NOT NULL));
CREATE INDEX routines_session_idx ON routines (tenant_id, session_id, created_at DESC, id DESC)
  WHERE session_id IS NOT NULL;

CREATE FUNCTION routine_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.session_id, NEW.source_kind, NEW.preset_id, NEW.preset_revision, NEW.preset_params,
      NEW.source_messages, NEW.source_digest)
     IS DISTINCT FROM
     (OLD.session_id, OLD.source_kind, OLD.preset_id, OLD.preset_revision, OLD.preset_params,
      OLD.source_messages, OLD.source_digest) THEN
    RAISE EXCEPTION 'a routine keeps where it came from' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER routines_source_guard BEFORE UPDATE ON routines
  FOR EACH ROW EXECUTE FUNCTION routine_source_guard();

GRANT INSERT (session_id, source_kind, preset_id, preset_revision, preset_params, source_messages,
  source_digest) ON routines TO app_runtime;

-- A routine names a conversation only when the person creating it can read it (restrictive: it
-- narrows every permissive insert policy).
CREATE POLICY routines_session_access ON routines AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK (session_id IS NULL
              OR auth.routine_session_revision(session_id, project_id, auth.current_user_id())
                 IS NOT NULL);

-- ------------------------------------------------------------------ occurrences: origin
ALTER TABLE routine_occurrences
  ADD COLUMN origin text NOT NULL DEFAULT 'scheduled' CHECK (origin IN ('scheduled','manual')),
  ADD COLUMN request_key text CHECK (length(request_key) BETWEEN 8 AND 128
    AND request_key ~ '^[A-Za-z0-9._:-]+$'),
  ADD COLUMN request_digest text CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  ADD COLUMN requested_by uuid,
  ADD CONSTRAINT routine_occurrences_manual_request CHECK ((origin = 'manual')
    = (request_key IS NOT NULL AND request_digest IS NOT NULL AND requested_by IS NOT NULL)),
  -- A manual occurrence is decided when it is written: never waiting, never a late catch-up.
  ADD CONSTRAINT routine_occurrences_manual_decided CHECK (origin = 'scheduled'
    OR (state IN ('fired','denied') AND NOT late)),
  ADD CONSTRAINT routine_occurrences_manual_key UNIQUE (tenant_id, routine_id, request_key),
  ADD CONSTRAINT routine_occurrences_requested_by
    FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id);

-- 0216's instant identity (routine, revision, due instant) still holds: a manual occurrence's due
-- instant is the clock time of the request, practically never a schedule's whole-minute instant.

-- Only the tenant's service principal writes a manual occurrence, already decided, for the
-- revision in force of an enabled recurring routine, on behalf of an active person who may start
-- runs.
CREATE POLICY routine_occurrences_insert_manual ON routine_occurrences FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND origin = 'manual'
              AND state IN ('fired','denied')
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service'
              AND decided_by = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM routines r WHERE r.tenant_id = routine_occurrences.tenant_id
                            AND r.id = routine_occurrences.routine_id AND r.kind = 'recurring'
                            AND r.state = 'enabled'
                            AND r.revision = routine_occurrences.routine_revision)
              AND EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = routine_occurrences.tenant_id
                            AND m.user_id = routine_occurrences.requested_by AND m.state = 'active'
                            AND m.role IN ('owner','admin','member')));

GRANT INSERT (id, origin, request_key, request_digest, requested_by, state, late, task_id, run_id,
  reason_code, reason, decided_by, decided_at, context_session_id, context_session_revision)
  ON routine_occurrences TO app_runtime;

ALTER TABLE routines FORCE ROW LEVEL SECURITY;
ALTER TABLE routine_occurrences FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
