# Company admission control (Operations → New task runs)

- **Status:** IMPLEMENTED — PENDING HUMAN REVIEW (not approved by a human; built on the founder's
  instruction of 2026-11-30 to proceed without approval gates)
- **ADR:** [0194](../architecture/adr/0194-company-admission-pause.md)

## Job

An owner or admin stops new agent work entering one company in one step, sees what keeps running,
and resumes it later, with a recorded reason.

## Layout

A full-width section at the top of Operations → Health. One row per company: name (link), a
`Paused`/`Admitting` badge, "You/Name paused new runs <time>: <reason>" when paused, and in-flight
counts. Right-aligned action: **Pause new runs** (destructive variant) or **Resume new runs**
(outline). A footnote lists what a pause does not cover. Reuses `Section`, `Badge`,
`FormOverlay`, `ActionForm`; no new tokens.

## States

| State            | Behaviour                                                             |
| ---------------- | --------------------------------------------------------------------- |
| No companies     | "No companies yet."                                                   |
| Admitting        | Badge `Admitting`, Pause button                                       |
| Paused           | Badge `Paused`, decider, time, reason, Resume button                  |
| Member / auditor | No button (`changePermitted` false)                                   |
| Empty reason     | Field error "Give a reason; it is recorded with the decision."        |
| Stale (412)      | Problem detail shown in the dialog; reload shows the current decision |
| No-op (409)      | Problem detail shown                                                  |
| Long reason      | Wraps; max 500 characters                                             |

## Evidence

Running app, production build, 2026-12-01: `evidence/company-admission/1440-paused.png`,
`768-paused.png`, `375-paused.png`. Keyboard-only resume verified (focus returns to the new
trigger). Independent `/ux-audit` not yet run.
