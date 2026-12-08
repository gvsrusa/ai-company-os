/**
 * ADR-0233 (Cowork 22b): derivatives of the exact reviewed source, and the source-revision
 * identity successor edits (22c) build on.
 *
 * A derivative is a safe, paged view (text, table or validated image pages) of one immutable
 * source revision: an artifact, or one run-file write (run, event seq, path) that artifact holds,
 * with the SHA-256 its evidence recorded and the MIME type observed when it was read. It is only
 * ever reached through a criterion selection the API reauthorizes on every request (22a); no row
 * here is looked up by digest alone.
 *
 * - `artifact_derivatives`: one render of one source revision by one renderer build and profile,
 *   deduplicated within its custody scope (tenant, company, project). It carries the job lifecycle
 *   (queued, leased, completed, failed) with the lease and the digest of the short-lived,
 *   input-scoped job grant an isolated worker would hold, the renderer identity, the outcome and
 *   the output manifest digest. Unpinned rows expire 30 days after last use; a row reached through
 *   a recorded (receipt) citation is pinned and follows its parent's retention. A disposed row
 *   keeps its identity and receipt; a later render creates a new row.
 * - `artifact_derivative_pages`: the output bytes, one row per page/sheet/frame, each with its own
 *   digest and bounds. Deleted on disposal; cascades from its derivative.
 * - `artifact_derivative_disposals`: insert-only receipts of what was disposed and why.
 * - `artifact_renderer_retirements`: operator-written (owner role); a retired build renders
 *   nothing and its outputs are no longer served.
 *
 * Only the in-process inert profile (byte validation and inert text/table/PNG pages; no converter
 * process, no network) runs in this slice. Profiles that need an external converter stay disabled
 * until an isolated, network-denied worker is qualified per format (ADR-0233).
 */
CREATE TABLE artifact_renderer_retirements (
  renderer_build text PRIMARY KEY CHECK (renderer_build ~ '^[a-z0-9][a-z0-9._@/-]{0,99}$'),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  retired_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE artifact_derivatives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('artifact', 'run_file')),
  artifact_id uuid NOT NULL,
  run_id uuid,
  event_seq integer CHECK (event_seq >= 0),
  path text CHECK (char_length(path) BETWEEN 1 AND 1024),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  source_mime text NOT NULL CHECK (char_length(source_mime) BETWEEN 1 AND 200),
  renderer_build text NOT NULL CHECK (renderer_build ~ '^[a-z0-9][a-z0-9._@/-]{0,99}$'),
  profile text NOT NULL CHECK (profile ~ '^[a-z0-9][a-z0-9-]{0,49}$'),
  job_state text NOT NULL CHECK (job_state IN ('queued', 'leased', 'completed', 'failed')),
  lease_owner text CHECK (char_length(lease_owner) BETWEEN 1 AND 200),
  lease_expires_at timestamptz,
  grant_sha256 text CHECK (grant_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  grant_expires_at timestamptz,
  outcome text CHECK (outcome IN ('available', 'unsupported', 'corrupted', 'failed')),
  reason text CHECK (reason ~ '^[a-z_]{1,40}$'),
  format text CHECK (format ~ '^[a-z0-9]{1,20}$'),
  page_count integer NOT NULL DEFAULT 0 CHECK (page_count BETWEEN 0 AND 200),
  truncated boolean NOT NULL DEFAULT false,
  fidelity_loss text[] NOT NULL DEFAULT '{}' CHECK (cardinality(fidelity_loss) <= 10),
  output_sha256 text CHECK (output_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  pinned boolean NOT NULL DEFAULT false,
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  last_used_at timestamptz NOT NULL DEFAULT now(),
  disposed_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CHECK ((source_kind = 'run_file') = (event_seq IS NOT NULL AND path IS NOT NULL)),
  CHECK (source_kind <> 'run_file' OR run_id IS NOT NULL),
  CHECK ((job_state = 'leased') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((grant_sha256 IS NULL) = (grant_expires_at IS NULL)),
  CHECK ((job_state IN ('completed', 'failed')) = (outcome IS NOT NULL AND completed_at IS NOT NULL)),
  CHECK (outcome IS DISTINCT FROM 'available' OR (output_sha256 IS NOT NULL AND page_count > 0)),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, artifact_id)
    REFERENCES artifacts (tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id)
);
-- Deduplicate within the custody scope: one live render per source revision, build and profile.
CREATE UNIQUE INDEX artifact_derivatives_dedup
  ON artifact_derivatives (tenant_id, company_id, project_id, source_kind, artifact_id,
                           coalesce(event_seq, -1), source_sha256, renderer_build, profile)
  WHERE disposed_at IS NULL;
CREATE INDEX artifact_derivatives_expiry
  ON artifact_derivatives (tenant_id, last_used_at) WHERE disposed_at IS NULL AND NOT pinned;

CREATE TABLE artifact_derivative_pages (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  derivative_id uuid NOT NULL,
  page integer NOT NULL CHECK (page BETWEEN 0 AND 199),
  kind text NOT NULL CHECK (kind IN ('text', 'table', 'image')),
  mime text NOT NULL CHECK (mime IN ('text/plain; charset=utf-8', 'application/json', 'image/png')),
  sha256 text NOT NULL CHECK (sha256 ~ '^sha256:[0-9a-f]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  bytes bytea NOT NULL,
  width integer CHECK (width BETWEEN 1 AND 8192),
  height integer CHECK (height BETWEEN 1 AND 8192),
  truncated boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, derivative_id, page),
  CHECK (octet_length(bytes) = size_bytes),
  CHECK ((kind = 'image') = (width IS NOT NULL AND height IS NOT NULL)),
  CHECK ((kind = 'image') = (mime = 'image/png')),
  FOREIGN KEY (tenant_id, company_id, derivative_id)
    REFERENCES artifact_derivatives (tenant_id, company_id, id) ON DELETE CASCADE
);

CREATE TABLE artifact_derivative_disposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  derivative_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('expired', 'renderer_retired', 'superseded')),
  pages_disposed integer NOT NULL CHECK (pages_disposed >= 0),
  bytes_disposed bigint NOT NULL CHECK (bytes_disposed >= 0),
  disposed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, derivative_id),
  FOREIGN KEY (tenant_id, company_id, derivative_id)
    REFERENCES artifact_derivatives (tenant_id, company_id, id) ON DELETE CASCADE
);
-- Receipts are insert-only for app_runtime (no UPDATE/DELETE grant); they leave with their
-- derivative only when its source is deleted.

ALTER TABLE artifact_derivatives ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_derivatives FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_derivative_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_derivative_pages FORCE ROW LEVEL SECURITY;
ALTER TABLE artifact_derivative_disposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_derivative_disposals FORCE ROW LEVEL SECURITY;

CREATE POLICY artifact_derivatives_runtime ON artifact_derivatives FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifact_derivative_pages_runtime ON artifact_derivative_pages FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifact_derivative_disposals_runtime ON artifact_derivative_disposals
  FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

REVOKE ALL ON artifact_derivatives, artifact_derivative_pages, artifact_derivative_disposals,
  artifact_renderer_retirements FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON artifact_renderer_retirements TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, source_kind, artifact_id, run_id, event_seq, path,
          source_sha256, source_mime, renderer_build, profile, job_state, outcome, reason, format,
          page_count, truncated, fidelity_loss, output_sha256, pinned, requested_by, completed_at),
  UPDATE (pinned, last_used_at, disposed_at)
  ON artifact_derivatives TO app_runtime;
GRANT SELECT, INSERT, DELETE ON artifact_derivative_pages TO app_runtime;
GRANT SELECT, INSERT (tenant_id, company_id, derivative_id, reason, pages_disposed, bytes_disposed)
  ON artifact_derivative_disposals TO app_runtime;
