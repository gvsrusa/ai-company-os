/**
 * ADR-0240 (Cowork 05c): contextual assistant proposals and roleplay card imports.
 *
 * - `assistant_proposals`: a reviewed draft change to one destination editor's record, made
 *   against that record's exact revision. Two editors are registered: the company-shared
 *   assistant settings (`assistantSettings`, applied by owners and admins) and one person's own
 *   picker defaults (`pickerDefaults`, visible to and applied by that person only). A proposal
 *   stores the allowlisted before/after values, the dependencies that were reviewed, an expiry
 *   and a digest over all of it. It is applied only by the editor's ordinary writer, which
 *   re-resolves the target and records the disposition in the same transaction. Its content is
 *   immutable; the disposition moves once from `pending` to `applied`, `rejected` or
 *   `superseded` (a refresh) and is then final. The table holds no grant, budget, route or tool
 *   column: a proposal cannot mint authority, raise spend or install content through it.
 * - `roleplay_card_previews`: the decoded, bounded fields of one uploaded character card (PNG
 *   text chunk or JSON), its byte digest and the exact content an import would write. The bytes
 *   are never stored. A preview is personal to the person who uploaded it; the agent-create
 *   writer records the import against the content digest the person reviewed.
 */
CREATE TABLE assistant_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  proposed_by uuid NOT NULL,
  -- The cowork turn (and its assistant) the proposal came from, when it came from one.
  origin_turn_id uuid,
  proposer_agent_id uuid,
  target_type text NOT NULL CHECK (target_type IN ('assistantSettings', 'pickerDefaults')),
  agent_id uuid NOT NULL,
  project_id uuid,
  -- pickerDefaults only: the one person whose defaults these are (always the proposer).
  owner_user_id uuid,
  origin_field text NOT NULL CHECK (origin_field ~ '^[a-zA-Z]{1,40}$'),
  base_revision integer NOT NULL CHECK (base_revision >= 0),
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'
                                AND jsonb_array_length(changes) BETWEEN 1 AND 6),
  dependencies jsonb NOT NULL CHECK (jsonb_typeof(dependencies) = 'object'),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  supersedes_id uuid,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'applied', 'rejected', 'superseded')),
  disposed_by uuid,
  disposed_at timestamptz,
  applied_revision integer CHECK (applied_revision > 0),
  reject_reason text CHECK (char_length(reject_reason) BETWEEN 1 AND 500),
  superseded_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CHECK (expires_at > created_at),
  CHECK ((origin_turn_id IS NULL) = (proposer_agent_id IS NULL)),
  CHECK ((target_type = 'pickerDefaults') = (owner_user_id IS NOT NULL)),
  CHECK (target_type = 'pickerDefaults' OR project_id IS NULL),
  CHECK (owner_user_id IS NULL OR owner_user_id = proposed_by),
  CHECK ((status = 'pending') = (disposed_at IS NULL)),
  CHECK ((status = 'pending') = (disposed_by IS NULL)),
  CHECK ((status = 'applied') = (applied_revision IS NOT NULL)),
  CHECK (status = 'rejected' OR reject_reason IS NULL),
  CHECK ((status = 'superseded') = (superseded_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, proposer_agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, origin_turn_id) REFERENCES cowork_session_turns (tenant_id, id),
  FOREIGN KEY (tenant_id, proposed_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, disposed_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, supersedes_id)
    REFERENCES assistant_proposals (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, superseded_by)
    REFERENCES assistant_proposals (tenant_id, company_id, id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX assistant_proposals_target_idx
  ON assistant_proposals (tenant_id, company_id, agent_id, created_at DESC);
CREATE UNIQUE INDEX assistant_proposals_one_successor
  ON assistant_proposals (tenant_id, supersedes_id) WHERE supersedes_id IS NOT NULL;

-- The origin turn must be the proposer's own turn in this company, with the named assistant.
-- Runs as the inserting role: a turn it cannot see fails the check.
CREATE FUNCTION assistant_proposals_origin_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.origin_turn_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM cowork_session_turns t
     WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.origin_turn_id
       AND t.company_id = NEW.company_id AND t.agent_id = NEW.proposer_agent_id
       AND t.actor_id = NEW.proposed_by
  ) THEN
    RAISE EXCEPTION 'a proposal names its proposer''s own turn in the same company'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION assistant_proposals_origin_check() FROM PUBLIC;
CREATE TRIGGER assistant_proposals_origin_check BEFORE INSERT ON assistant_proposals
  FOR EACH ROW EXECUTE FUNCTION assistant_proposals_origin_check();

-- Content is immutable and a disposition is final: only pending -> disposed, once.
CREATE FUNCTION assistant_proposals_disposition() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'assistant proposals are kept' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'pending' OR NEW.status = 'pending' THEN
    RAISE EXCEPTION 'a proposal''s disposition is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.proposed_by, NEW.origin_turn_id,
      NEW.proposer_agent_id, NEW.target_type, NEW.agent_id, NEW.project_id, NEW.owner_user_id,
      NEW.origin_field, NEW.base_revision, NEW.changes, NEW.dependencies, NEW.digest,
      NEW.expires_at, NEW.supersedes_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.proposed_by, OLD.origin_turn_id,
      OLD.proposer_agent_id, OLD.target_type, OLD.agent_id, OLD.project_id, OLD.owner_user_id,
      OLD.origin_field, OLD.base_revision, OLD.changes, OLD.dependencies, OLD.digest,
      OLD.expires_at, OLD.supersedes_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a proposal''s reviewed content cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION assistant_proposals_disposition() FROM PUBLIC;
CREATE TRIGGER assistant_proposals_disposition BEFORE UPDATE OR DELETE ON assistant_proposals
  FOR EACH ROW EXECUTE FUNCTION assistant_proposals_disposition();

CREATE TABLE roleplay_card_previews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  created_by uuid NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('png', 'json')),
  spec text NOT NULL CHECK (spec IN ('chara_card_v1', 'chara_card_v2', 'chara_card_v3')),
  card_digest text NOT NULL CHECK (card_digest ~ '^sha256:[0-9a-f]{64}$'),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 524288),
  -- The decoded fields shown to the person, the itemized unsupported fields and the content an
  -- import writes (name and composed instructions) with its digest.
  card jsonb NOT NULL CHECK (jsonb_typeof(card) = 'object'),
  world_entries jsonb NOT NULL CHECK (jsonb_typeof(world_entries) = 'array'
                                      AND jsonb_array_length(world_entries) <= 100),
  unsupported jsonb NOT NULL CHECK (jsonb_typeof(unsupported) = 'array'
                                    AND jsonb_array_length(unsupported) <= 200),
  import_name text NOT NULL CHECK (char_length(import_name) BETWEEN 1 AND 200),
  import_instructions text NOT NULL CHECK (char_length(import_instructions) BETWEEN 1 AND 60000),
  content_digest text NOT NULL CHECK (content_digest ~ '^sha256:[0-9a-f]{64}$'),
  importable boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed', 'imported')),
  imported_agent_id uuid,
  imported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (expires_at > created_at),
  CHECK ((status = 'imported') = (imported_agent_id IS NOT NULL)),
  CHECK ((status = 'imported') = (imported_at IS NOT NULL)),
  CHECK (status = 'previewed' OR importable),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, imported_agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX roleplay_card_previews_creator_idx
  ON roleplay_card_previews (tenant_id, created_by, created_at DESC);

CREATE FUNCTION roleplay_card_previews_import() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'card previews are kept until retention' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'previewed' OR NEW.status <> 'imported'
     OR (NEW.id, NEW.tenant_id, NEW.company_id, NEW.created_by, NEW.source_kind, NEW.spec,
         NEW.card_digest, NEW.byte_size, NEW.card, NEW.world_entries, NEW.unsupported,
         NEW.import_name, NEW.import_instructions, NEW.content_digest, NEW.importable,
         NEW.expires_at, NEW.created_at)
        IS DISTINCT FROM
        (OLD.id, OLD.tenant_id, OLD.company_id, OLD.created_by, OLD.source_kind, OLD.spec,
         OLD.card_digest, OLD.byte_size, OLD.card, OLD.world_entries, OLD.unsupported,
         OLD.import_name, OLD.import_instructions, OLD.content_digest, OLD.importable,
         OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a card preview is imported once and never edited'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION roleplay_card_previews_import() FROM PUBLIC;
CREATE TRIGGER roleplay_card_previews_import BEFORE UPDATE OR DELETE ON roleplay_card_previews
  FOR EACH ROW EXECUTE FUNCTION roleplay_card_previews_import();

ALTER TABLE assistant_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_proposals FORCE ROW LEVEL SECURITY;
ALTER TABLE roleplay_card_previews ENABLE ROW LEVEL SECURITY;
ALTER TABLE roleplay_card_previews FORCE ROW LEVEL SECURITY;

-- Shared-settings proposals are read by every active member; a personal-defaults proposal only
-- by its owner.
CREATE POLICY assistant_proposals_read ON assistant_proposals FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (owner_user_id IS NULL OR owner_user_id = auth.current_user_id()));
CREATE POLICY assistant_proposals_insert ON assistant_proposals FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND proposed_by = auth.current_user_id() AND status = 'pending'
              AND (SELECT auth.membership_role(auth.current_tenant_id()))
                  IN ('owner', 'admin', 'member'));
-- Disposition: the owner of personal defaults; for shared settings an owner or admin, or the
-- proposer withdrawing (rejecting) their own. Only owners and admins record an application.
CREATE POLICY assistant_proposals_dispose ON assistant_proposals FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (owner_user_id = auth.current_user_id()
              OR (owner_user_id IS NULL
                  AND ((SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin')
                       OR proposed_by = auth.current_user_id()))))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND disposed_by = auth.current_user_id()
              AND (owner_user_id IS NOT NULL OR status <> 'applied'
                   OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin')));

CREATE POLICY roleplay_card_previews_own ON roleplay_card_previews FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND created_by = auth.current_user_id());
CREATE POLICY roleplay_card_previews_insert ON roleplay_card_previews FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id() AND status = 'previewed'
              AND (SELECT auth.membership_role(auth.current_tenant_id()))
                  IN ('owner', 'admin', 'member'));
-- Recording an import: the uploader, while an owner or admin (creating an employee needs
-- agent.manage).
CREATE POLICY roleplay_card_previews_import ON roleplay_card_previews FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND created_by = auth.current_user_id()
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND created_by = auth.current_user_id());

REVOKE ALL ON assistant_proposals, roleplay_card_previews FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, proposed_by, origin_turn_id, proposer_agent_id, target_type,
          agent_id, project_id, owner_user_id, origin_field, base_revision, changes, dependencies,
          digest, expires_at, supersedes_id),
  UPDATE (status, disposed_by, disposed_at, applied_revision, reject_reason, superseded_by)
  ON assistant_proposals TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, created_by, source_kind, spec, card_digest, byte_size, card,
          world_entries, unsupported, import_name, import_instructions, content_digest,
          importable, expires_at),
  UPDATE (status, imported_agent_id, imported_at)
  ON roleplay_card_previews TO app_runtime;
