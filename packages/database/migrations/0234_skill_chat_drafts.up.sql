/**
 * ADR-0223 (reused; Cowork 06c): draft or revise a skill from selected conversation history.
 *
 * A person selects messages of a Cowork session they can read, marks passages to redact, and
 * starts a private skill draft: a new skill, or a revision of the company's installed version of
 * one key. The API resolves the selection server-side from the message IDs under the reader's own
 * access (0208/0214 RLS), seeds the draft's instructions file with the selected, redacted text
 * only, and keeps the author's file edits as numbered revisions. Submitting freezes the exact
 * package as an unapproved 0204 `skill_versions` draft (digest-pinned) and records its
 * content-free provenance; approval, activation and assignment stay the existing 0204 actions.
 * Nothing here calls a registry, approves a version or assigns a skill.
 *
 * - `skill_chat_drafts`: one author-private draft. Scope (company, project, source session),
 *   mode (`new` | `revise`), skill key, the base installed version/digest/installation revision a
 *   revision was drafted against, editable manifest fields, the current files, the draft
 *   revision (precondition of every edit and of submit) and, once submitted, the version it
 *   became. Visible to its author only, while an active member.
 * - `skill_chat_draft_sources`: the ordered message references of a draft: message, its sequence
 *   and content digest when selected, and the author's redactions (UTF-16 ranges). No text is
 *   stored here: excerpts are re-resolved under the reader's access on every read, and a purged
 *   message removes its source row by cascade.
 * - `skill_chat_draft_revisions`: append-only files of each draft revision.
 * - `skill_chat_draft_submissions`: immutable, content-free. The exact version and digest a
 *   draft was submitted as, its base, and its provenance (message IDs, sequences, content
 *   digests, redaction ranges). Readable by its author and the company's owners/admins (who
 *   review the version). It survives the draft: a purge of the session removes the draft, its
 *   sources and revisions (30-day conversation retention) but never the submitted version.
 */

CREATE TABLE skill_chat_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  session_id uuid NOT NULL,
  author_id uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('new', 'revise')),
  skill_key text NOT NULL CHECK (skill_key ~ '^[a-z][a-z0-9-]{1,62}$'),
  base_version_id uuid,
  base_digest text CHECK (base_digest ~ '^sha256:[0-9a-f]{64}$'),
  base_installation_revision integer NOT NULL DEFAULT 0 CHECK (base_installation_revision >= 0),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 1000),
  version text NOT NULL
    CHECK (version ~ '^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'),
  required_tools text[] NOT NULL DEFAULT '{}' CHECK (cardinality(required_tools) <= 30),
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'array' AND jsonb_array_length(files) <= 16
                              AND octet_length(files::text) <= 196608),
  selection_digest text NOT NULL CHECK (selection_digest ~ '^sha256:[0-9a-f]{64}$'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'submitted')),
  submitted_version_id uuid,
  submitted_digest text CHECK (submitted_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((mode = 'revise') = (base_version_id IS NOT NULL)
         AND (base_version_id IS NULL) = (base_digest IS NULL)
         AND (mode = 'revise') = (base_installation_revision > 0)),
  CHECK ((state = 'submitted') = (submitted_version_id IS NOT NULL)
         AND (submitted_version_id IS NULL) = (submitted_digest IS NULL)),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES cowork_sessions (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, author_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, skill_key, base_version_id, base_digest)
    REFERENCES skill_versions (tenant_id, company_id, skill_key, id, package_digest),
  FOREIGN KEY (tenant_id, company_id, skill_key, submitted_version_id, submitted_digest)
    REFERENCES skill_versions (tenant_id, company_id, skill_key, id, package_digest)
);
CREATE INDEX skill_chat_drafts_author_idx
  ON skill_chat_drafts (tenant_id, author_id, company_id, updated_at DESC, id DESC);
CREATE INDEX skill_chat_drafts_session_idx ON skill_chat_drafts (tenant_id, session_id);

CREATE TABLE skill_chat_draft_sources (
  tenant_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 19),
  session_id uuid NOT NULL,
  message_id uuid NOT NULL,
  message_sequence integer NOT NULL CHECK (message_sequence > 0),
  content_digest text NOT NULL CHECK (content_digest ~ '^sha256:[0-9a-f]{64}$'),
  redactions jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(redactions) = 'array' AND jsonb_array_length(redactions) <= 20),
  PRIMARY KEY (tenant_id, draft_id, position),
  UNIQUE (tenant_id, draft_id, message_id),
  FOREIGN KEY (tenant_id, draft_id) REFERENCES skill_chat_drafts (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, message_id)
    REFERENCES cowork_session_messages (tenant_id, session_id, id) ON DELETE CASCADE
);
CREATE INDEX skill_chat_draft_sources_message_idx
  ON skill_chat_draft_sources (tenant_id, session_id, message_id);

CREATE TABLE skill_chat_draft_revisions (
  tenant_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'array' AND jsonb_array_length(files) <= 16
                              AND octet_length(files::text) <= 196608),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, draft_id, revision),
  FOREIGN KEY (tenant_id, draft_id) REFERENCES skill_chat_drafts (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);

-- Sources and revisions never change once written (a purge removes them by cascade).
CREATE TRIGGER skill_chat_draft_sources_append_only BEFORE UPDATE ON skill_chat_draft_sources
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER skill_chat_draft_revisions_append_only BEFORE UPDATE ON skill_chat_draft_revisions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE skill_chat_draft_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  -- The draft is removed with its session's purge; the submission stays (no foreign key).
  draft_id uuid NOT NULL,
  skill_key text NOT NULL,
  version_id uuid NOT NULL,
  package_digest text NOT NULL CHECK (package_digest ~ '^sha256:[0-9a-f]{64}$'),
  base_version_id uuid,
  base_digest text CHECK (base_digest ~ '^sha256:[0-9a-f]{64}$'),
  draft_revision integer NOT NULL CHECK (draft_revision > 0),
  -- Content-free: message IDs, sequences, content digests and redaction ranges only.
  provenance jsonb NOT NULL CHECK (jsonb_typeof(provenance) = 'object'
                                   AND octet_length(provenance::text) <= 32768),
  submitted_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((base_version_id IS NULL) = (base_digest IS NULL)),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, draft_id),
  FOREIGN KEY (tenant_id, company_id, skill_key, version_id, package_digest)
    REFERENCES skill_versions (tenant_id, company_id, skill_key, id, package_digest),
  FOREIGN KEY (tenant_id, submitted_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER skill_chat_draft_submissions_immutable
  BEFORE UPDATE OR DELETE ON skill_chat_draft_submissions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE skill_chat_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_chat_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_chat_draft_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_chat_draft_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_chat_draft_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_chat_draft_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE skill_chat_draft_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_chat_draft_submissions FORCE ROW LEVEL SECURITY;

-- Drafts: their author only, while an active member who directs work. A draft is created only
-- from a session the author can currently see.
CREATE POLICY skill_chat_drafts_read ON skill_chat_drafts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND author_id = auth.current_user_id());
CREATE POLICY skill_chat_drafts_insert ON skill_chat_drafts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND author_id = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin', 'member')
              AND EXISTS (SELECT 1 FROM cowork_sessions s
                           WHERE s.tenant_id = skill_chat_drafts.tenant_id
                             AND s.id = skill_chat_drafts.session_id
                             AND s.company_id = skill_chat_drafts.company_id
                             AND s.project_id = skill_chat_drafts.project_id));
CREATE POLICY skill_chat_drafts_update ON skill_chat_drafts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND author_id = auth.current_user_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND author_id = auth.current_user_id());

-- Sources and revisions follow their draft's visibility (RLS applies to the subquery); a source
-- is inserted only for a message the author can currently read.
CREATE POLICY skill_chat_draft_sources_read ON skill_chat_draft_sources FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM skill_chat_drafts d
                      WHERE d.tenant_id = skill_chat_draft_sources.tenant_id
                        AND d.id = skill_chat_draft_sources.draft_id));
CREATE POLICY skill_chat_draft_sources_insert ON skill_chat_draft_sources FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM skill_chat_drafts d
                           WHERE d.tenant_id = skill_chat_draft_sources.tenant_id
                             AND d.id = skill_chat_draft_sources.draft_id
                             AND d.session_id = skill_chat_draft_sources.session_id
                             AND d.state = 'open')
              AND EXISTS (SELECT 1 FROM cowork_session_messages m
                           WHERE m.tenant_id = skill_chat_draft_sources.tenant_id
                             AND m.session_id = skill_chat_draft_sources.session_id
                             AND m.id = skill_chat_draft_sources.message_id
                             AND m.sequence = skill_chat_draft_sources.message_sequence
                             AND m.content_digest = skill_chat_draft_sources.content_digest));
CREATE POLICY skill_chat_draft_revisions_read ON skill_chat_draft_revisions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND EXISTS (SELECT 1 FROM skill_chat_drafts d
                      WHERE d.tenant_id = skill_chat_draft_revisions.tenant_id
                        AND d.id = skill_chat_draft_revisions.draft_id));
CREATE POLICY skill_chat_draft_revisions_insert ON skill_chat_draft_revisions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM skill_chat_drafts d
                           WHERE d.tenant_id = skill_chat_draft_revisions.tenant_id
                             AND d.id = skill_chat_draft_revisions.draft_id
                             AND d.state = 'open'));

-- Submissions: the author and the company's reviewers (owner/admin).
CREATE POLICY skill_chat_draft_submissions_read ON skill_chat_draft_submissions FOR SELECT
  TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (submitted_by = auth.current_user_id()
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner', 'admin')));
CREATE POLICY skill_chat_draft_submissions_insert ON skill_chat_draft_submissions FOR INSERT
  TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND submitted_by = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM skill_chat_drafts d
                           WHERE d.tenant_id = skill_chat_draft_submissions.tenant_id
                             AND d.id = skill_chat_draft_submissions.draft_id
                             AND d.company_id = skill_chat_draft_submissions.company_id
                             AND d.skill_key = skill_chat_draft_submissions.skill_key
                             AND d.state = 'open'));

REVOKE ALL ON skill_chat_drafts, skill_chat_draft_sources, skill_chat_draft_revisions,
  skill_chat_draft_submissions FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, session_id, author_id, mode, skill_key,
          base_version_id, base_digest, base_installation_revision, name, description, version,
          required_tools, files, selection_digest),
  UPDATE (name, description, version, required_tools, files, revision, state,
          submitted_version_id, submitted_digest, updated_at)
  ON skill_chat_drafts TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, draft_id, position, session_id, message_id, message_sequence, content_digest,
          redactions)
  ON skill_chat_draft_sources TO app_runtime;
GRANT SELECT, INSERT (tenant_id, draft_id, revision, files, created_by)
  ON skill_chat_draft_revisions TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, draft_id, skill_key, version_id, package_digest,
          base_version_id, base_digest, draft_revision, provenance, submitted_by)
  ON skill_chat_draft_submissions TO app_runtime;
