/**
 * ADR-0228 (Cowork 14): resume two independent, project-scoped Cowork sessions.
 *
 * A session is personal to the person who started it, inside one project they can access. It
 * holds an ordered history of messages, the immutable record references each message carries
 * (objective, task, run or plan draft of the same company/project), and that person's recoverable
 * draft. Nothing here starts, resumes or authorizes a run: a reference is a pointer that is
 * resolved again under the reader's own access on every read.
 *
 * - `cowork_sessions`: scope (company, project), owner, title, the revision (the last allocated
 *   message sequence) and last use. Unique per owner by `client_session_id` so a lost
 *   acknowledgement on create returns the same session.
 * - `cowork_session_messages`: append-only. Unique `(session, sequence)` and
 *   `(session, author, client_message_id)`; `content_digest` lets an exact replay return the
 *   original result and a reused client ID with different content be refused.
 * - `cowork_session_references`: append-only, ordered references of one message.
 * - `cowork_session_drafts`: one person's unsent text for one session (with the revision it was
 *   written against and the client message ID it will be sent with).
 * - `cowork_session_deletions`: content-free deletion markers. A marked session is hidden from
 *   every read immediately; `cowork_session_purge` removes its primary data. Markers are kept
 *   90 days after the purge so they can be reapplied to a restored copy before it is served.
 * - `cowork_session_holds`: operator-placed holds. A held session is never purged (a deleted one
 *   stays hidden).
 *
 * Retention (DECISIONS §2): bodies, references and drafts are eligible for purge 30 days after
 * the session's last use; a deletion is hidden at once and purged on the next purge run (operated
 * at least daily to meet the 7-day ceiling). The purge is an owner-run maintenance function; this
 * migration claims no schedule, backup expiry or residency for any deployment.
 */

CREATE TABLE cowork_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  client_session_id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200 AND title !~ '^\s' AND title !~ '\s$'),
  -- The last allocated message sequence (0 before the first message).
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, owner_id, client_session_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX cowork_sessions_recent_idx
  ON cowork_sessions (tenant_id, owner_id, company_id, last_used_at DESC, id DESC);
CREATE INDEX cowork_sessions_project_idx
  ON cowork_sessions (tenant_id, owner_id, project_id, last_used_at DESC, id DESC);

CREATE TABLE cowork_session_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  author_id uuid NOT NULL,
  client_message_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 20000),
  content_digest text NOT NULL CHECK (content_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, session_id, id),
  CONSTRAINT cowork_session_messages_sequence UNIQUE (tenant_id, session_id, sequence),
  CONSTRAINT cowork_session_messages_client UNIQUE (tenant_id, session_id, author_id, client_message_id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES cowork_sessions (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, author_id) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE cowork_session_references (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  message_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 9),
  kind text NOT NULL CHECK (kind IN ('objective', 'task', 'run', 'planDraft')),
  ref_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, message_id, position),
  UNIQUE (tenant_id, message_id, kind, ref_id),
  FOREIGN KEY (tenant_id, session_id, message_id)
    REFERENCES cowork_session_messages (tenant_id, session_id, id) ON DELETE CASCADE
);

-- Messages and their references never change once written (a purge deletes them by cascade).
CREATE FUNCTION cowork_session_append_only() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'cowork session messages are append-only' USING ERRCODE = 'check_violation';
END $$;
REVOKE ALL ON FUNCTION cowork_session_append_only() FROM PUBLIC;
CREATE TRIGGER cowork_session_messages_append_only BEFORE UPDATE ON cowork_session_messages
  FOR EACH ROW EXECUTE FUNCTION cowork_session_append_only();
CREATE TRIGGER cowork_session_references_append_only BEFORE UPDATE ON cowork_session_references
  FOR EACH ROW EXECUTE FUNCTION cowork_session_append_only();

CREATE TABLE cowork_session_drafts (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  user_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) <= 20000),
  references_json jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(references_json) = 'array' AND jsonb_array_length(references_json) <= 10),
  client_message_id uuid NOT NULL,
  base_revision integer NOT NULL CHECK (base_revision >= 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, user_id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES cowork_sessions (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

-- Content-free: no title, body or reference survives here.
CREATE TABLE cowork_session_deletions (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  deleted_by uuid NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  purged_at timestamptz,
  PRIMARY KEY (tenant_id, session_id),
  FOREIGN KEY (tenant_id, deleted_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE cowork_session_holds (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  placed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES cowork_sessions (tenant_id, id)
);

ALTER TABLE cowork_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_messages FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_references ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_references FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_deletions FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_holds FORCE ROW LEVEL SECURITY;

-- Deletion markers: the person who deleted sees their own markers (so the session filter below
-- can read them); they may mark only a session they can currently see.
CREATE POLICY cowork_session_deletions_read ON cowork_session_deletions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND deleted_by = auth.current_user_id());
CREATE POLICY cowork_session_deletions_insert ON cowork_session_deletions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND deleted_by = auth.current_user_id() AND purged_at IS NULL);

-- The session must be one the inserting person can currently see (theirs, not deleted). Checked
-- in a trigger, as the inserting role under RLS: a policy subquery here would recurse through
-- the session policy's own marker check.
CREATE FUNCTION cowork_session_deletion_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF current_setting('app.definer', true) IS DISTINCT FROM 'cowork-session-maintenance'
     AND NOT EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.session_id
                        AND s.owner_id = NEW.deleted_by) THEN
    RAISE EXCEPTION 'only the owner of a visible session can delete it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION cowork_session_deletion_check() FROM PUBLIC;
CREATE TRIGGER cowork_session_deletion_check BEFORE INSERT ON cowork_session_deletions
  FOR EACH ROW EXECUTE FUNCTION cowork_session_deletion_check();

-- Sessions: only their owner, while an active member, and never once marked deleted.
CREATE POLICY cowork_sessions_own ON cowork_sessions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND owner_id = auth.current_user_id()
         AND NOT EXISTS (SELECT 1 FROM cowork_session_deletions d
                          WHERE d.tenant_id = cowork_sessions.tenant_id
                            AND d.session_id = cowork_sessions.id));
CREATE POLICY cowork_sessions_insert ON cowork_sessions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND owner_id = auth.current_user_id());
CREATE POLICY cowork_sessions_update ON cowork_sessions FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND owner_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND owner_id = auth.current_user_id());

-- Messages, references and drafts follow the session's visibility (RLS applies to the subquery).
CREATE POLICY cowork_session_messages_read ON cowork_session_messages FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = cowork_session_messages.tenant_id
                        AND s.id = cowork_session_messages.session_id));
CREATE POLICY cowork_session_messages_insert ON cowork_session_messages FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND author_id = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_messages.tenant_id
                             AND s.id = cowork_session_messages.session_id));

CREATE POLICY cowork_session_references_read ON cowork_session_references FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = cowork_session_references.tenant_id
                        AND s.id = cowork_session_references.session_id));
CREATE POLICY cowork_session_references_insert ON cowork_session_references FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM cowork_session_messages m
                           WHERE m.tenant_id = cowork_session_references.tenant_id
                             AND m.session_id = cowork_session_references.session_id
                             AND m.id = cowork_session_references.message_id
                             AND m.author_id = auth.current_user_id()));

CREATE POLICY cowork_session_drafts_own ON cowork_session_drafts FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = cowork_session_drafts.tenant_id
                        AND s.id = cowork_session_drafts.session_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_drafts.tenant_id
                             AND s.id = cowork_session_drafts.session_id));

-- Holds are operator records: the runtime role has no policy and no grant on them.

-- Owner-run maintenance (purge, holds, restore), only inside `cowork_session_purge` or an
-- operator session that sets app.definer explicitly; never with a tenant context.
CREATE POLICY cowork_sessions_maintenance ON cowork_sessions FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_drafts_maintenance ON cowork_session_drafts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_messages_maintenance ON cowork_session_messages FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_references_maintenance ON cowork_session_references FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_deletions_maintenance ON cowork_session_deletions FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_holds_maintenance ON cowork_session_holds FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');

REVOKE ALL ON cowork_sessions, cowork_session_messages, cowork_session_references,
  cowork_session_drafts, cowork_session_deletions, cowork_session_holds
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, owner_id, client_session_id, title),
  UPDATE (revision, last_used_at)
  ON cowork_sessions TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, session_id, sequence, author_id, client_message_id, body, content_digest)
  ON cowork_session_messages TO app_runtime;
GRANT SELECT, INSERT (tenant_id, session_id, message_id, position, kind, ref_id)
  ON cowork_session_references TO app_runtime;
GRANT SELECT, DELETE,
  INSERT (tenant_id, session_id, user_id, body, references_json, client_message_id, base_revision,
          revision),
  UPDATE (body, references_json, client_message_id, base_revision, revision, updated_at)
  ON cowork_session_drafts TO app_runtime;
GRANT SELECT, INSERT (tenant_id, session_id, deleted_by) ON cowork_session_deletions TO app_runtime;

/*
 * Owner-run maintenance (DECISIONS §2). For one tenant, purges the primary data of
 * - every session marked deleted and not held (the marker records `purged_at`), and
 * - every session unused for 30 days and not held (a content-free marker is recorded so a restored
 *   copy is cleaned the same way),
 * deletes drafts untouched for 30 days, and drops markers 90 days after their purge. Running it
 * on a restored copy before serving reapplies every marker it still holds. Returns the number of
 * sessions purged.
 */
CREATE FUNCTION public.cowork_session_purge(p_tenant uuid) RETURNS integer
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
  PERFORM set_config('app.definer', 'cowork-session-maintenance', true);
  INSERT INTO public.cowork_session_deletions (tenant_id, session_id, deleted_by, deleted_at)
  SELECT s.tenant_id, s.id, s.owner_id, now()
    FROM public.cowork_sessions s
   WHERE s.tenant_id = p_tenant AND s.last_used_at < now() - interval '30 days'
     AND NOT EXISTS (SELECT 1 FROM public.cowork_session_holds h
                      WHERE h.tenant_id = s.tenant_id AND h.session_id = s.id)
  ON CONFLICT (tenant_id, session_id) DO NOTHING;
  WITH gone AS (
    DELETE FROM public.cowork_sessions s
     USING public.cowork_session_deletions d
     WHERE s.tenant_id = p_tenant AND d.tenant_id = s.tenant_id AND d.session_id = s.id
       AND NOT EXISTS (SELECT 1 FROM public.cowork_session_holds h
                        WHERE h.tenant_id = s.tenant_id AND h.session_id = s.id)
    RETURNING s.tenant_id, s.id
  )
  UPDATE public.cowork_session_deletions d SET purged_at = now()
    FROM gone WHERE d.tenant_id = gone.tenant_id AND d.session_id = gone.id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  DELETE FROM public.cowork_session_drafts
   WHERE tenant_id = p_tenant AND updated_at < now() - interval '30 days';
  DELETE FROM public.cowork_session_deletions
   WHERE tenant_id = p_tenant AND purged_at < now() - interval '90 days';
  PERFORM set_config('app.definer', '', true);
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_purge(uuid) FROM PUBLIC;
