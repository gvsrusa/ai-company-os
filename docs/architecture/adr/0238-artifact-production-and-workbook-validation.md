# ADR-0238: Artifact production and workbook validation

- **Status:** Accepted (23a: shared artifact-production job; spreadsheet producer and validator;
  migration 0228)
- **Date:** 2026-12-08
- **Owner:** database (0228), api (`artifact_production`), contracts (`artifact-production.ts`),
  web (criterion evidence › Produce spreadsheet)
- **Builds on:** ADR-0233 (source revisions and criterion selection, 22a/22b), ADR-0214
  (review in place)
- **Source:** docs/design/cowork/BATCH5.md §23a

## Context

A task's acceptance criterion often asks for a spreadsheet: a deduplicated table, totals per
group, a chart. A model writing workbook XML, or a CSV renamed `.xlsx`, gives a file nobody can
trust: formulas may be wrong, cached values may disagree with them, imported text may become
formulas, and the archive may carry macros or external links. The person needs an editable
workbook whose numbers were checked against the source by something other than the code that
wrote it, and the record of who produced it from what.

## Decision

1. **One format-neutral job.** `artifact_production_jobs` holds the task and criterion (of the
   version reviewed), pinned input revisions (22b `SourceRevision`, reached only through the
   criterion's evidence and reauthorized), the AI employee and optional skill version, the
   execution location, limits, producer and validator builds and the spec. Later formats (23b–e)
   add their own spec beside `spreadsheet`; the job, inputs, attempts, outputs, validation and
   reader receipts are shared.
2. **Preview, then confirm by digest.** The preview resolves every value the person reviews and
   digests it. Confirm (Idempotency-Key) re-resolves in its own transaction and refuses with 412
   `artifact_production_preview_stale` when anything changed. Nothing runs from a preview.
3. **Leased, fenced attempts.** Each attempt takes a lease (timeout + 30 s), re-reads and
   re-hashes its inputs (a changed input fails with `input_changed`), and completes only while
   its attempt number, owner and live lease still match. An expired lease shows as
   `worker_lost`; the next attempt marks the old dispatch lost. The first attempt runs at
   confirm.
4. **Only a qualified route runs.** The one qualified location is the API process with no
   network access from the producer (`platform_network_denied`): a pure Rust writer and
   validator with no process spawn. A private worker location, or an employee or input on a
   private pool, is refused with 409 `artifact_production_route_unqualified`; nothing falls back
   to the platform.
5. **Producer.** `rust_xlsxwriter =0.104.0` writes the data sheet (imported text always as text;
   typed number, integer and date cells), and a `Summary` sheet of the producer's own formulas,
   each with its cached result computed in exact decimal arithmetic (scaled integers, half away
   from zero), plus an optional chart over the summary ranges. Group equality is `=`
   (case-insensitive in spreadsheet apps), so groups that differ only by case are refused rather
   than silently merged. Macro-bearing, binary and archive inputs, invalid encodings, missing
   columns, untyped values and limit breaches are refused with stated reasons.
6. **Independent validator.** A separate module opens the written bytes with its own archive
   (`zip =9.8.2`) and XML reader, refuses macros, external links, DTDs and oversized archives,
   recomputes every expected value from the pinned source with its own parser and arithmetic,
   and checks 13 named checks (sheets, header, row count, cell types, data values, admitted
   formulas only, group and grand totals, requested totals, number format, chart ranges, CSV
   summary). Only a passed validation makes the job `validated`.
7. **Outputs and evidence.** Output bytes are artifacts of kinds `workbook` and `workbook_csv`,
   never served by the raw artifact URL; the download route re-checks the digest and the
   caller's access to every input. CSV holds summary values only, with its loss stated, and
   alone never meets the gate. A validated workbook is offered as task evidence
   (`artifact_production`) for the reviewer to cite; producing it records no acceptance.
8. **Reader receipts.** What an independent spreadsheet reader showed (recalculated summary
   cells, an edit to a source cell, the values after reopening and the chart ranges) is recorded
   by a reviewer and compared server-side with the validator's expectation and the recomputed
   edit. A passed receipt for the delivered digest is shown as "independently accepted". The
   platform never claims a reader opened a file without a receipt.

## Consequences

- Workbooks are reproducible (fixed creation date), digest-addressed and explained by their
  checks. A mismatching file is visible as `validation_failed` and never offered as evidence.
- One input per job; joins are refused (`join_not_supported`) until a later slice qualifies them.
- Office (Excel, Numbers, LibreOffice) qualification is a reader receipt, not something the
  platform asserts. At the time of this slice only a non-Office engine (Python `formulas`) was
  exercised against the sample, by `scripts/independent-workbook-reader.py`.

## Addendum: 23b image production (2026-12-08)

Built on the shared job contract above and the output-custody schema of migration 0239 part 2
(ADR-0245); no migration and no new ADR.

1. **Spec and routes.** An image job is the same job with format `image` and an `image` spec
   (`operation` is `process`, `generate`, `edit` or `recognize`). Preview, confirm, retry and
   reader receipt use the existing routes (dispatched by the body's `image` key, or a receipt's
   `operation`). Two routes are added: `GET …/artifact-productions/image-operations` (which
   operations are qualified, and why not) and `GET …/{job}/outputs/{role}/{output}` (one
   identified output, digest-checked, with every input reauthorized; only role `image` today).
2. **Only deterministic processing is qualified.** `process` (crop, resize with `fit` exact or
   inside, convert to PNG or JPEG with a stated quality) runs in the API process with no network
   access. `generate`, `edit` and `recognize` need a model that returns or reads images; no model
   route is qualified for image input or output (`Operation::ImageInput` is not sendable), so they
   are refused with 409 `artifact_production_route_unqualified` and reasons
   `image_generation_unavailable`, `image_edit_unavailable`, `image_recognition_unavailable`.
   Nothing is generated, faked or charged. The request shape for them (instruction, masks,
   consent per input, per-image and batch spend caps, model route) is validated so that the
   person sees exactly what is missing.
3. **Producer.** `image =0.25.10` (png and jpeg only, Triangle filter, fixed encoder settings).
   Inputs are PNG or JPEG only (WebP and anything else is `unsupported_input`), at most
   8192 px a side and the job's pixel limit; a non-identity EXIF orientation is refused rather
   than applied. Outputs carry no metadata. Each output states its losses (`exif_removed`,
   `color_profile_removed`, `bit_depth_reduced`, `alpha_dropped`, `resampled`,
   `lossy_compression`), shown at preview and kept on the output row.
4. **Independent validator.** Outputs are decoded by `zune-png =0.5.2` and `zune-jpeg =0.5.15`,
   not by the producer's decoders or encoders (a JPEG _source_ is decoded by zune-jpeg on both
   sides; the check says so). Seven checks per image: source digest, independent decode, format,
   dimensions (against the planned and any person-expected size), pixels (rebuilt from the
   source with the validator's own area-average/bilinear sampler, mean and max tolerances per
   lossless, resized and lossy cases), metadata removed (PNG chunk and JPEG segment walk), and
   output size.
5. **Batches are all or nothing.** Up to four inputs, one output (role `image`, key `item-N`,
   ordinal N) and one validation each. The job is `validated` only when every item passes, and
   only then is each image offered as task evidence. A task closed while an attempt runs fences
   it (`task_closed`).
6. **Custody.** Images are artifacts of kind `production_image`, never served by the raw
   artifact URL. Reader receipts for images record `open_render` (format, width, height, losses
   seen) and are compared with the passed validation's expectation.

### Gaps in 0239 for the unqualified operations

Qualifying a model operation later needs schema that 0239 does not have: an output role and MIME
for recognized text (format `image` admits only roles `image` and `display` and image MIMEs),
and a spend ledger keyed per job, attempt, item and model call for image model charges.

## Addendum: Word documents and fillable forms (Cowork 23c, 2026-12-08)

The same reviewed job (preview, confirm with Idempotency-Key and preview digest, leased attempt
with input rehash, fenced completion) now also produces DOCX. No new migration: migration 0239
part 2 (ADR-0245) already admits format `docx`, output roles `document`/`form`, `output_key`,
`ordinal`, `losses`, and receipt `operation`/`observation`/`losses`.

- **Request.** A body with a `word` member (`WordProductionRequest`) instead of `spreadsheet`: a
  document or form with sections (stable id, heading level 1–3, paragraphs, optional `fromSource`
  heading and table) and, for a form, typed fields (text, multiline, date, checkbox, dropdown)
  with stable ids, labels, defaults and constraints. Ids are unique across sections and fields.
  Inputs are at most one text source (Markdown headings) and one DOCX template, each the
  criterion's evidence. `missing_section` and `join_not_supported` are refused at preview.
- **Templates.** Only the template's styles (and numbering) are carried, byte for byte, and its
  body is replaced; headers, footers, theme and page setup are dropped and stated as losses. A
  macro-bearing (`vbaProject`, macro content types) or externally linked (`TargetMode="External"`)
  template is refused, as are malformed or over-expanding archives.
- **Producer** (`word/producer.rs`) writes WordprocessingML with the already-pinned `zip` crate at
  a fixed timestamp. Headings use Heading1–3 with bookmark `sec_<id>`; fields are content controls
  (`w:sdt`) tagged with their id. `required` and `maxLength` are not enforceable in Word and are
  stated as losses; the reader receipt checks them.
- **Validator** (`word/validator.rs`, `word/docx.rs`) is independent of the producer: its own ZIP
  central-directory reader (CRC and expansion checked), its own XML scanner and its own reading of
  the source. It checks archive safety, package types, styles (template digest), title, sections,
  paragraphs, tables, form controls and editability against values expected from the request and
  pinned input bytes only.
- **Reader receipts** for a Word output name an operation (`edit_reopen` for a document,
  `fill_form` for a form) and an observation (opened, edit, fill, after reopen); the API compares
  it with the job and records `passed` or `failed` with mismatches. `scripts/independent-docx-reader.py`
  (Python standard library only) is a standards-based reader, not an Office application. Word and
  LibreOffice qualification was not run for this slice.
- Word outputs are served only through the job's download route (and the BFF), never the raw
  artifact route.

## Addendum: editable presentation decks (Cowork 23d, 2026-12-08)

No new migration: 0239 part 2 (ADR-0245) already admits format `pptx`, output role `deck`,
artifact kind `deck`, output `ordinal`/`output_key`/`losses` and receipt
`operation`/`observation`/`losses`.

- **Request.** A deck request is the 23a request with a `deck` member (profile `presentation`,
  `pitch`, `morph` or `morph_3d`; ordered slides with title, bullets, named shapes, an optional
  native chart or pinned image, a requested Morph transition and a source input). Previewed,
  digest-bound and confirmed under an Idempotency-Key exactly as a workbook; the job's `spec` holds
  the deck and its attempts run under the shared lease and fence (`decks/flow.rs`).
- **Producer** (`decks/producer.rs`) writes PresentationML with the already-pinned `zip` crate at a
  fixed timestamp, so identical inputs give identical bytes. Text is editable text boxes; shapes
  are named `!!<key>` (the PowerPoint Morph pairing convention); charts are native chart parts with
  an embedded workbook written by the already-pinned `rust_xlsxwriter`; each input's digest is
  recorded in `docProps/custom.xml`.
- **Validator** (`decks/validator.rs`) is independent of the producer: its own bounded archive
  reading (refusing macros, binary/ActiveX parts and external relationships) and the validator-side
  XML scanner of 23a. It checks package, slide order, slide text, editable objects, charts (values
  from the embedded workbook), media, source links, pitch section order and transitions against
  values expected from the request and pinned input bytes only.
- **Features are qualified one by one** and shown so before anything runs:
  - `editable_deck`, `pitch_order`: qualified (validator plus an `edit_reopen` reader receipt).
  - `morph`: `structure_only`. The transition is written as `p159:morph` inside
    `mc:AlternateContent` with a fade fallback and validated structurally. Its playback is
    recorded only by an `open_render` receipt naming the reader that played it; until then it is
    "not run". A receipt that reopens the deck with the Morph flattened fails.
  - `model3d`: unsupported. No 3D media type can be pinned as an artifact and no 3D-capable reader
    exists here, so a `morph_3d` profile or a slide `model3d` is refused before queueing (409
    `artifact_production_route_unqualified`).
- **Independently accepted** requires a passed `edit_reopen` receipt for the delivered digest and,
  when Morph was requested, a passed `open_render` receipt too. Any loss the reader states fails
  the receipt. `scripts/independent-deck-reader.py` (Python standard library only) is a
  standards-based reader, not PowerPoint: it cannot play Morph. PowerPoint, Keynote and
  LibreOffice qualification was not run for this slice.
- Decks are served only through the job's download route (and the BFF), never the raw artifact
  route. Receipt dispatch: a deck receipt is recognised by its observation (`slideOrder` or
  `presentationMode`) ahead of the Word and image receipt hooks.

## Addendum: Markdown, PDF and qualified conversions (Cowork 23e, 2026-12-08)

The same reviewed job now converts documents. No new migration: migration 0239 part 2 (ADR-0245)
already admits format `conversion`, output roles `markdown`/`pdf`, artifact kinds `markdown` and
`pdf`, per-output `losses` (jsonb), `output_key`, per-output validations and receipt
`operation`/`observation`/`losses`.

- **Profiles, each qualified separately.** A body with a `conversion` member
  (`ConversionProductionRequest`) names one profile. `markdown_to_pdf` and `pdf_to_markdown`
  (text-bearing PDFs only) are available. `markdown_to_docx` is listed but **unavailable**: it
  needs the 23c Word writer plus its own edit/reopen qualification, and is refused with 409
  `artifact_production_route_unqualified`; nothing approximates it. OCR of scanned PDFs is not
  qualified (`image_only_pdf`). The source type is sniffed from the bytes (`%PDF-`, or UTF-8
  text), not taken from the stored MIME. Encrypted PDFs, PDFs with JavaScript/launch/embedded
  files, and Markdown with script, iframe, `on*=` handlers or `javascript:` links are refused.
- **Losses are stated per element**, at preview (`expectedLosses`) and on the output (`losses`):
  e.g. `image 1: image_not_embedded`, `paragraph 4: missing_glyph`, `page 2: layout_not_preserved`.
  The request says what must be kept (`preserve`: text order, headings, links, tables, images)
  and a text-loss tolerance in ‰; a requested preservation broken by an expected loss is listed
  in `conflicts` at preview and fails validation.
- **Producer** (`conversion/`) runs in the API, network-denied. Markdown is parsed with
  `pulldown-cmark =0.13.6`; the PDF is written by hand (PDF 1.7, deterministic, the standard
  Helvetica/Courier faces with WinAnsiEncoding, outline from headings, URI link annotations,
  tables drawn as a grid). Characters outside Windows-1252 are drawn as `?` and stated as
  `missing_glyph`; images are never fetched. PDF → Markdown reads with `lopdf =0.47.0`: text in
  content order, `#` headings from the outline, link targets per page. The Chromium-based
  `crates/render` was not reused: it is a separate process with its own network posture, and the
  standard faces suffice for a measured, deterministic lane.
- **Validator** never calls the producer. It reads the source itself (CommonMark walk or its own
  content-stream text walk over lopdf's object model) and the delivered bytes, and measures text
  order (in-order word match, ‰ missing), headings, links, tables (each table matched from its
  best start), images, bounds and active content. For PDF → Markdown the validator and producer
  share lopdf's object parser (not the text walk); the reader receipt is the independent check.
- **Reader receipts.** A PDF output is accepted by `compare_pages` (page count and text an
  independent renderer extracted, e.g. poppler `pdftotext`); a Markdown output by `edit_reopen`
  (one find/replace saved, text and headings after reopening). `independentlyAccepted` needs a
  passed receipt of the required operation on the delivered digest. Receipt dispatch: a
  `compare_pages`/`edit_reopen` body is claimed for a `conversion` job first; any other job falls
  through to the deck, Word and image lanes.
- **No display derivative** is generated; the PDF is downloaded as an attachment. Outputs are
  served only through the job's download route (and the BFF, which rechecks type, `%PDF-`
  magic, bound and digest), never the raw artifact route.
