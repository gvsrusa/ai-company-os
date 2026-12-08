# ADR-0233: Artifact derivatives and successor access

- **Status:** Accepted (22b: source-revision contract, criterion-bound derivatives, inert profile
  for text, Markdown, code, diff, CSV, HTML and PNG; converter formats not qualified; 22c extends
  this ADR for successor edits)
- **Date:** 2026-12-08
- **Owner:** database (0218), api (`artifact_derivatives`), contracts
  (`artifact-derivatives.ts`), web (criterion evidence reader › Safe view)
- **Builds on:** ADR-0214 (review in place) and the 22a criterion-evidence reader, ADR-0204
  (renderer build identity and retirement)
- **Source:** docs/design/cowork/BATCH4.md §22b, DECISIONS.md Batch 4 reservations (0218 / 0233;
  0219 / reuse 0233 for 22c)

## Context

A reviewer judges a criterion against evidence bytes. Many of those bytes are not readable as
they are: a CSV is a table, an HTML page is active content, a long Markdown file needs pages, and
PDFs or Office documents need a converter. Converting untrusted bytes is dangerous, and a
converted view is only useful if it provably comes from the exact bytes that were reviewed. Slice
22c will let a person edit a reviewed file as a successor revision, so the identity of "the bytes
that were reviewed" must be a stable contract, not a detail of the renderer.

## Decision

1. **Source-revision identity (frozen for 22c).** `ArtifactSourceRevision` is
   `{kind: artifact | run_file, artifactId, runId, seq, path, sha256, mime}`: one immutable
   artifact, or the one run-file write (run, event sequence, path) that artifact holds, with the
   SHA-256 its evidence recorded and the MIME type observed when the bytes were read. A run-file
   revision always names its run, sequence and path; an artifact revision names neither. It is
   issued only by `artifact_derivatives::source::authorize`, which resolves a criterion selection
   through the 22a reader in the caller's transaction and refuses with an explicit state
   (`none_recorded`, `missing`, `stale`, `mismatched`, `denied`, `unsupported`/`external_source`).
   The identity grants nothing by itself: it travels with its `CriterionSourceContext` (task,
   version or receipt transition, position, exact criterion text, evidence ID), and every later
   read re-runs the authorization with that context. 22c takes this revision plus the caller's
   separately authorized editing destination; `source::read_bytes` re-reads and re-hashes the
   bytes and yields nothing when they no longer match.
2. **Criterion-bound requests only.** `POST /v1/tasks/{taskId}/artifact-derivatives` (render),
   `GET` (status and manifest), `GET …/pages/{page}` (text, table or image dimensions) and
   `GET …/pages/{page}/image` (validated PNG) all take the 22a selection. There is no route that
   accepts a digest, artifact ID or derivative ID as an address. Page reads also carry the page
   digest the manifest showed; a different digest, or stored bytes that no longer hash to it, is 404. Rendering is a reviewer action (`task.review`); auditors read but do not render.
3. **Custody-scoped deduplication.** A derivative is unique per (tenant, company, project of the
   task, source kind, artifact, run-file sequence, source digest, renderer build, profile) among
   undisposed rows. Two criteria citing the same source share one derivative; another project or
   tenant never does. Concurrent renders converge on one row (`ON CONFLICT … DO NOTHING`).
4. **Digest checks at each boundary.** The 22a reader verifies the stored bytes against the
   evidence's digest before a render is requested; the renderer re-reads and re-hashes them; each
   page's digest is computed when stored and recomputed before it is served; the manifest digest
   (`outputSha256`) is SHA-256 over `"<page>:<kind>:<sha256>\n"` per page. Displayed bytes trace
   to page digest → manifest → renderer build/profile → source digest → evidence.
5. **Inert profile only; converters stay disabled.** `aicos-inert@2026.12.1` / `inert-v1` runs in
   process and never starts a process, opens a file or touches the network. It produces: text
   pages (≤500 lines, ≤64 KiB, ≤50 pages) for text, Markdown (shown as source), code and diffs;
   bounded sheet pages (≤500 rows, ≤200 columns, ≤4,000 characters per cell, ≤20 pages) for RFC
   4180 CSV; HTML flattened to text with tags, comments, scripts, styles and references removed
   (fidelity loss reported); a PNG passed through only after it decodes completely within 8,192 px
   per side and 16 megapixels. Declared type, run-file extension and byte signature must agree
   (`type_mismatch` otherwise); invalid UTF-8, NUL, broken PNGs and unbalanced CSV quotes are
   `corrupted`. PDF, DOC/DOCX/ODT, XLS/XLSX/ODS, PPT/PPTX/ODP, SVG, JPEG, GIF, WebP, BMP, ICO, TIFF
   and AVIF need a converter and are `unsupported` / `not_qualified`. A converter profile may be
   enabled per format only with a qualification receipt for an isolated, network-denied worker
   (read-only inputs, bounded scratch and output, CPU/memory/time limits, cleanup evidence) and an
   amendment to this ADR. Today's artifact store only accepts PNG, plain text, HTML and CSV, so no
   such source can exist yet.
6. **Job boundary for isolated workers.** `artifact_derivatives` carries `job_state`
   (`queued`, `leased`, `completed`, `failed`), `lease_owner`/`lease_expires_at`, and the digest
   and expiry of a short-lived, input-scoped job grant. The inert profile records its jobs as
   `completed` in the request transaction. A leased job past its lease reads as `unavailable` /
   `worker_lost`; a failed one as `render_failed`; the next render request disposes it
   (`superseded`) and renders again. Worker leasing, grants and completion are the integrator's
   plumbing for the first qualified converter; `app_runtime` cannot change job columns.
7. **Retention and disposal.** Unpinned derivatives expire 30 days after last use (each status or
   page read is a use); a derivative reached through a recorded (receipt) citation is pinned and
   follows the receipt's retention. Expiry, retirement and supersession delete the output pages
   and write an insert-only `artifact_derivative_disposals` receipt (pages and bytes disposed);
   the derivative row stays as history and a later render creates a new one. Deleting a source
   artifact cascades to its derivatives, pages and receipts. Outputs live in the primary
   PostgreSQL (the approved region/private boundary); backups follow the common retention terms.
8. **Retirement.** An operator (owner role) inserts a build into
   `artifact_renderer_retirements`. A retired build renders nothing; its existing outputs are
   disposed (`renderer_retired`) on next access and no longer served.
9. **Web.** The 22a reader gains a **Safe view** section for verified sources: render, paged text,
   escaped table cells and a PNG through a criterion-bound BFF route (`no-store`, `nosniff`,
   `default-src 'none'; sandbox`, type and size re-checked). The criterion, evidence and focus
   stay in the URL (`dpage` selects the page); refusals say why in one sentence.

## Consequences

- Reviewers can read CSV and HTML evidence safely and long files in pages, traced to the exact
  reviewed digest; nothing about acceptance changes.
- Office/PDF previews remain unavailable until a converter worker is qualified per format; the
  contract and schema do not change when one is.
- 22c builds on `ArtifactSourceRevision`, `CriterionSourceContext`, `source::authorize` and
  `source::read_bytes`, owns its own persistence (0219) and reauthorizes its destination
  independently.
- Status and page reads write `last_used_at` (and may dispose expired rows), so they run in a
  read-write transaction even for auditors; that is retention bookkeeping, not a user mutation.
