---
name: ux-discovery
description: Discover user goals, map the journey, and define acceptance criteria before designing a new screen or UX flow.
argument-hint: [screen-or-feature]
---

Conduct UX discovery for `$ARGUMENTS`. Read project `CLAUDE.md`, relevant app code, and existing `docs/design/` docs. Delegate critique to the `ux-strategist` subagent where available. Produce a concise brief using `docs/design/SCREEN_SPEC_TEMPLATE.md`: real user intent, top tasks, entry/exit, minimal steps, content hierarchy, navigation, errors, empty/loading/success states, accessibility and measurable acceptance criteria. Ground statements in repo data; label assumptions. Save the brief under `docs/design/[slug].md`, `Status: DRAFT`. No production UI code changes.
