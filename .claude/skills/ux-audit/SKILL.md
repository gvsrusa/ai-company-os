---
name: ux-audit
description: Audit an actual rendered screen and interaction flow with screenshots, accessibility checks, and independent UX critique.
argument-hint: [screen-or-feature]
---

For `$ARGUMENTS`, locate approved spec and screenshots. Delegate to `ux-auditor`; require actual browser/device review when available. Check the relevant portions of `docs/design/QUALITY_GATES.md`. Record findings ordered by P0/P1/P2/P3 with observed evidence and specific fixes. If the app was not runnable, report `NOT VERIFIED` for runtime checks rather than a pass. Recommend reimplementation only for high-severity failures; do not create unrelated feature scope. Return a concise acceptance report including the screen sizes and platforms inspected.
