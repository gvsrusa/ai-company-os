# ADR-0245: Media and transcript custody in sessions, and shared output custody

- **Status:** Accepted (14g: consented images and audio in a session, a reviewed transcription
  effect, temporary-byte disposal with receipts; and the shared output-custody schema in
  migration 0239 part 2. No model adapter sends images or audio and no speech backend is
  qualified, so model input and transcription are shown as unavailable until one is.)
- **Date:** 2026-12-08
- **Owner:** database (0239), api (`sessions/media`, `jobs.rs` media disposal), contracts
  (`session-media.ts`), web (session page › Images and audio)
- **Builds on:** ADR-0228 (session roles), ADR-0237 (session turns), ADR-0240 (reviewed effects
  bound by digest), the 23a production ADRs (XLSX jobs, outputs, validation and reader receipts)
- **Source:** docs/design/cowork/BATCH6.md §14g and "Batch 5 follow-ups and integration
  decisions"; DECISIONS.md Batch 6 row (0239 / 0245)

## Context

People want to show a screenshot or speak instead of type. Images and audio are more personal
than text: a staged file must not leak to the session before the person sends it, must not reach
a model or a speech service they did not review, and must not linger. Separately, production
jobs (23a) were XLSX-only with one output per role; later slices need other formats, private
locations, several identified outputs, declared losses and reader observations bound to the
exact delivered bytes, without changing what existing XLSX records mean.

## Decision

1. **Staged media is the uploader's alone.** `cowork_session_media` rows and their bytes
   (`cowork_session_media_bytes`, immutable) are visible to the uploader while `staged`, and to
   the session's role holders only once `sent` (row security checks tenant, active membership and
   `auth.cowork_session_role`). Intake needs `task.write`, sniffs the bytes (PNG, JPEG, WebP, GIF,
   WAV, Ogg, WebM, MP3, M4A), refuses a declared/sniffed mismatch, measures dimensions and, where
   the container states it, duration. Limits: 512 KiB (the BFF JSON body ceiling), 8192 px,
   10 minutes. Recording requires an explicit opt-in flag and is audio only.
2. **Every effect is reviewed and bound by digest.** `POST …/preview` records, per purpose
   (`send`, `transcribe`), the destination, location, audience, charge estimate, retention,
   unavailable alternatives with reasons, and a sha256 consent digest over all of it plus the
   media digest and the audience's ids. Send and transcribe must present a digest equal to the
   stored one **and** to one recomputed now; a changed audience or destination answers
   `412 session_media_consent_stale`. Send also carries the session revision
   (`412 precondition_failed`) and a client message id (replay-safe).
3. **Destinations are honest.** The only available send destination is the session itself
   (platform custody, charge 0). A model destination is reported `unavailable`
   (`media_model_input_unavailable`) because no adapter sends image or audio bytes; a
   `privateOnly` item reports it `denied` with cloud fallback denied. Transcription is recorded
   as an `unavailable` attempt with zero requests sent and no charge
   (`transcription_backend_unavailable` / `transcription_private_backend_unavailable`). Transcript
   columns exist for a qualified backend; a transcript is labelled a draft until the person sends
   their text as an ordinary message.
4. **Disposal is custodial and leaves a receipt.** Only SECURITY DEFINER functions
   (`app.definer = 'cowork-media-custody'`) change disposal state: discard (staged) or revoke
   (sent) by the uploader with If-Match, the expiry sweeper (staged past 24 h; job every 60 s
   and the `dispose-session-media` CLI), and an AFTER DELETE trigger when a session is purged.
   Each deletes the bytes, closes open transcription attempts and writes a content-free
   `cowork_session_media_disposals` receipt (reason, digest, size, bytes removed, attempts
   closed) that outlives the session for 90 days.
5. **Shared output custody (0239 part 2).** Production jobs gain formats `image`, `docx`,
   `pptx`, `markdown`, `pdf`, `conversion` and locations `private_installation` and
   `configured_endpoint` (each requiring a `location_ref`). Outputs gain `ordinal`,
   `output_key` and `losses`; uniqueness moves to (job, role, ordinal), a trigger allows only
   roles the job's format produces, and a CASE check pins each role to its permitted MIME
   types. Legacy roles (`workbook`, `csv`) keep exactly one output, so the existing single-role
   download URL still names one file. Artifacts gain the matching kinds and a kind/type pair
   check. Reader receipts gain `operation`, `observation` and `losses` and are bound to the
   delivered output by a (output id, sha256) foreign key; the workbook operation still requires
   its recalculation and edit/reopen results. New checks are `NOT VALID` so existing rows are
   untouched; existing XLSX requests, receipts and download URLs keep their meaning.

## Consequences

- Sending media through a model turn waits for an adapter that qualifies image or audio input;
  the integrator then adds a media reference to `TurnCreate` using the same consent digest.
- Dictation becomes available only when a qualified local or hosted speech backend exists; the
  attempt record already carries destination, requests sent and settlement.
- Producers of the new formats (Rust and TS) are integrator-owned and write into the schema
  above unchanged.
- The web app allows `microphone=(self)` in its Permissions-Policy; a refused microphone falls
  back to choosing a file.
