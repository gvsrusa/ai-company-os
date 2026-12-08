# ADR-0233: Artifact derivatives and successor access

- **Status:** Accepted (22b: source-revision contract, criterion-bound derivatives, inert profile
  for text, Markdown, code, diff, CSV, HTML and PNG; converter formats not qualified; 22c addendum
  below: successor edits of text, code, Markdown and HTML, migration 0219)
- **Date:** 2026-12-08
- **Owner:** database (0218, 0219), api (`artifact_derivatives`, `artifact_edits`), contracts
  (`artifact-derivatives.ts`, `artifact-edits.ts`), web (criterion evidence reader › Safe view,
  Edit as successor)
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

## Addendum (22c, 2026-12-08): successor edits

Migration 0219, api `artifact_edits`, contracts `artifact-edits.ts`, web criterion reader › **Edit
as successor**. Source: docs/design/cowork/BATCH4.md §22c.

1. **Document identity.** An edit document is keyed by its editing destination (the criterion's
   task, in its project and company) and the exact `ArtifactSourceRevision` (kind, artifact,
   run-file sequence, source digest). The source is revision 0: it is read through
   `source::read_bytes` (re-read, re-hashed) and never copied, so the same file name from two
   revisions is two documents, and a newer run-file write is a separate, selectable source.
2. **Routes, all criterion-bound.** `GET /v1/tasks/{taskId}/artifact-edits` (open: state, editable
   kind, head, history), `GET …/revisions/{n}` (text of one revision, bytes re-hashed against the
   stored digest), `GET …/compare?base=&head=` (bounded line diff, the run-file comparison shape)
   and `POST …/revisions` (save). Every request carries the 22a selection and re-runs
   `source::authorize`; there is no route addressed by digest or document ID.
3. **Independent authorization.** Source read is the 22a/22b rule (`project.read`, the artifact's
   export restriction and `run.read`). Destination write is `task.write`, checked separately; a
   reader who may not write (an auditor) opens the document `read_only`. The save body names
   `destinationTaskId`, which must equal the criterion's task (`artifact_edit_destination_mismatch`
   otherwise); it is checked, never used as authority.
4. **Editable kinds.** Text (`text/plain`, and CSV edited as text), code (by extension, including
   diffs and patches), Markdown and HTML, each UTF-8 without NUL and at most 256 KiB
   (`oversized` beyond). PNG, converter formats and anything else are `unsupported` /
   `not_text`. HTML is edited and returned as source text inside JSON (`no-store`,
   `default-src 'none'; sandbox`); nothing renders or fetches it. Office/PDF editing is not offered
   and does not depend on converter qualification.
5. **Save transaction.** `If-Match: "<head>"` (428 without, `"0"` for the source) and an
   `Idempotency-Key` are required. In one transaction: destination check, per-caller key lock,
   source re-authorization and re-hash, `sourceSha256` equal to the opened source, the receipt
   check (same key and request digest replays the saved revision with `replayed: true`; same key,
   other bytes is `idempotency_key_reuse`), then the document row is created if absent and locked
   (`FOR UPDATE`), its head compared with If-Match and swapped while the successor (parent = the
   checked head, base and successor digests, author, time, key and request digest) is inserted.
   A stale save is 412 `artifact_edit_head_changed` with the current head (and ETag) and the
   draft's digest; nothing is written and the client keeps the draft for comparison and an
   explicit decision. Text equal to the head is `artifact_edit_unchanged`.
6. **What a save never does.** It writes no artifact, run event, evidence, publication,
   citation, acceptance or receipt, and never changes the reviewed bytes; a recorded criterion
   keeps resolving to its original digest until a reviewer separately cites other work. Private-root
   publication of a successor, if ever requested, goes through a separate 10 review.
7. **Custody and retention.** Successor bytes live in `artifact_edit_revisions` in the primary
   PostgreSQL (the approved private boundary), insert-only for `app_runtime`; documents allow only
   the head columns to change. Both tables have ENABLE+FORCE RLS on the current tenant and active
   membership and composite tenant/company/project/task FKs. Deleting the source artifact cascades
   to its documents and revisions; every historical read is subject to the reader's current
   access to the source. Durable workbench tabs, split view, snapshots and dirty-close recovery
   belong to 22d; the editor keeps unsaved buffers only in the open page.

## Addendum (22d, 2026-12-08): pinned workbench tabs, recoverable drafts and snapshots

Migration 0227, api `artifact_workbench`, contracts `artifact-workbench.ts`, web criterion reader ›
**Workbench**. Source: docs/design/cowork/BATCH5.md §22d.

1. **A personal layout per project.** `artifact_workbenches` holds one layout per (tenant,
   project, person) with a layout revision, split mode (`single`/`split`) and the active tab of
   each pane. `GET /v1/projects/{projectId}/artifact-workbench` returns it (ETag: the revision);
   `PUT` (`task.write`, like every workbench mutation; an auditor only reads) replaces it under
   `If-Match` (`"0"` before the first save). A stale revision changes
   nothing and is 412 `artifact_workbench_layout_changed` with the current layout. Every row is
   personal: RLS on tenant, active membership **and** `auth.current_user_id()`, so another person
   (or the same browser after an account switch) sees only their own workbench.
2. **Tabs are addressed by their own ID.** A tab (at most 12) keeps for life the full 22a
   selection (task, position, criterion text, task version or transition, evidence) and the
   source identity it resolved to when opened (kind, artifact, run-file sequence, digest), so two
   tabs of the same file name at distinct revisions are distinct. A new tab's task must be in the
   workbench's project (composite tenant/company/project/task FK; another project is
   `artifact_workbench_tab_unavailable`) and its evidence readable now. Every read re-runs
   `locate` (22b `source::authorize` + 22c editable check); a selection that now resolves to other
   bytes is `stale`, one the caller can no longer read is `inaccessible` and withholds its source and
   draft. Nothing is served from the stored identity.
3. **Drafts and dirty close.** `PUT …/tabs/{tabId}/draft` (`task.write`, editable tabs only)
   stores one bounded draft (≤256 KiB UTF-8, no NUL) with its base revision and digest (re-read
   and re-hashed now), the head seen and its own digest; `DELETE` is **Discard draft**. A layout
   update that closes a tab holding a draft without naming it in `discardDrafts` is 409
   `artifact_workbench_draft_pending` and changes nothing, so the client offers **Save**,
   **Discard draft** or **Cancel close**. Save is the 22c save; its stale result returns the
   current head and the client keeps the draft.
4. **Snapshots are references.** `POST …/snapshots` names one revision of a tab (0 = the reviewed
   source, else a 0219 successor) after re-reading and re-hashing it; no bytes are copied. Read,
   compare (`…/compare`, against the current head, ETag: the head) and restore each re-resolve the
   stored selection and identity and re-hash the revision.
5. **Restore through the 22c save path.** `POST …/snapshots/{id}/restore` needs `task.write`,
   `If-Match: "<head>"` (the head the person compared against), an `Idempotency-Key` and
   `snapshotSha256` (the bytes compared). It calls the shared `artifact_edits::commit` (key lock,
   receipt, document lock, head compare-and-swap, successor insert), so an intervening save or
   restore is 412 `artifact_edit_head_changed` with the current head and requires a fresh
   comparison. Bytes equal to the checked head are reported `unchanged` without a successor. The
   content-free receipt (`artifact_workbench_restores`) binds the snapshot, historical revision and
   digest, checked head and digest, outcome and new successor (FK, and `successor = head + 1`),
   with the key and request digest; a lost reply replays it, a reused key is
   `idempotency_key_reuse`. Restore never changes the reviewed bytes, evidence, receipts or
   acceptance.
6. **Retention.** Tabs, drafts and snapshots cascade from the source artifact (and snapshots of a
   successor from its 0219 revision); a purged source therefore leaves no draft or snapshot, and an
   old snapshot URL is 404. Because every use re-resolves and re-hashes, a restored backup that
   still holds rows for a deleted source serves nothing from them. Owner-run
   `artifact_workbench_purge(tenant)` deletes drafts untouched for 30 days, layouts unused for 30
   days and restore receipts after 90 days.
7. **Not offered.** No private-root publication, export or sharing of a workbench, draft or
   snapshot; publication of a successor stays a separate reviewed 10 action. Office formats stay
   out until 23a's independent validation.

## Addendum — Cowork 22e: qualified viewer profiles and the reviewed HTML excerpt (2026-12-08)

No migration; this extends the 22b derivative identity and reuses ADR-0244's review semantics.

1. **Viewer profiles are renderer builds.** `math-v1` (`aicos-viewer-math@2026.12.1`),
   `mermaid-v1` (`aicos-viewer-mermaid@2026.12.1`), `wavedrom-v1`
   (`aicos-viewer-wavedrom@2026.12.1`) and `html-excerpt-v1` (`aicos-html-excerpt@2026.12.1`) are
   served under `/v1/tasks/{task_id}/artifact-derivatives/profiles/{profile}` (GET status, POST
   render with `task.review`, GET `…/pages/{page}` bound to the page digest), with the same
   criterion selection, reauthorization, dedup (source revision + build + profile), retention,
   retirement (`artifact_renderer_retirements` → `renderer_retired` disposal) and
   `no-store`/sandbox CSP as the inert profile. The inert routes and their strict contracts are
   unchanged, so the flattened HTML reader stays available.
2. **Isolation by construction.** Each build parses the source in process, bounded (characters,
   depth, nodes, edges, lanes, cycles, blocks), with no network, process or third-party renderer,
   and stores one `table`/`application/json` page per block: an **inert model** — a MathML element
   tree from a fixed whitelist, a laid-out flowchart/sequence diagram, or timing runs — plus a text
   alternative. Commands that could reach outside the document (`\href`, `\url`, `\includegraphics`,
   Mermaid `click`/`href`) are refused or dropped and reported as fidelity loss. The browser draws a
   model with fixed MathML/SVG elements and escaped text; nothing from an artifact becomes markup,
   a URL, a style or an event handler. A block a build cannot read is kept as source with a stable
   reason (`invalid_syntax`, `exceeds_limits`, `diagram_type_not_qualified`, …). No iframe is used:
   the web app's CSP forbids framing, and an inert model needs no script sandbox.
3. **HTML excerpt.** `html-excerpt-v1` stores the visible text of authorized HTML as numbered
   blocks (forms and their values, scripts, embeds, media, comments, hidden content and every
   attribute — event handlers, URLs, styles — removed). `POST /v1/tasks/{task_id}/html-excerpts/
preview` (`task.write`) takes only a block range and a destination conversation, re-reads and
   re-hashes the source bytes, and returns the exact sanitized text, the source revision, the
   destination's recipients and `recipientRevision`, a 15-minute expiry and a
   `disclosureDigest` over all of them. `POST /v1/cowork-sessions/{session_id}/html-excerpts`
   re-derives everything under a per-person request lock and the destination row lock; any
   difference is 412, a destination the caller cannot write in (or of another project) is 409.
4. **Delivery and receipt.** The excerpt becomes the caller's ordinary, non-executable message in
   that conversation with a `task` reference (the 0208 append). The 0238 disclosure table requires a
   source session and message, so it cannot hold an artifact-sourced receipt without a migration;
   the message itself is the receipt: `client_message_id` = the client request ID, its content
   digest binds the text and the task reference. A replay of the same review returns the same
   message (200); another request under that ID is `idempotency_key_reuse`. No model is called and
   no turn starts. Because the delivered message is an ordinary message, a later `@@` disclosure of
   it is possible (an explicit second hop by its author); recording 22e receipts in a disclosure
   table is left to a later migration.
