/**
 * ADR-0244 (Cowork 14f): fork at a message, reviewed cross-conversation `@@` disclosure and
 * sponsored agent-created conversations — lineage and disclosure.
 *
 * - `cowork_session_lineage`: where a session came from, content-free. A **fork** names its parent
 *   session, the message it ends at (ID and sequence), the digest of the copied prefix, the file
 *   pins that were still qualified for the forking person at the fork, and how many record
 *   references were dropped because that person could no longer read them. An **agent** creation
 *   names the run, its AI employee, the sponsor who answers for it, the mandate the run worked
 *   under (if any), the allowance it consumed and the session it was started from. Parent and
 *   origin IDs are plain pointers (no foreign key): the child outlives a purged parent, and every
 *   read resolves them again under the reader's own access.
 * - `cowork_session_creation_allowances`: the explicit, bounded authority a person grants one run
 *   of their own turn to create conversations: at most `max_sessions` (1–5) before `expires_at`
 *   (at most 24 hours), revocable. `used` is a counter only the creation definer moves, under a
 *   row lock, so two creations racing for the last slot cannot both succeed.
 * - `cowork_session_disclosures`: the receipt of one reviewed `@@` delivery: the exact sanitized
 *   excerpt, where it was taken from (session, message, sequence and the message's content digest
 *   — its immutable revision), the destination conversation and the message the excerpt became
 *   there, the recipient revision (the destination's shared-metadata revision, which every
 *   participant change moves) the person reviewed, the review's expiry, and the hop (always 1:
 *   a delivered excerpt is never itself disclosed again, so nothing forwards automatically and
 *   reciprocal forwarding stops at the first hop). Unique per person and client request ID, so a
 *   retry returns the original delivery and never delivers twice.
 *
 * A fork is created private to the person who forks (they own it; no participant is copied). It
 * copies the parent's messages through the selected one, with their authors, and the references
 * the forking person can still read; never drafts, queued drafts, participants (grants), pending
 * approvals, turns or any other execution authority, nor any later message. The copy runs in the
 * fork definer below, after the person's own transaction inserted the child and its lineage row
 * under RLS.
 *
 * Retention (DECISIONS §2): lineage and disclosure receipts go with the session they describe (the
 * child, the destination) by cascade, so the 0208/0214 purge and its reapplication of deletion
 * markers to a restored copy remove them; allowances go with their turn. A receipt holds the
 * excerpt only as long as the destination message it became.
 */

-- ------------------------------------------------------------------------------ lineage
CREATE TABLE cowork_session_lineage (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_id uuid NOT NULL,
  origin text NOT NULL CHECK (origin IN ('fork', 'agent')),
  -- Fork: the parent, the message it ends at and the copied prefix.
  parent_session_id uuid,
  parent_message_id uuid,
  parent_sequence integer CHECK (parent_sequence > 0),
  prefix_digest text CHECK (prefix_digest ~ '^sha256:[0-9a-f]{64}$'),
  pins jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(pins) = 'array' AND jsonb_array_length(pins) <= 50),
  references_dropped integer NOT NULL DEFAULT 0 CHECK (references_dropped >= 0),
  created_by uuid,
  -- Agent: the run, its employee, the sponsor, mandate and allowance, and the origin session.
  run_id uuid,
  agent_id uuid,
  sponsor_id uuid,
  mandate_id uuid,
  allowance_id uuid,
  origin_session_id uuid,
  client_request_id uuid NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id),
  CHECK (origin <> 'fork' OR (parent_session_id IS NOT NULL AND parent_message_id IS NOT NULL
         AND parent_sequence IS NOT NULL AND prefix_digest IS NOT NULL AND created_by IS NOT NULL
         AND run_id IS NULL AND sponsor_id IS NULL AND allowance_id IS NULL)),
  CHECK (origin <> 'agent' OR (run_id IS NOT NULL AND agent_id IS NOT NULL AND sponsor_id IS NOT NULL
         AND allowance_id IS NOT NULL AND origin_session_id IS NOT NULL
         AND parent_session_id IS NULL AND created_by IS NULL)),
  CHECK (parent_session_id IS DISTINCT FROM session_id),
  FOREIGN KEY (tenant_id, company_id, session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, sponsor_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX cowork_session_lineage_fork_request
  ON cowork_session_lineage (tenant_id, created_by, client_request_id) WHERE origin = 'fork';
CREATE UNIQUE INDEX cowork_session_lineage_agent_request
  ON cowork_session_lineage (tenant_id, run_id, client_request_id) WHERE origin = 'agent';
CREATE INDEX cowork_session_lineage_parent_idx
  ON cowork_session_lineage (tenant_id, parent_session_id) WHERE parent_session_id IS NOT NULL;

-- ------------------------------------------------------------------------------ allowances
CREATE TABLE cowork_session_creation_allowances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  run_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  sponsor_id uuid NOT NULL,
  mandate_id uuid,
  max_sessions smallint NOT NULL CHECK (max_sessions BETWEEN 1 AND 5),
  used smallint NOT NULL DEFAULT 0 CHECK (used >= 0 AND used <= max_sessions),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  UNIQUE (tenant_id, id),
  CONSTRAINT cowork_session_creation_allowances_run UNIQUE (tenant_id, run_id),
  FOREIGN KEY (tenant_id, session_id, turn_id)
    REFERENCES cowork_session_turns (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, sponsor_id) REFERENCES memberships (tenant_id, user_id)
);

-- A person revokes their own allowance; the counter and the terms are the definer's alone.
CREATE FUNCTION cowork_session_allowance_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('app.definer', true) IN ('cowork-session-lineage', 'cowork-session-maintenance') THEN
    RETURN NEW;
  END IF;
  IF NEW.used IS DISTINCT FROM OLD.used OR NEW.max_sessions IS DISTINCT FROM OLD.max_sessions
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.sponsor_id IS DISTINCT FROM OLD.sponsor_id
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'only a revocation changes an allowance' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION cowork_session_allowance_guard() FROM PUBLIC;
CREATE TRIGGER cowork_session_creation_allowances_guard
  BEFORE UPDATE ON cowork_session_creation_allowances
  FOR EACH ROW EXECUTE FUNCTION cowork_session_allowance_guard();

-- ------------------------------------------------------------------------------ disclosures
CREATE TABLE cowork_session_disclosures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  source_session_id uuid NOT NULL,
  source_message_id uuid NOT NULL,
  source_sequence integer NOT NULL CHECK (source_sequence > 0),
  source_content_digest text NOT NULL CHECK (source_content_digest ~ '^sha256:[0-9a-f]{64}$'),
  excerpt text NOT NULL CHECK (char_length(excerpt) BETWEEN 1 AND 4000),
  excerpt_start integer NOT NULL CHECK (excerpt_start >= 0),
  excerpt_digest text NOT NULL CHECK (excerpt_digest ~ '^sha256:[0-9a-f]{64}$'),
  destination_session_id uuid NOT NULL,
  destination_message_id uuid NOT NULL,
  recipient_revision integer NOT NULL CHECK (recipient_revision >= 0),
  actor_id uuid NOT NULL,
  client_request_id uuid NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  review_expires_at timestamptz NOT NULL,
  hop smallint NOT NULL DEFAULT 1 CHECK (hop = 1),
  delivered_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT cowork_session_disclosures_client UNIQUE (tenant_id, actor_id, client_request_id),
  CONSTRAINT cowork_session_disclosures_message UNIQUE (tenant_id, destination_message_id),
  CHECK (source_session_id <> destination_session_id),
  FOREIGN KEY (tenant_id, destination_session_id, destination_message_id)
    REFERENCES cowork_session_messages (tenant_id, session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, destination_session_id)
    REFERENCES cowork_sessions (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX cowork_session_disclosures_source_idx
  ON cowork_session_disclosures (tenant_id, source_session_id, delivered_at DESC);
CREATE INDEX cowork_session_disclosures_destination_idx
  ON cowork_session_disclosures (tenant_id, destination_session_id);

CREATE TRIGGER cowork_session_disclosures_append_only BEFORE UPDATE ON cowork_session_disclosures
  FOR EACH ROW EXECUTE FUNCTION cowork_session_append_only();

/*
 * One explicit hop: a message that a disclosure delivered is never disclosed again (no automatic
 * or reciprocal forwarding). Checked as the inserting person, under RLS: the delivering receipt of
 * a message in a session they can read is one they can read.
 */
CREATE FUNCTION cowork_session_disclosure_hop() RETURNS trigger
  LANGUAGE plpgsql SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM cowork_session_disclosures d
              WHERE d.tenant_id = NEW.tenant_id AND d.destination_message_id = NEW.source_message_id) THEN
    RAISE EXCEPTION 'a delivered excerpt is not disclosed again' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION cowork_session_disclosure_hop() FROM PUBLIC;
CREATE TRIGGER cowork_session_disclosures_hop BEFORE INSERT ON cowork_session_disclosures
  FOR EACH ROW EXECUTE FUNCTION cowork_session_disclosure_hop();

-- ------------------------------------------------------------------------------ RLS
ALTER TABLE cowork_session_lineage ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_lineage FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_creation_allowances ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_creation_allowances FORCE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_disclosures ENABLE ROW LEVEL SECURITY;
ALTER TABLE cowork_session_disclosures FORCE ROW LEVEL SECURITY;

-- Lineage follows the child session's visibility. A person records the fork of a session they can
-- read into a child they own; agent lineage is written only by the creation definer.
CREATE POLICY cowork_session_lineage_read ON cowork_session_lineage FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = cowork_session_lineage.tenant_id
                        AND s.id = cowork_session_lineage.session_id));
CREATE POLICY cowork_session_lineage_fork ON cowork_session_lineage FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND origin = 'fork' AND created_by = auth.current_user_id()
              AND auth.cowork_session_role(tenant_id, session_id) = 'owner'
              AND auth.cowork_session_role(tenant_id, parent_session_id) IS NOT NULL
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_lineage.tenant_id
                             AND s.id = cowork_session_lineage.session_id
                             AND s.company_id = cowork_session_lineage.company_id
                             AND s.project_id = cowork_session_lineage.project_id
                             AND s.revision = 0)
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_lineage.tenant_id
                             AND s.id = cowork_session_lineage.parent_session_id
                             AND s.company_id = cowork_session_lineage.company_id
                             AND s.project_id = cowork_session_lineage.project_id));

-- Allowances: everyone with a role on the turn's session sees them; only the person who
-- authorized the turn grants (for that turn's own run) and revokes one.
CREATE POLICY cowork_session_creation_allowances_read ON cowork_session_creation_allowances
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = cowork_session_creation_allowances.tenant_id
                        AND s.id = cowork_session_creation_allowances.session_id));
CREATE POLICY cowork_session_creation_allowances_insert ON cowork_session_creation_allowances
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND sponsor_id = auth.current_user_id() AND used = 0 AND revoked_at IS NULL
              AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL
              AND EXISTS (SELECT 1 FROM cowork_session_turns t
                           WHERE t.tenant_id = cowork_session_creation_allowances.tenant_id
                             AND t.id = cowork_session_creation_allowances.turn_id
                             AND t.session_id = cowork_session_creation_allowances.session_id
                             AND t.company_id = cowork_session_creation_allowances.company_id
                             AND t.project_id = cowork_session_creation_allowances.project_id
                             AND t.run_id = cowork_session_creation_allowances.run_id
                             AND t.agent_id = cowork_session_creation_allowances.agent_id
                             AND t.actor_id = auth.current_user_id()));
CREATE POLICY cowork_session_creation_allowances_revoke ON cowork_session_creation_allowances
  FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND sponsor_id = auth.current_user_id()
         AND auth.cowork_session_role(tenant_id, session_id) IS NOT NULL)
  WITH CHECK (tenant_id = auth.current_tenant_id() AND sponsor_id = auth.current_user_id());

-- Disclosures: a receipt is visible from either end the reader can still see (the reader of only
-- one end learns no more of the other than the API resolves under their own access). A person
-- with a role on both ends records the delivery of their own new destination message, from a
-- source message they may disclose: theirs, or any when they own or manage the source.
CREATE POLICY cowork_session_disclosures_read ON cowork_session_disclosures
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM cowork_sessions s
                      WHERE s.tenant_id = cowork_session_disclosures.tenant_id
                        AND s.id IN (cowork_session_disclosures.source_session_id,
                                     cowork_session_disclosures.destination_session_id)));
CREATE POLICY cowork_session_disclosures_insert ON cowork_session_disclosures
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id() AND hop = 1
              AND auth.cowork_session_role(tenant_id, source_session_id) IS NOT NULL
              AND auth.cowork_session_role(tenant_id, destination_session_id) IS NOT NULL
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_disclosures.tenant_id
                             AND s.id = cowork_session_disclosures.source_session_id
                             AND s.company_id = cowork_session_disclosures.company_id
                             AND s.project_id = cowork_session_disclosures.project_id)
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = cowork_session_disclosures.tenant_id
                             AND s.id = cowork_session_disclosures.destination_session_id
                             AND s.company_id = cowork_session_disclosures.company_id
                             AND s.project_id = cowork_session_disclosures.project_id)
              AND EXISTS (SELECT 1 FROM cowork_session_messages m
                           WHERE m.tenant_id = cowork_session_disclosures.tenant_id
                             AND m.session_id = cowork_session_disclosures.source_session_id
                             AND m.id = cowork_session_disclosures.source_message_id
                             AND m.sequence = cowork_session_disclosures.source_sequence
                             AND m.content_digest = cowork_session_disclosures.source_content_digest
                             AND (m.author_id = auth.current_user_id()
                                  OR auth.cowork_session_role(m.tenant_id, m.session_id)
                                       IN ('owner', 'manager')))
              AND EXISTS (SELECT 1 FROM cowork_session_messages m
                           WHERE m.tenant_id = cowork_session_disclosures.tenant_id
                             AND m.session_id = cowork_session_disclosures.destination_session_id
                             AND m.id = cowork_session_disclosures.destination_message_id
                             AND m.author_id = auth.current_user_id()
                             AND m.body = cowork_session_disclosures.excerpt));

-- The lineage definers (below) and the 0208/0214 maintenance run as aicos_owner, each only under
-- its own definer setting.
CREATE POLICY cowork_session_lineage_definer ON cowork_session_lineage FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-session-lineage', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-session-lineage', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_creation_allowances_definer ON cowork_session_creation_allowances
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) IN ('cowork-session-lineage', 'cowork-session-maintenance'))
  WITH CHECK (current_setting('app.definer', true) IN ('cowork-session-lineage', 'cowork-session-maintenance'));
CREATE POLICY cowork_session_disclosures_maintenance ON cowork_session_disclosures
  FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-maintenance')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-maintenance');
CREATE POLICY cowork_sessions_lineage ON cowork_sessions FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-lineage')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-lineage');
CREATE POLICY cowork_session_messages_lineage ON cowork_session_messages FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-lineage')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-lineage');
CREATE POLICY cowork_session_references_lineage ON cowork_session_references FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-lineage')
  WITH CHECK (current_setting('app.definer', true) = 'cowork-session-lineage');
CREATE POLICY cowork_session_participants_lineage ON cowork_session_participants
  FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-lineage');
CREATE POLICY cowork_session_deletions_lineage ON cowork_session_deletions
  FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-lineage');
CREATE POLICY cowork_session_turns_lineage ON cowork_session_turns
  FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-lineage');
CREATE POLICY memberships_session_lineage_read ON memberships FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'cowork-session-lineage');

REVOKE ALL ON cowork_session_lineage, cowork_session_creation_allowances, cowork_session_disclosures
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, session_id, origin, parent_session_id,
          parent_message_id, parent_sequence, prefix_digest, pins, references_dropped, created_by,
          client_request_id, request_digest)
  ON cowork_session_lineage TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, session_id, turn_id, run_id, agent_id, sponsor_id,
          mandate_id, max_sessions, expires_at),
  UPDATE (revoked_at)
  ON cowork_session_creation_allowances TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, source_session_id, source_message_id, source_sequence,
          source_content_digest, excerpt, excerpt_start, excerpt_digest, destination_session_id,
          destination_message_id, recipient_revision, actor_id, client_request_id, request_digest,
          review_expires_at)
  ON cowork_session_disclosures TO app_runtime;

/*
 * Copies a fork's prefix into its child, for the person forking (their tenant context). Refuses
 * unless the person can read the parent (a role on it, not deleted), owns the child, the child is
 * still empty and its lineage row (inserted by the person under RLS, in this transaction) names
 * exactly this parent and cutoff. Copies the parent's messages 1..cutoff with their authors,
 * client IDs, bodies, digests and times, and of their references only those listed in
 * `p_refs` (`[{messageId, kind, id}]`: the ones the person could read at the fork). Sets the
 * child's revision to the cutoff. Returns the number of messages copied.
 */
CREATE FUNCTION public.cowork_session_fork_copy(
  p_tenant uuid, p_parent uuid, p_child uuid, p_cutoff integer, p_refs jsonb
) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_user uuid := auth.current_user_id();
  v_count integer;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() OR NOT auth.is_active_member()
     OR auth.cowork_session_role(p_tenant, p_parent) IS NULL
     OR auth.cowork_session_role(p_tenant, p_child) IS DISTINCT FROM 'owner'
     OR jsonb_typeof(p_refs) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'cowork_session_fork_refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.definer', 'cowork-session-lineage', true);
  IF EXISTS (SELECT 1 FROM public.cowork_session_deletions d
              WHERE d.tenant_id = p_tenant AND d.session_id IN (p_parent, p_child))
     OR NOT EXISTS (SELECT 1 FROM public.cowork_session_lineage l
                     JOIN public.cowork_sessions c ON c.tenant_id = l.tenant_id AND c.id = l.session_id
                    WHERE l.tenant_id = p_tenant AND l.session_id = p_child AND l.origin = 'fork'
                      AND l.parent_session_id = p_parent AND l.parent_sequence = p_cutoff
                      AND l.created_by = v_user AND c.owner_id = v_user AND c.revision = 0)
     OR EXISTS (SELECT 1 FROM public.cowork_session_messages m
                 WHERE m.tenant_id = p_tenant AND m.session_id = p_child) THEN
    PERFORM set_config('app.definer', v_prev, true);
    RAISE EXCEPTION 'cowork_session_fork_refused' USING ERRCODE = '42501';
  END IF;
  WITH copied AS (
    INSERT INTO public.cowork_session_messages
      (tenant_id, session_id, sequence, author_id, client_message_id, body, content_digest, created_at)
    SELECT m.tenant_id, p_child, m.sequence, m.author_id, m.client_message_id, m.body,
           m.content_digest, m.created_at
      FROM public.cowork_session_messages m
     WHERE m.tenant_id = p_tenant AND m.session_id = p_parent AND m.sequence <= p_cutoff
    RETURNING id, sequence
  ), kept AS (
    SELECT (x->>'messageId')::uuid AS message_id, x->>'kind' AS kind, (x->>'id')::uuid AS ref_id
      FROM jsonb_array_elements(p_refs) x
  )
  INSERT INTO public.cowork_session_references (tenant_id, session_id, message_id, position, kind, ref_id)
  SELECT r.tenant_id, p_child, c.id, r.position, r.kind, r.ref_id
    FROM public.cowork_session_references r
    JOIN public.cowork_session_messages pm ON pm.tenant_id = r.tenant_id AND pm.id = r.message_id
    JOIN copied c ON c.sequence = pm.sequence
    JOIN kept k ON k.message_id = r.message_id AND k.kind = r.kind AND k.ref_id = r.ref_id
   WHERE r.tenant_id = p_tenant AND r.session_id = p_parent AND pm.sequence <= p_cutoff;
  SELECT count(*)::integer INTO v_count FROM public.cowork_session_messages m
   WHERE m.tenant_id = p_tenant AND m.session_id = p_child;
  IF v_count <> p_cutoff THEN
    PERFORM set_config('app.definer', v_prev, true);
    RAISE EXCEPTION 'cowork_session_fork_refused' USING ERRCODE = '42501';
  END IF;
  UPDATE public.cowork_sessions SET revision = p_cutoff, last_used_at = clock_timestamp()
   WHERE tenant_id = p_tenant AND id = p_child;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_fork_copy(uuid, uuid, uuid, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cowork_session_fork_copy(uuid, uuid, uuid, integer, jsonb) TO app_runtime;

/*
 * A run, authenticated by its signed envelope (the API verified it and holds the run's tenant
 * context, and passed `run_effect_fence`), creates one empty conversation under its allowance.
 * Everything is resolved from the run: its turn, the session it started from, its employee, the
 * sponsor (the person who authorized the turn and granted the allowance), the mandate recorded at
 * the grant and the project. The allowance row is locked, so two creations racing for the last slot
 * serialize and the second is refused. The conversation is owned by the sponsor (private to them),
 * starts no run and holds no message. A retry with the same client request ID returns the same
 * conversation; the same ID with another title is refused.
 *
 * Returns (code, session_id, replayed): `ok`, or `missing` (no allowance for this run), `revoked`,
 * `expired`, `exhausted`, `turn_ended`, `sponsor_inactive`, `sponsor_access`, `key_reuse`.
 */
CREATE FUNCTION public.cowork_session_agent_create(
  p_tenant uuid, p_run uuid, p_client uuid, p_title text, p_digest text
) RETURNS TABLE (code text, session_id uuid, replayed boolean, company_id uuid, project_id uuid,
                sponsor_id uuid, agent_id uuid, used integer, max_sessions integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  a record;
  v_prior record;
  v_turn_state text;
  v_session uuid;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN QUERY SELECT 'missing'::text, NULL::uuid, false, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'cowork-session-lineage', true);
  SELECT x.* INTO a FROM public.cowork_session_creation_allowances x
   WHERE x.tenant_id = p_tenant AND x.run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'missing'::text, NULL::uuid, false, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  SELECT l.session_id, l.request_digest INTO v_prior FROM public.cowork_session_lineage l
   WHERE l.tenant_id = p_tenant AND l.origin = 'agent' AND l.run_id = p_run
     AND l.client_request_id = p_client;
  IF FOUND THEN
    PERFORM set_config('app.definer', v_prev, true);
    IF v_prior.request_digest <> p_digest THEN
      RETURN QUERY SELECT 'key_reuse'::text, NULL::uuid, false, a.company_id, a.project_id, a.sponsor_id, a.agent_id,
                          a.used::integer, a.max_sessions::integer;
    ELSE
      RETURN QUERY SELECT 'ok'::text, v_prior.session_id, true, a.company_id, a.project_id, a.sponsor_id,
                          a.agent_id, a.used::integer, a.max_sessions::integer;
    END IF;
    RETURN;
  END IF;
  IF a.revoked_at IS NOT NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'revoked'::text, NULL::uuid, false, a.company_id, a.project_id, a.sponsor_id, a.agent_id,
                          a.used::integer, a.max_sessions::integer;
    RETURN;
  END IF;
  IF a.expires_at <= clock_timestamp() THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'expired'::text, NULL::uuid, false, a.company_id, a.project_id, a.sponsor_id, a.agent_id,
                          a.used::integer, a.max_sessions::integer;
    RETURN;
  END IF;
  IF a.used >= a.max_sessions THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'exhausted'::text, NULL::uuid, false, a.company_id, a.project_id, a.sponsor_id, a.agent_id,
                          a.used::integer, a.max_sessions::integer;
    RETURN;
  END IF;
  SELECT t.state INTO v_turn_state FROM public.cowork_session_turns t
   WHERE t.tenant_id = p_tenant AND t.id = a.turn_id;
  IF v_turn_state IS NULL OR v_turn_state IN ('completed', 'failed', 'cancelled') THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'turn_ended'::text, NULL::uuid, false, a.company_id, a.project_id, a.sponsor_id, a.agent_id,
                          a.used::integer, a.max_sessions::integer;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.memberships m
                  WHERE m.tenant_id = p_tenant AND m.user_id = a.sponsor_id AND m.state = 'active') THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'sponsor_inactive'::text, NULL::uuid, false, a.company_id, a.project_id, a.sponsor_id, a.agent_id,
                          a.used::integer, a.max_sessions::integer;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.cowork_sessions s
                  WHERE s.tenant_id = p_tenant AND s.id = a.session_id
                    AND (s.owner_id = a.sponsor_id
                         OR EXISTS (SELECT 1 FROM public.cowork_session_participants pa
                                     WHERE pa.tenant_id = s.tenant_id AND pa.session_id = s.id
                                       AND pa.user_id = a.sponsor_id)))
     OR EXISTS (SELECT 1 FROM public.cowork_session_deletions d
                 WHERE d.tenant_id = p_tenant AND d.session_id = a.session_id) THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN QUERY SELECT 'sponsor_access'::text, NULL::uuid, false, a.company_id, a.project_id, a.sponsor_id, a.agent_id,
                          a.used::integer, a.max_sessions::integer;
    RETURN;
  END IF;
  INSERT INTO public.cowork_sessions (tenant_id, company_id, project_id, owner_id, client_session_id, title)
  VALUES (p_tenant, a.company_id, a.project_id, a.sponsor_id, gen_random_uuid(), p_title)
  RETURNING id INTO v_session;
  INSERT INTO public.cowork_session_lineage
    (tenant_id, company_id, project_id, session_id, origin, run_id, agent_id, sponsor_id, mandate_id,
     allowance_id, origin_session_id, client_request_id, request_digest)
  VALUES (p_tenant, a.company_id, a.project_id, v_session, 'agent', p_run, a.agent_id, a.sponsor_id,
          a.mandate_id, a.id, a.session_id, p_client, p_digest);
  UPDATE public.cowork_session_creation_allowances x SET used = x.used + 1
   WHERE x.tenant_id = p_tenant AND x.id = a.id;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN QUERY SELECT 'ok'::text, v_session, false, a.company_id, a.project_id, a.sponsor_id, a.agent_id,
                      a.used::integer + 1, a.max_sessions::integer;
END $$;
REVOKE ALL ON FUNCTION public.cowork_session_agent_create(uuid, uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cowork_session_agent_create(uuid, uuid, uuid, text, text) TO app_runtime;
