/**
 * ADR-0228 addendum (Cowork 14b): search message bodies and organize visible conversation history.
 *
 * Sessions stay private by default. Every existing session keeps exactly its owner: no participant
 * row is created for it, so company or project membership alone never exposes a legacy session.
 *
 * - `cowork_sessions` gains shared metadata: `metadata_revision` (the precondition of a rename,
 *   archive, restore or participant change, separate from the message revision that appends use),
 *   and a reversible archive (`archived_at`, `archived_by`). Only the owner or a manager may change
 *   it (trigger below), one revision at a time.
 * - `cowork_session_participants`: the explicit grant that shares a session with another active
 *   member of the tenant, optionally with management (`can_manage`). A participant reads the
 *   history and appends; a manager also renames, archives, restores, deletes and changes
 *   participants. Removing the row removes every read at once (RLS).
 * - `cowork_session_preferences`: one person's pin rank and read position for one session. Never
 *   visible to anybody else, never shared.
 * - `cowork_session_groups` / `cowork_session_group_members`: one person's named groups of
 *   sessions in one company, versioned. A group grants nothing: its members are shown only while
 *   the person can still see them.
 * - `cowork_session_lifecycle_requests`: the content-free result of one reviewed archive, restore
 *   or delete, so a retry after a lost reply returns it instead of acting twice.
 * - A trigram index on message bodies serves literal search; every search joins through the
 *   session's RLS, so visibility and deletion markers apply before hits, snippets, totals and pages.
 *
 * Drafts are untouched: a draft is visible only to the person who wrote it, shared or not.
 *
 * Retention (DECISIONS §2) is extended in `cowork_session_purge`: participants, preferences and
 * group memberships go with their session (cascade); groups untouched for 30 days and left empty,
 * and lifecycle results older than 30 days, are removed. Holds still keep a session, deletion
 * markers still hide it and are reapplied to a restored copy before it is served.
 */

-- -------------------------------------------------------------------- shared session metadata
ALTER TABLE cowork_sessions
  ADD COLUMN metadata_revision integer NOT NULL DEFAULT 0 CHECK (metadata_revision >= 0),
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN archived_by uuid,
  ADD CONSTRAINT cowork_sessions_archive_pair CHECK ((archived_at IS NULL) = (archived_by IS NULL)),
  -- NOT VALID: the column is new (all NULL), so there is nothing to validate; new rows are checked.
  ADD CONSTRAINT cowork_sessions_archived_by
    FOREIGN KEY (tenant_id, archived_by) REFERENCES memberships (tenant_id, user_id) NOT VALID,
  ADD CONSTRAINT cowork_sessions_company_scope UNIQUE (tenant_id, company_id, id);

CREATE TABLE cowork_session_participants (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  user_id uuid NOT NULL,
  can_manage boolean NOT NULL DEFAULT false,
  added_by uuid NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, user_id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES cowork_sessions (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, added_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX cowork_session_participants_user_idx
  ON cowork_session_participants (tenant_id, user_id, session_id);

CREATE TABLE cowork_session_preferences (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  session_id uuid NOT NULL,
  user_id uuid NOT NULL,
  pin_rank smallint CHECK (pin_rank BETWEEN 0 AND 19),
  read_sequence integer NOT NULL DEFAULT 0 CHECK (read_sequence >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, user_id),
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
-- Not unique: a pin on a session the person can no longer see keeps its (invisible) rank until
-- the session is purged, and must not block the ranks they assign now.
CREATE INDEX cowork_session_preferences_pin_idx
  ON cowork_session_preferences (tenant_id, company_id, user_id, pin_rank)
  WHERE pin_rank IS NOT NULL;

CREATE TABLE cowork_session_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  client_group_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80 AND name !~ '^\s' AND name !~ '\s$'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, owner_id, client_group_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX cowork_session_groups_owner_idx
  ON cowork_session_groups (tenant_id, owner_id, company_id, name, id);

CREATE TABLE cowork_session_group_members (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  group_id uuid NOT NULL,
  session_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 99),
  PRIMARY KEY (tenant_id, group_id, session_id),
  UNIQUE (tenant_id, group_id, position),
  FOREIGN KEY (tenant_id, company_id, group_id)
    REFERENCES cowork_session_groups (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE
);
CREATE INDEX cowork_session_group_members_session_idx
  ON cowork_session_group_members (tenant_id, session_id);

-- Content-free: the action, the reviewed IDs and revisions, never a title or body.
CREATE TABLE cowork_session_lifecycle_requests (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  client_request_id uuid NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  response jsonb NOT NULL CHECK (jsonb_typeof(response) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, client_request_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);

-- Literal (case-insensitive substring) search over message bodies.
CREATE INDEX cowork_session_messages_body_search
  ON cowork_session_messages USING gin (lower(body) extensions.gin_trgm_ops);

-- -------------------------------------------------------------------- the caller's role
/*
 * The caller's role on one session of the current tenant: 'owner', 'manager', 'participant' or
 * NULL. Runs as aicos_owner and reads only the caller's own ownership and participant rows (the
 * two narrow policies below), so the runtime policies can ask it without recursing into each
 * other. It does not consult deletion markers: every runtime read of a session already does.
 */
CREATE FUNCTION auth.cowork_session_role(p_tenant uuid, p_session uuid) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() OR NOT auth.is_active_member() THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.cowork_sessions s
              WHERE s.tenant_id = p_tenant AND s.id = p_session
                AND s.owner_id = auth.current_user_id()) THEN
    RETURN 'owner';
  END IF;
  RETURN (SELECT CASE WHEN pa.can_manage THEN 'manager' ELSE 'participant' END
            FROM public.cowork_session_participants pa
           WHERE pa.tenant_id = p_tenant AND pa.session_id = p_session
             AND pa.user_id = auth.current_user_id());
END $$;
REVOKE ALL ON FUNCTION auth.cowork_session_role(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.cowork_session_role(uuid, uuid) TO app_runtime;

CREATE POLICY cowork_sessions_role_lookup ON cowork_sessions FOR SELECT TO aicos_owner
  USING (tenant_id = auth.current_tenant_id() AND owner_id = auth.current_user_id());
CREATE POLICY cowork_session_participants_role_lookup ON cowork_session_participants
  FOR SELECT TO aicos_owner
  USING (tenant_id = auth.current_tenant_id() AND user_id = auth.current_user_id());

-- -------------------------------------------------------------------- session visibility
-- A session is visible to its owner and to its explicit participants, while each is an active
-- member, and to nobody once it carries a deletion marker (whoever placed it).
DROP POLICY cowork_sessions_own ON cowork_sessions;
CREATE POLICY cowork_sessions_visible ON cowork_sessions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (owner_id = auth.current_user_id()
              OR EXISTS (SELECT 1 FROM cowork_session_participants pa
                          WHERE pa.tenant_id = cowork_sessions.tenant_id
                            AND pa.session_id = cowork_sessions.id
                            AND pa.user_id = auth.current_user_id()))
         AND NOT EXISTS (SELECT 1 FROM cowork_session_deletions d
                          WHERE d.tenant_id = cowork_sessions.tenant_id
                            AND d.session_id = cowork_sessions.id));
-- Appends by a participant move the session's revision and last use; shared metadata is guarded
-- by the trigger below.
DROP POLICY cowork_sessions_update ON cowork_sessions;
CREATE POLICY cowork_sessions_update ON cowork_sessions FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (owner_id = auth.current_user_id()
              OR EXISTS (SELECT 1 FROM cowork_session_participants pa
                          WHERE pa.tenant_id = cowork_sessions.tenant_id
                            AND pa.session_id = cowork_sessions.id
                            AND pa.user_id = auth.current_user_id())))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

-- A deletion marker hides the session from every participant, not only from whoever placed it.
DROP POLICY cowork_session_deletions_read ON cowork_session_deletions;
CREATE POLICY cowork_session_deletions_read ON cowork_session_deletions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (deleted_by = auth.current_user_id()
              OR auth.cowork_session_role(tenant_id, session_id) IS NOT NULL));

-- The owner or a manager of a session they can currently see (not yet deleted) may delete it.
CREATE OR REPLACE FUNCTION cowork_session_deletion_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF current_setting('app.definer', true) IS DISTINCT FROM 'cowork-session-maintenance'
     AND (NEW.deleted_by IS DISTINCT FROM auth.current_user_id()
          OR coalesce(auth.cowork_session_role(NEW.tenant_id, NEW.session_id), '')
               NOT IN ('owner', 'manager')
          OR NOT EXISTS (SELECT 1 FROM cowork_sessions s
                          WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.session_id)) THEN
    RAISE EXCEPTION 'only the owner of a visible session (or one of its managers) can delete it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

-- Shared metadata (title, archive, participants' revision) changes only by its owner or a
-- manager, exactly one revision at a time.
CREATE FUNCTION cowork_session_shared_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF current_setting('app.definer', true) = 'cowork-session-maintenance' THEN
    RETURN NEW;
  END IF;
  IF NEW.title IS DISTINCT FROM OLD.title OR NEW.archived_at IS DISTINCT FROM OLD.archived_at
     OR NEW.archived_by IS DISTINCT FROM OLD.archived_by
     OR NEW.metadata_revision IS DISTINCT FROM OLD.metadata_revision THEN
    IF coalesce(auth.cowork_session_role(NEW.tenant_id, NEW.id), '') NOT IN ('owner', 'manager') THEN
      RAISE EXCEPTION 'only the owner or a manager can change a session''s shared details'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.metadata_revision IS DISTINCT FROM OLD.metadata_revision + 1 THEN
      RAISE EXCEPTION 'shared session details change one revision at a time'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION cowork_session_shared_guard() FROM PUBLIC;
CREATE TRIGGER cowork_session_shared_guard BEFORE UPDATE ON cowork_sessions
  FOR EACH ROW EXECUTE FUNCTION cowork_session_shared_guard();

-- The owner is never also a participant of their own session.
CREATE FUNCTION cowork_session_participant_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF current_setting('app.definer', true) IS DISTINCT FROM 'cowork-session-maintenance'
     AND EXISTS (SELECT 1 FROM cowork_sessions s
                  WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.session_id
                    AND s.owner_id = NEW.user_id) THEN
    RAISE EXCEPTION 'the owner of a session is not one of its participants'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION cowork_session_participant_check() FROM PUBLIC;
CREATE TRIGGER cowork_session_participant_check BEFORE INSERT ON cowork_session_participants
  FOR EACH ROW EXECUTE FUNCTION cowork_session_participant_check();

-- -------------------------------------------------------------------- RLS of the new tables
ALTER TABLE cowork_session_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_participants FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_preferences FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_groups FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_group_members FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_lifecycle_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_lifecycle_requests FORCE ROW LEVEL SECURITY;

-- Participants: each person sees their own grant, and everyone with a role on the session sees
-- its roster. Only the owner or a manager adds, changes or removes one; anyone may leave.
CREATE POLICY cowork_session_participants_read ON cowork_session_participants
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id()
              OR auth.cowork_session_role(tenant_id, session_id) IS NOT NULL));
CREATE POLICY cowork_session_participants_insert ON cowork_session_participants
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND added_by = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) IN ('owner', 'manager'));
CREATE POLICY cowork_session_participants_update ON cowork_session_participants
  FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND auth.cowork_session_role(tenant_id, session_id) IN ('owner', 'manager'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND auth.cowork_session_role(tenant_id, session_id) IN ('owner', 'manager'));
CREATE POLICY cowork_session_participants_delete ON cowork_session_participants
  FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (user_id = auth.current_user_id()
              OR auth.cowork_session_role(tenant_id, session_id) IN ('owner', 'manager')));

-- Preferences: one person's own rows, for a session they can see.
CREATE POLICY cowork_session_preferences_own ON cowork_session_preferences FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id()
         AND EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = cowork_session_preferences.tenant_id
                        AND s.id = cowork_session_preferences.session_id))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_preferences.tenant_id
                             AND s.id = cowork_session_preferences.session_id));

-- Groups: personal. A member row needs the group (own) and, when written, a visible session.
CREATE POLICY cowork_session_groups_own ON cowork_session_groups FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND owner_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND owner_id = auth.current_user_id());
CREATE POLICY cowork_session_group_members_read ON cowork_session_group_members
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_session_groups g
                      WHERE g.tenant_id = cowork_session_group_members.tenant_id
                        AND g.id = cowork_session_group_members.group_id));
CREATE POLICY cowork_session_group_members_insert ON cowork_session_group_members
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM cowork_session_groups g
                           WHERE g.tenant_id = cowork_session_group_members.tenant_id
                             AND g.id = cowork_session_group_members.group_id)
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_group_members.tenant_id
                             AND s.id = cowork_session_group_members.session_id));
CREATE POLICY cowork_session_group_members_delete ON cowork_session_group_members
  FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_session_groups g
                      WHERE g.tenant_id = cowork_session_group_members.tenant_id
                        AND g.id = cowork_session_group_members.group_id));

CREATE POLICY cowork_session_lifecycle_requests_own ON cowork_session_lifecycle_requests
  FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND user_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND user_id = auth.current_user_id());

-- Owner-run maintenance, as for the 0208 tables.
CREATE POLICY cowork_session_participants_maintenance ON cowork_session_participants
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_preferences_maintenance ON cowork_session_preferences
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_groups_maintenance ON cowork_session_groups FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_group_members_maintenance ON cowork_session_group_members
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_session_lifecycle_requests_maintenance ON cowork_session_lifecycle_requests
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');

REVOKE ALL ON cowork_session_participants, cowork_session_preferences, cowork_session_groups,
  cowork_session_group_members, cowork_session_lifecycle_requests
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT UPDATE (title, metadata_revision, archived_at, archived_by) ON cowork_sessions TO app_runtime;
GRANT SELECT, INSERT (tenant_id, session_id, user_id, can_manage, added_by), UPDATE (can_manage),
  DELETE ON cowork_session_participants TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, session_id, user_id, pin_rank, read_sequence),
  UPDATE (pin_rank, read_sequence, updated_at) ON cowork_session_preferences TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, owner_id, client_group_id, name),
  UPDATE (name, revision, updated_at), DELETE ON cowork_session_groups TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, group_id, session_id, position), DELETE
  ON cowork_session_group_members TO app_runtime;
GRANT SELECT, INSERT (tenant_id, user_id, client_request_id, request_digest, response)
  ON cowork_session_lifecycle_requests TO app_runtime;

/*
 * The 0208 purge, extended (DECISIONS §2). Unchanged for sessions: marked and 30-day-unused
 * sessions are purged unless held (participants, preferences and group memberships go with them
 * by cascade; the trigram index loses their entries with the rows), drafts untouched for 30 days
 * are dropped and markers 90 days after purge. Added: personal groups left empty and untouched for
 * 30 days, and lifecycle results older than 30 days. Run records, spend and evidence a message
 * referenced are separate records and are never touched here.
 */
CREATE OR REPLACE FUNCTION public.cowork_session_purge(p_tenant uuid) RETURNS integer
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
  DELETE FROM public.cowork_session_groups g
   WHERE g.tenant_id = p_tenant AND g.updated_at < now() - interval '30 days'
     AND NOT EXISTS (SELECT 1 FROM public.cowork_session_group_members m
                      WHERE m.tenant_id = g.tenant_id AND m.group_id = g.id);
  DELETE FROM public.cowork_session_lifecycle_requests
   WHERE tenant_id = p_tenant AND created_at < now() - interval '30 days';
  PERFORM set_config('app.definer', '', true);
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_purge(uuid) FROM PUBLIC;
