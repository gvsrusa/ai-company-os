# Holding Pattern + IBM Plex — visual mockups

Standalone mockup: `mock.html?screen=home|list|req|run&scheme=dark|light` (sample data).
Screenshots: `shots/<screen>-<scheme>-<width>.jpg` at 375 / 768 / 1440 px, plus
`zoom200-req-dark.jpg` and `focus-approve-dark.jpg`.

Checks run 2026-12-03 with Playwright (Chromium) against `mock.html`:

- axe-core 4.10.2, tags wcag2a/2aa/21a/21aa/22aa, all 24 renders: 0 violations, 468 passes.
- No horizontal overflow at 375, 768, 1440 px; none at 200% zoom (720 px viewport).
- Keyboard: Approve reached in 7 Tab stops on the approval request; focus ring visible.
- IBM Plex Sans / Mono loaded (SIL OFL 1.1). No script errors.

Not checked: VoiceOver walkthrough; screens other than home, approvals, approval request, run.
