# ADR-0175: Continue the first deliverable from a withheld attempt

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work), contracts, web (Home, project checklist, task page)
- **Amends:** ADR-0133 (checklist recovery beside a failed first run), ADR-0144 (Home setup
  links), ADR-0161 / ADR-0166 (start from an attempt's files), ADR-0170 (pinned authorization)
- **Requirements:** RUN-013, WORK-002, PRD activation metric
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

When the first coding run fails, the checklist tells the founder to move the task to Ready or to
open a run preview. The run inspector already knows two more things. The run may have withheld its
publication because the final tests did not pass (ADR-0169). And its final files may be intact and
recoverable (ADR-0161). The checklist and Home did not show either fact. After the task returned
to Ready, the task page offered "Start from these files" only for the _latest_ attempt. So a
newer attempt could quietly take the place of the one the founder meant, and a stale link fell
back to a clean start.

## Decision

1. **Eligibility from the resolver.** For a failed latest coding run, the checklist calls the
   existing file-source resolver (`resolveSource`, ADR-0161) in the same tenant transaction. It
   also checks whether the run recorded `PUBLICATION_WITHHELD`. `CodingSetupRecovery.continueFrom`
   carries the run, `eligible`, `refusal`, `pin` (`runId`, `terminalSeq`, `manifestDigest`, set
   only when eligible), `withheld`, the file and deletion counts, the bytes and the final test.
   `continueFrom` is null when the attempt left nothing to continue from: no file written, no
   working copy, a pull request, or a continuation. A refusal is still reported when the files
   exist but cannot be used: an unresolved publication, a missing or damaged artifact, too many
   files or bytes, or a changed repository. Nothing is stored, and reading starts nothing.
2. **The action carries the pin.** With a pin, the next action is labelled **Continue from this
   attempt**. Its target (`CodingSetupSubject.startFrom`) carries the pin, the failed run's
   employee and the task's repository.
   - Failed task: the checklist's own failed → ready move runs, held to the version that was read.
     Only if the move succeeds does it redirect to the task page. The URL carries `from`, `seq`,
     `digest`, `agent` and `repo`, and the fragment `#start-from-files` opens that attempt's start
     form.
   - Task already Ready: the link opens the task page in the same way.

   Home reuses the same step. It shows the final test and the files that can be kept, and labels
   its button **Continue from this attempt**.

3. **The task page resolves the pin, not the latest attempt.** It reads the pinned run's file
   source. It offers the start form only when all of these hold: the run belongs to this task, it
   is still eligible, and its terminal sequence and manifest digest equal the pin. If a newer
   attempt exists, the page names it but does not use it. If any check fails, the page shows why
   (`role="alert"`), says nothing was started, and opens no other start form. The founder confirms
   the run in the form. The start re-checks the pin: 412 for another terminal event or manifest,
   409 `file_start_unavailable` for a damaged source.
4. **Authorizations are kept.** While the task waits for other work, the recovery shows the active
   authorization's terms: its expiry and whether it starts from this attempt's files, another
   attempt's files, or a clean run (`authorization.startsFrom`, from the intent's ADR-0170 pin).
   Neither a move nor a start is offered, so nothing voids the authorization.

## Consequences

- No migration, endpoint or permission changes. The move and the start use the existing endpoints
  and their checks (`task.review` for the move, `run.start` for the start). An auditor sees the
  same facts but cannot act. Another tenant gets 404.
- Two tabs still make at most one transition (412) and one start (409, one live run per task).
- The pin is carried in a URL. It is not authority: the API resolves it again under the caller's
  tenant at the start.

## Verification

`tests/integration/setup-continue-attempt.api.test.ts` covers:

- Home → checklist → Ready → confirmed start, after a withheld attempt with an edit and a
  deletion. Both reach the new run (`run_file_start_files`).
- Two tabs, an auditor and another tenant.
- An unresolved publication and a damaged artifact.
- An intervening task edit (412, no move).
- A newer attempt that does not replace the chosen one.
- A stale pin (412).
- A waiting authorization kept with its terms.

`apps/web/src/components/setup-actions.test.ts` covers the pinned link and the summary line.
