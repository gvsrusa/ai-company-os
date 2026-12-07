# Cowork — AionUi feature parity

Status: DRAFT — awaiting founder direction choice. Not approved for implementation.

- [PLAN.md](PLAN.md) — feature inventory (every AionUi feature → exists / partial / missing here,
  with file paths), 24 dependency-ordered slices (phases 0–6), ADRs needed, founder decisions,
  IA, per-screen specs and states. Produced by Codex `gpt-6.2-astra` (high, read-only) on
  2026-12-07 from checkout `df373b9c`.
- [PLAN-ADDENDUM.md](PLAN-ADDENDUM.md) — founder scope decision 2026-12-07 (option 2, everyday-use parity): in/out table, 31 added slices, phase order, new screen specs.
- [AUDIT.md](AUDIT.md) — completeness audit vs AionUi v2.2.2: gaps not yet in the plan.
- [../aionui-inspiration.md](../aionui-inspiration.md) — earlier gap review (superseded by PLAN.md).

## Directions (mockups, Panes identity, fixture data only)

Open the HTML files directly; screenshots at 375 / 768 / 1440 in `mockups/shots/`.

| Direction                                          | File                                 | Lands on                                                                | Best at                                                                      | Cost                                         |
| -------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------- |
| A — Work inbox (Astra's pick for the Cowork entry) | `mockups/a-work-inbox.html`          | Composer over work list + open record, with team and activity beside it | Composer → shared tasks → evidence; fastest path to the existing review flow | Team is one click away                       |
| B — Team desk                                      | `mockups/b-team-desk.html`           | Employee roster + chosen employee, "Plan with Ada"                      | Roster status, per-agent model, gallery/hire, handoffs                       | Extra choice when you don't care who does it |
| C — Objective workspace                            | `mockups/c-objective-workspace.html` | Objective → Plan / Team board / Files / Activity                        | Team Mode, dependencies, parallel work                                       | Heavier for one-off requests                 |

Astra's recommendation: A as the company **Cowork** landing, B as its **Team** view, C as the
**Team board** tab on an objective.

Notes:

- Phone screenshots are full-page, so the sticky Home / Approvals / Operations bar appears
  mid-image; in the browser it stays at the bottom of the screen.
- Folder picker, model override, skills and MCP regions are drawn unpopulated: no fixture data and
  their slices (07–09) don't exist yet.

## All screens (index: [index.html](index.html))

| Screen                                                                              | AionUi feature                                                                                                                               | Slices                 |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| [Cowork — Direction A: Work inbox](mockups/a-work-inbox.html)                       | Composer, shared tasks, roster, activity                                                                                                     | 02, 03, 04             |
| [Cowork — Direction B: Team desk](mockups/b-team-desk.html)                         | Roster idle/working, plan with one employee, per-agent model                                                                                 | 02, 04, 05             |
| [Cowork — Direction C: Objective workspace](mockups/c-objective-workspace.html)     | Team Mode board, dependencies, parallel work                                                                                                 | 16, 17                 |
| [Role gallery + hire preview](mockups/d-role-gallery.html)                          | 20+ assistants, custom assistants                                                                                                            | 05, 23f                |
| [Skills catalog](mockups/e-skills-catalog.html)                                     | Skills marketplace, import, per-session enable/exclude                                                                                       | 06                     |
| [MCP access matrix](mockups/f-mcp-grants.html)                                      | Unified MCP for all agents                                                                                                                   | 07b, 12                |
| [Models & providers](mockups/g-models.html)                                         | Any LLM / BYO key / per-agent model / fallback                                                                                               | 07a, 08                |
| [Routines](mockups/h-routines.html)                                                 | Scheduled tasks (once / cron / interval, pause, missed runs)                                                                                 | 19a, 19b               |
| [Remote channels](mockups/i-channels.html)                                          | Telegram, Slack, Discord, Lark, DingTalk, WeChat, WebUI/QR                                                                                   | 20, 21                 |
| [Cowork session](mockups/j-sessions.html)                                           | Parallel conversations, history, recent-session switching                                                                                    | 14                     |
| [Appearance](mockups/k-appearance.html)                                             | Personalized UI                                                                                                                              | 24                     |
| [Preview inside review](mockups/l-preview-review.html)                              | Preview panel, multi-format, change tracking                                                                                                 | 22a–c                  |
| [Worker folders + detected agents](mockups/m-worker-folders.html)                   | Work in a folder, auto-detect Claude Code/Codex/Gemini CLI                                                                                   | 09, 11, 12             |
| [Reviewed file batch](mockups/n-file-batch.html)                                    | Smart file management (classify, rename, merge)                                                                                              | 09, 10                 |
| [Outputs + compare attempts](mockups/o-outputs-compare.html)                        | Excel/Word/PPT/PDF/Markdown/image output; side-by-side agents                                                                                | 18, 23a–e              |
| [Cowork conversation (live turn)](mockups/p-conversation.html)                      | Streaming tool/plan cards, stop command/turn/run, slash and @ aids, attachments, dictation, draft queue, agent questions, permission prompts | 14b–14e, 04, 08c, 12   |
| [Conversation history](mockups/q-conversation-history.html)                         | Message search, groups, pins, unread, rename, archive/restore/delete, fork, @@ send                                                          | 14b, 14c, 14f          |
| [Workspace explorer + Git](mockups/r-workspace-explorer.html)                       | Upload/drop/paste, multi-root tree, Git stage/unstage/discard, duplicate finder                                                              | 09b, 10b, 10c          |
| [Preview workbench](mockups/s-preview-workbench.html)                               | Tabs, split edit, snapshots/restore, Mermaid/math, PDF, DOM excerpt to chat                                                                  | 22d, 22e               |
| [Team setup + member controls](mockups/t-team-setup.html)                           | Leader/seats, views, filters, wake/retry/pause/reset, mailbox, badges, aggregate                                                             | 17c, 16, 17a/b         |
| [MCP intake + session selector](mockups/u-mcp-intake.html)                          | JSON/CLI import, skipped reasons, OAuth, transport test, session MCP                                                                         | 07c, 07d               |
| [Provider keys + agent registration](mockups/v-provider-keys-agents.html)           | Key rotation, test-all, model discovery, context gauge, custom ACP agent, remote OpenClaw                                                    | 08b, 08c, 12b, 12c     |
| [Assistant management + Butler + skills](mockups/w-assistant-butler.html)           | Duplicate/avatar/order/defaults, contextual setup diff, skill import/browse/revoke, draft from history, registry (read-only)                 | 05b, 05c, 06b, 06c, 25 |
| [Web search + admission queue](mockups/x-web-search-queue.html)                     | Sourced answers, isolated browser controls, why a run waits                                                                                  | 13, 13b, 15b           |
| [Routine record extras](mockups/y-routines-plus.html)                               | Presets, Run now, from conversation, occurrence history                                                                                      | 19c                    |
| [Channel provider flows](mockups/z-channels-plus.html)                              | Slack, Discord, WeCom, DingTalk fallback, file return                                                                                        | 20b, 21b               |
| [Notifications, feedback, zoom/fonts](mockups/zz-notifications-feedback-prefs.html) | Turn/input/permission/routine alerts, redacted report, zoom, typography                                                                      | 19d, 27, 24b           |

Screens D–ZZ follow Astra's combined direction (A landing, B team, C objective board) as a working draft. Each page ends with drawn-in-place states (sheets, dialogs, errors, stale, read-only).

## Next

1. Founder picks a direction (or the A+B+C combination) and answers PLAN.md §A3.
2. Founder reviews screens D–ZZ; revise in the chosen direction.
3. Founder visual approval → spec `Status: APPROVED` → ADRs → implementation slice by slice.
