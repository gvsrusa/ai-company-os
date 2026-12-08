/**
 * ADR-0233 (Cowork 22c): edit text, code, Markdown and HTML as successor revisions.
 *
 * A person edits the exact reviewed source (22b's `ArtifactSourceRevision`: an artifact, or one
 * run-file write that artifact holds, with the digest its evidence recorded) inside an editing
 * destination they may write: the task the criterion belongs to. The source itself is revision 0
 * and is never copied or changed; every save appends one immutable successor revision.
 *
 * - `artifact_edit_documents`: one edit history per (destination task, source revision) within
 *   its custody scope (tenant, company, project of the task). `head_revision`/`head_sha256` are the
 *   checked head every save compares and swaps (If-Match) in the save transaction. It is reached
 *   only through a criterion selection the API reauthorizes; nothing looks it up by digest.
 * - `artifact_edit_revisions`: the successor bytes, their parent edge (always the head the save
 *   checked), base and successor digests, author and save time, plus the idempotent save receipt
 *   (key and request digest) so a lost reply replays the same revision and a reused key with other
 *   bytes is refused. Insert-only for app_runtime.
 *
 * Saving creates no artifact, run event, publication, citation or acceptance, and never changes
 * the original artifact, run-file event or criterion receipt. Bytes stay in the primary
 * PostgreSQL (the approved private boundary); deleting the source artifact cascades to its edit
 * documents and revisions, and every read is re-authorized against the source and the caller's
 * current access.
 */
CREATE TABLE artifact_edit_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('artifact', 'run_file')),
  artifact_id uuid NOT NULL,
  run_id uuid,
  event_seq integer CHECK (event_seq >= 0),
  path text CHECK (char_length(path) BETWEEN 1 AND 1024),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  source_mime text NOT NULL CHECK (char_length(source_mime) BETWEEN 1 AND 200),
  editable_kind text NOT NULL CHECK (editable_kind IN ('text', 'code', 'markdown', 'html')),
  head_revision integer NOT NULL DEFAULT 0 CHECK (head_revision >= 0),
  head_sha256 text NOT NULL CHECK (head_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CHECK ((source_kind = 'run_file') = (event_seq IS NOT NULL AND path IS NOT NULL)),
  CHECK (source_kind <> 'run_file' OR run_id IS NOT NULL),
  CHECK (head_revision > 0 OR head_sha256 = source_sha256),
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, artifact_id)
    REFERENCES artifacts (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
-- One edit history per destination task and exact source revision.
CREATE UNIQUE INDEX artifact_edit_documents_source
  ON artifact_edit_documents (tenant_id, task_id, source_kind, artifact_id,
                              coalesce(event_seq, -1), source_sha256);

CREATE TABLE artifact_edit_revisions (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  document_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision BETWEEN 1 AND 100000),
  parent_revision integer NOT NULL,
  base_sha256 text NOT NULL CHECK (base_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 0 AND 262144),
  bytes bytea NOT NULL,
  author_id uuid NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, document_id, revision),
  -- The head a save checked is its parent: a linear, compare-and-swapped history.
  CHECK (parent_revision = revision - 1),
  CHECK (octet_length(bytes) = size_bytes),
  CHECK (sha256 <> base_sha256),
  UNIQUE (tenant_id, author_id, idempotency_key),
  FOREIGN KEY (tenant_id, company_id, document_id)
    REFERENCES artifact_edit_documents (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, author_id) REFERENCES memberships (tenant_id, user_id)
);

ALTER TABLE artifact_edit_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_edit_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_edit_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_edit_revisions FORCE ROW LEVEL SECURITY;

CREATE POLICY artifact_edit_documents_runtime ON artifact_edit_documents FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifact_edit_revisions_runtime ON artifact_edit_revisions FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

REVOKE ALL ON artifact_edit_documents, artifact_edit_revisions FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, task_id, source_kind, artifact_id, run_id, event_seq,
          path, source_sha256, source_mime, editable_kind, head_sha256, created_by),
  UPDATE (head_revision, head_sha256, updated_at)
  ON artifact_edit_documents TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, document_id, revision, parent_revision, base_sha256, sha256,
          size_bytes, bytes, author_id, idempotency_key, request_sha256)
  ON artifact_edit_revisions TO app_runtime;
