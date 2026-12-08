/**
 * ADR-0230 (Cowork 17a): recipient-bound team mail with immutable attachment references.
 *
 * An assignment is one task an applied plan created: `(draft_id, key)` of `plan_draft_tasks` with
 * its `created_task_id`. Mail is addressed from one assignment to another assignment of the same
 * applied plan (so the same project and objective), never to an employee: two assignments held by
 * the same employee have separate mailboxes.
 *
 * A person acts for an assignment when they steward it (`team_mail_steward`): they are the task's
 * named reviewer, or the sponsor of an active, unexpired mandate for it. Stewardship is evaluated
 * at every send, read, acknowledgement and attachment read; it is never stored as a grant.
 *
 * - `team_mail_envelopes`: append-only. Who sent it (sender assignment and its employee at send,
 *   the acting person and their membership revision, the parent authority: the membership or the
 *   mandate the person acted under), to whom (recipient assignment, its employee, latest run and
 *   mandate at send), the bounded body, an optional related approval request, the client message
 *   id and the digest of what was sent under it. UNIQUE (draft, sender assignment, client message
 *   id): a retry returns the original; another body under the same id is refused.
 * - `team_mail_deliveries`: append-only, exactly one per envelope and its recipient, with the
 *   recipient's ordered delivery sequence; `undelivered` (with why) when the recipient assignment
 *   was closed or held by nobody at send.
 * - `team_mail_attachments`: append-only references to immutable bytes: an artifact a run of the
 *   sender's own task produced, or one run-file write (run, event seq, path) of such a run. The
 *   digest is the artifact's verified digest. A private folder pin is not offered yet (ADR-0230).
 * - `team_mail_acknowledgements`: insert-only, one per delivery, by a steward of the recipient.
 *   It confirms receipt only.
 * - `team_mail_attachment_revocations`: insert-only; blocks later reads of one reference without
 *   altering the envelope or delivery.
 *
 * Rows are visible to the acting sender and to current stewards of the recipient assignment, and
 * only while they are active members. Board reads, audit events and outbox payloads never carry
 * a body or a run-file path.
 */
-- plpgsql: a SQL-language body would be rewritten under the migration's row_security = off.
CREATE FUNCTION team_mail_steward(t uuid, task uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN RETURN EXISTS (SELECT 1 FROM tasks k
                         WHERE k.tenant_id = t AND k.id = task
                           AND k.reviewer_user_id = auth.current_user_id())
            OR EXISTS (SELECT 1 FROM run_mandates m
                         WHERE m.tenant_id = t AND m.task_id = task
                           AND m.sponsor_id = auth.current_user_id()
                           AND m.status = 'active' AND m.expires_at > now()); END $$;
REVOKE ALL ON FUNCTION team_mail_steward(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team_mail_steward(uuid, uuid) TO app_runtime;

CREATE TABLE team_mail_envelopes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  objective_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  sender_key text NOT NULL,
  sender_task_id uuid NOT NULL,
  sender_agent_id uuid,
  recipient_key text NOT NULL,
  recipient_task_id uuid NOT NULL,
  recipient_agent_id uuid,
  recipient_run_id uuid,
  recipient_mandate_id uuid,
  acting_user_id uuid NOT NULL,
  acting_membership_version integer NOT NULL CHECK (acting_membership_version > 0),
  authority_kind text NOT NULL CHECK (authority_kind IN ('membership', 'mandate')),
  authority_mandate_id uuid,
  client_message_id text NOT NULL CHECK (client_message_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 8000),
  related_approval_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, id, draft_id, recipient_key),
  CONSTRAINT team_mail_client_message UNIQUE (tenant_id, draft_id, sender_key, client_message_id),
  CHECK (sender_key <> recipient_key),
  CHECK ((authority_kind = 'mandate') = (authority_mandate_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, objective_id) REFERENCES objectives (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, draft_id, sender_key) REFERENCES plan_draft_tasks (tenant_id, draft_id, key),
  FOREIGN KEY (tenant_id, draft_id, recipient_key)
    REFERENCES plan_draft_tasks (tenant_id, draft_id, key),
  FOREIGN KEY (tenant_id, company_id, project_id, sender_task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id, recipient_task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, sender_agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, recipient_agent_id)
    REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, recipient_run_id)
    REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, recipient_mandate_id)
    REFERENCES run_mandates (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, authority_mandate_id)
    REFERENCES run_mandates (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, related_approval_id)
    REFERENCES approval_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, acting_user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX team_mail_envelopes_recipient
  ON team_mail_envelopes (tenant_id, draft_id, recipient_key, created_at DESC);

-- The envelope names real assignments of one applied plan, the caller as the acting person at
-- their current membership revision, a steward of the sender assignment, and (when it acted
-- under one) the caller's own active mandate for the sender task. Runs as the inserting role.
CREATE FUNCTION team_mail_envelope_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.acting_user_id IS DISTINCT FROM auth.current_user_id() THEN
    RAISE EXCEPTION 'team mail is sent by the authenticated person' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM plan_drafts d
     WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.draft_id
       AND d.status = 'applied' AND d.objective_id = NEW.objective_id
       AND d.project_id = NEW.project_id
  ) THEN
    RAISE EXCEPTION 'team mail is addressed within one applied plan' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM plan_draft_tasks k
                  WHERE k.tenant_id = NEW.tenant_id AND k.draft_id = NEW.draft_id
                    AND k.key = NEW.sender_key AND k.created_task_id = NEW.sender_task_id)
     OR NOT EXISTS (SELECT 1 FROM plan_draft_tasks k
                  WHERE k.tenant_id = NEW.tenant_id AND k.draft_id = NEW.draft_id
                    AND k.key = NEW.recipient_key AND k.created_task_id = NEW.recipient_task_id) THEN
    RAISE EXCEPTION 'sender and recipient are assignments the plan created'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM memberships m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.acting_user_id AND m.state = 'active'
       AND m.role IN ('owner', 'admin', 'member') AND m.version = NEW.acting_membership_version
  ) THEN
    RAISE EXCEPTION 'the acting person''s membership revision is not current'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT team_mail_steward(NEW.tenant_id, NEW.sender_task_id) THEN
    RAISE EXCEPTION 'the acting person does not act for the sender assignment'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.authority_mandate_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM run_mandates m
     WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.authority_mandate_id
       AND m.task_id = NEW.sender_task_id AND m.sponsor_id = NEW.acting_user_id
       AND m.status = 'active' AND m.expires_at > now()
  ) THEN
    RAISE EXCEPTION 'the parent mandate is not the acting person''s active mandate for the sender'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_mail_envelope_check() FROM PUBLIC;
CREATE TRIGGER team_mail_envelopes_check BEFORE INSERT ON team_mail_envelopes
  FOR EACH ROW EXECUTE FUNCTION team_mail_envelope_check();
CREATE TRIGGER team_mail_envelopes_immutable BEFORE UPDATE OR DELETE ON team_mail_envelopes
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- The last delivery sequence of each recipient assignment's mailbox. A counter, not mail: every
-- active member may advance it, so a sender never needs to see other senders' deliveries.
CREATE TABLE team_mail_mailboxes (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  recipient_key text NOT NULL,
  last_sequence integer NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  PRIMARY KEY (tenant_id, draft_id, recipient_key),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, draft_id, recipient_key)
    REFERENCES plan_draft_tasks (tenant_id, draft_id, key)
);

CREATE TABLE team_mail_deliveries (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  envelope_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  recipient_key text NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  state text NOT NULL CHECK (state IN ('delivered', 'undelivered')),
  undelivered_reason text CHECK (undelivered_reason IN ('assignment_closed', 'no_employee')),
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, envelope_id),
  UNIQUE (tenant_id, envelope_id, recipient_key),
  CONSTRAINT team_mail_delivery_sequence UNIQUE (tenant_id, draft_id, recipient_key, sequence),
  CHECK ((state = 'undelivered') = (undelivered_reason IS NOT NULL)),
  CHECK ((state = 'delivered') = (delivered_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, envelope_id)
    REFERENCES team_mail_envelopes (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, envelope_id, draft_id, recipient_key)
    REFERENCES team_mail_envelopes (tenant_id, id, draft_id, recipient_key)
);
CREATE TRIGGER team_mail_deliveries_immutable BEFORE UPDATE OR DELETE ON team_mail_deliveries
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE team_mail_attachments (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  envelope_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 4),
  kind text NOT NULL CHECK (kind IN ('artifact', 'run_file')),
  artifact_id uuid NOT NULL,
  source_run_id uuid NOT NULL,
  event_seq integer CHECK (event_seq > 0),
  -- A run-file write's workspace path: a private filename, shown to the mailbox only.
  path text CHECK (char_length(path) BETWEEN 1 AND 4096),
  revision text NOT NULL CHECK (char_length(revision) BETWEEN 1 AND 200),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes >= 0),
  content_type text NOT NULL,
  PRIMARY KEY (tenant_id, envelope_id, position),
  CHECK ((kind = 'run_file') = (event_seq IS NOT NULL AND path IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, envelope_id)
    REFERENCES team_mail_envelopes (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, artifact_id) REFERENCES artifacts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, source_run_id)
    REFERENCES agent_runs (tenant_id, company_id, id)
);

-- A reference is attached by the envelope's own acting person, to bytes a run of the sender's
-- task produced, with the artifact's verified digest; a run-file write must be that run's
-- recorded write of exactly that artifact and path. Runs as the inserting role.
CREATE FUNCTION team_mail_attachment_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE
  sender uuid;
BEGIN
  SELECT e.sender_task_id INTO sender FROM team_mail_envelopes e
   WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.envelope_id
     AND e.acting_user_id = auth.current_user_id();
  IF sender IS NULL THEN
    RAISE EXCEPTION 'only the sender attaches to an envelope' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM agent_runs r
      JOIN artifacts a ON a.tenant_id = r.tenant_id AND a.run_id = r.id
     WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.source_run_id AND r.task_id = sender
       AND a.id = NEW.artifact_id AND a.sha256 = NEW.digest AND a.size_bytes = NEW.size_bytes
       AND a.content_type = NEW.content_type
       AND 'sha256:' || encode(sha256(a.bytes), 'hex') = NEW.digest
  ) THEN
    RAISE EXCEPTION 'an attachment is verified bytes a run of the sender''s task produced'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'run_file' AND NOT EXISTS (
    SELECT 1 FROM run_events ev
     WHERE ev.tenant_id = NEW.tenant_id AND ev.run_id = NEW.source_run_id AND ev.seq = NEW.event_seq
       AND ev.type = 'TOOL_SUCCEEDED'
       AND ev.payload->>'tool' IN ('workspace_write', 'workspace_edit')
       AND ev.payload->>'artifactId' = NEW.artifact_id::text
       AND ev.payload->>'sha256' = NEW.digest AND ev.payload->>'path' = NEW.path
  ) THEN
    RAISE EXCEPTION 'a run-file reference names the run''s recorded write'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_mail_attachment_check() FROM PUBLIC;
CREATE TRIGGER team_mail_attachments_check BEFORE INSERT ON team_mail_attachments
  FOR EACH ROW EXECUTE FUNCTION team_mail_attachment_check();
CREATE TRIGGER team_mail_attachments_immutable BEFORE UPDATE OR DELETE ON team_mail_attachments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE team_mail_acknowledgements (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  envelope_id uuid NOT NULL,
  recipient_key text NOT NULL,
  acknowledged_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, envelope_id),
  FOREIGN KEY (tenant_id, envelope_id, recipient_key)
    REFERENCES team_mail_deliveries (tenant_id, envelope_id, recipient_key),
  FOREIGN KEY (tenant_id, company_id, envelope_id)
    REFERENCES team_mail_envelopes (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, acknowledged_by) REFERENCES memberships (tenant_id, user_id)
);

-- Only a current steward of the recipient assignment acknowledges, and only a delivered message.
CREATE FUNCTION team_mail_acknowledgement_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.acknowledged_by IS DISTINCT FROM auth.current_user_id() OR NOT EXISTS (
    SELECT 1 FROM team_mail_envelopes e
      JOIN team_mail_deliveries d ON d.tenant_id = e.tenant_id AND d.envelope_id = e.id
     WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.envelope_id AND d.state = 'delivered'
       AND team_mail_steward(e.tenant_id, e.recipient_task_id)
  ) THEN
    RAISE EXCEPTION 'only the recipient acknowledges a delivered message'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_mail_acknowledgement_check() FROM PUBLIC;
CREATE TRIGGER team_mail_acknowledgements_check BEFORE INSERT ON team_mail_acknowledgements
  FOR EACH ROW EXECUTE FUNCTION team_mail_acknowledgement_check();
CREATE TRIGGER team_mail_acknowledgements_immutable
  BEFORE UPDATE OR DELETE ON team_mail_acknowledgements
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE team_mail_attachment_revocations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  envelope_id uuid NOT NULL,
  position smallint NOT NULL,
  revoked_by uuid NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, envelope_id, position),
  FOREIGN KEY (tenant_id, envelope_id, position)
    REFERENCES team_mail_attachments (tenant_id, envelope_id, position),
  FOREIGN KEY (tenant_id, company_id, envelope_id)
    REFERENCES team_mail_envelopes (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id)
);

-- The acting sender, or an owner or admin, withdraws a reference.
CREATE FUNCTION team_mail_revocation_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.revoked_by IS DISTINCT FROM auth.current_user_id() OR NOT EXISTS (
    SELECT 1 FROM team_mail_envelopes e
     WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.envelope_id
       AND (e.acting_user_id = auth.current_user_id()
            OR auth.membership_role(auth.current_tenant_id()) IN ('owner', 'admin'))
  ) THEN
    RAISE EXCEPTION 'only the sender or an owner or admin revokes an attachment'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION team_mail_revocation_check() FROM PUBLIC;
CREATE TRIGGER team_mail_attachment_revocations_check
  BEFORE INSERT ON team_mail_attachment_revocations
  FOR EACH ROW EXECUTE FUNCTION team_mail_revocation_check();
CREATE TRIGGER team_mail_attachment_revocations_immutable
  BEFORE UPDATE OR DELETE ON team_mail_attachment_revocations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE team_mail_mailboxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_mail_mailboxes FORCE ROW LEVEL SECURITY;
ALTER TABLE team_mail_envelopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_mail_envelopes FORCE ROW LEVEL SECURITY;
ALTER TABLE team_mail_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_mail_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE team_mail_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_mail_attachments FORCE ROW LEVEL SECURITY;
ALTER TABLE team_mail_acknowledgements ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_mail_acknowledgements FORCE ROW LEVEL SECURITY;
ALTER TABLE team_mail_attachment_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_mail_attachment_revocations FORCE ROW LEVEL SECURITY;

CREATE POLICY team_mail_mailboxes_runtime ON team_mail_mailboxes FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

-- An envelope is visible to its acting sender and to current stewards of its recipient.
CREATE POLICY team_mail_envelopes_read ON team_mail_envelopes FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (acting_user_id = auth.current_user_id()
              OR team_mail_steward(tenant_id, recipient_task_id)));
CREATE POLICY team_mail_envelopes_insert ON team_mail_envelopes FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND acting_user_id = auth.current_user_id());

-- Every dependent row follows the visibility of its envelope (the subquery is itself filtered).
CREATE POLICY team_mail_deliveries_read ON team_mail_deliveries FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM team_mail_envelopes e
                      WHERE e.tenant_id = team_mail_deliveries.tenant_id
                        AND e.id = team_mail_deliveries.envelope_id));
CREATE POLICY team_mail_deliveries_insert ON team_mail_deliveries FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM team_mail_envelopes e
                           WHERE e.tenant_id = team_mail_deliveries.tenant_id
                             AND e.id = team_mail_deliveries.envelope_id
                             AND e.acting_user_id = auth.current_user_id()));
CREATE POLICY team_mail_attachments_read ON team_mail_attachments FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM team_mail_envelopes e
                      WHERE e.tenant_id = team_mail_attachments.tenant_id
                        AND e.id = team_mail_attachments.envelope_id));
CREATE POLICY team_mail_attachments_insert ON team_mail_attachments FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY team_mail_acknowledgements_read ON team_mail_acknowledgements FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM team_mail_envelopes e
                      WHERE e.tenant_id = team_mail_acknowledgements.tenant_id
                        AND e.id = team_mail_acknowledgements.envelope_id));
CREATE POLICY team_mail_acknowledgements_insert ON team_mail_acknowledgements FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND acknowledged_by = auth.current_user_id());
CREATE POLICY team_mail_attachment_revocations_read ON team_mail_attachment_revocations
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM team_mail_envelopes e
                      WHERE e.tenant_id = team_mail_attachment_revocations.tenant_id
                        AND e.id = team_mail_attachment_revocations.envelope_id));
CREATE POLICY team_mail_attachment_revocations_insert ON team_mail_attachment_revocations
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND revoked_by = auth.current_user_id());

REVOKE ALL ON team_mail_mailboxes, team_mail_envelopes, team_mail_deliveries, team_mail_attachments,
  team_mail_acknowledgements, team_mail_attachment_revocations FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT (tenant_id, company_id, draft_id, recipient_key, last_sequence),
  UPDATE (last_sequence) ON team_mail_mailboxes TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, objective_id, draft_id, sender_key, sender_task_id,
          sender_agent_id, recipient_key, recipient_task_id, recipient_agent_id, recipient_run_id,
          recipient_mandate_id, acting_user_id, acting_membership_version, authority_kind,
          authority_mandate_id, client_message_id, request_digest, body, related_approval_id)
  ON team_mail_envelopes TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, envelope_id, draft_id, recipient_key, sequence, state,
          undelivered_reason, delivered_at)
  ON team_mail_deliveries TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, envelope_id, position, kind, artifact_id, source_run_id,
          event_seq, path, revision, digest, size_bytes, content_type)
  ON team_mail_attachments TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, envelope_id, recipient_key, acknowledged_by)
  ON team_mail_acknowledgements TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, envelope_id, position, revoked_by, reason)
  ON team_mail_attachment_revocations TO app_runtime;
