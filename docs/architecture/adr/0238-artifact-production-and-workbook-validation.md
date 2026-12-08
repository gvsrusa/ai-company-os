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
