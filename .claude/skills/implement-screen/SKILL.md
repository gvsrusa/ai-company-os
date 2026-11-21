---
name: implement-screen
description: Implement a screen from an approved UX spec, then render and verify the result in a web browser or native device.
argument-hint: [screen-or-feature]
---

For `$ARGUMENTS`: locate the spec and verify `Status: APPROVED`. Read `CLAUDE.md` and `docs/design/DESIGN_SYSTEM.md`. Delegate scoped implementation to `ui-implementer` when appropriate; otherwise implement in the main session. Keep app state and business rules intact. For web, run the local app and inspect via Playwright MCP across relevant widths. For Expo/React Native, launch the installed app and inspect with agent-device on available simulator/emulator. Capture at least one real screenshot per relevant screen size/platform, and verify one happy-path and one failure-path interaction. Run existing lint/type/test commands. Invoke ux-auditor or request `/ux-audit` before final acceptance. Never claim pass without evidence.
