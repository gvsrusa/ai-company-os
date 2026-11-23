# UX quality gates

A screen may progress only when the previous gate is satisfied; mark unavailable tooling as NOT VERIFIED, not PASS.

## G0 — Clear task and user

- Primary user, context, outcome, and top 3 tasks specified.
- Critical or safety-sensitive situations identified.
- Main journey and recovery paths documented.

## G1 — Design ready (human approval)

- Three meaningfully distinct directions were evaluated, or a specific existing design approved.
- Design references cite what patterns are being borrowed.
- Chosen direction recorded; spec marked `Status: APPROVED` by a human.
- Layout, content, components, states, tokens and platform adaptations are explicit.

## G2 — Engineering verified

- Lint, typecheck, unit/component tests pass (where configured).
- Existing regression tests pass.
- No unexplained dependencies, one-off token values or unrelated refactors.

## G3 — Rendered and interacted with

Web: test at ~375, 768 and 1440 CSS px or other appropriate breakpoints; inspect visible screenshots and main keyboard flow; test loading/error states.
Native: inspect real simulator/emulator or device at least once on each supported platform as available; keyboard, safe areas, font scaling, tapping, back navigation.

- Screenshots have actual paths; no claimed inspections without evidence.
- No critical clipped, overlapping, hidden, or unreadable controls.
- Core flow works and one recovery flow works.

## G4 — Independent UX audit

- Independent ux-auditor provides severity and evidence.
- No unresolved P0 (blocker) or P1 (high) findings.
- Main task and system feedback are obvious.
- Tap targets, text contrast, focus visibility, labels, and navigation reviewed.
- Human exploratory test for essential workflows when possible.

## G5 — Regression baseline accepted

- Deterministic web screenshot snapshots established/reviewed via Playwright Test.
- Native critical-flow automation established with agent-device and/or Maestro/Expo e2e as appropriate.
- Snapshot updates explicitly approved; don't blindly regenerate baselines after failures.

## Signoff report template

Screen: ...
Spec approved: yes/no
Platforms/viewports inspected: ...
Screenshots: [real local artifact paths]
Lint/types/tests: [command => exit/result]
Flow tests: ...
Accessibility checks: ...
Unresolved severity: ...
Gate status: PASS / FAIL / NOT VERIFIED
