# AionUi "Cowork" — what to borrow, what to refuse

Status: PROPOSAL (not approved). Source reviewed 2026-12-07: https://www.aionui.com/en/#cowork
Revision 2: code claims checked by an independent read-only review (Codex `gpt-6.2-astra`, high);
corrections verified against the files cited.

AionUi sells a desktop where many agents (Claude Code, Codex, Gemini CLI, …) sit in one
workspace, take work from one composer, run on schedules, and are steerable from chat apps.
Its strength is _legibility_: you always see who is idle, who is working, what just finished.
Ours is _governance and evidence_. Adopt their legibility, not their "agents never stop" posture.

## Borrow — in build order

| #   | AionUi idea                                | Our version                                                                                                                                                                                   | Already exists                                                                            | Cost                     | ADR                   |
| --- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------ | --------------------- |
| 1   | Activity feed ("Goose — completed ✓")      | Put **Changes since** on company home. Later: add run-started, fenced tool call, deep link to exact run event.                                                                                | `crates/api/src/resources/changes/feed.sql`, `c/[companyId]/changes/page.tsx`             | S (home) / M (new kinds) | No                    |
| 2   | Roster with live status                    | Company-home strip: employee → idle / running / waiting on approval / paused / blocked. Needs one batched company read (employees can have several runs).                                     | Map shows Idle/Running/Can't run per project (`map/page.tsx`); `agent_runs.rs` live count | M                        | No                    |
| 3   | One composer "what's your plan for today?" | Home entry into the **existing objective planner** (employee drafts tasks → human reviews → apply). Offer the independent reviewer at launch as the "team up" story.                          | `o/[objectiveId]/plan-section.tsx`, `task/[taskId]/mandate-start.tsx`                     | S–M                      | No                    |
| 4   | Unified MCP config                         | Grant matrix: employees × company MCP servers, expanding to discovered `mcp:<alias>:<tool>` grants, showing company-policy limit. Fills a real gap: the employee edit form omits tool grants. | `crates/integrations/src/mcp.rs`, `runtime_config/grants.rs`                              | M                        | No                    |
| 5   | Shared task board (AionUi Team Mode)       | One approved plan → board of each employee's assignment, dependency, blocker, evidence.                                                                                                       | `o/[objectiveId]/launch-section.tsx` knows startable vs waiting                           | M                        | No                    |
| 6   | Preview panel                              | Artifact preview inside review: diff / screenshot / report beside the acceptance criterion it supports.                                                                                       | `components/run-files.tsx` resolves file versions                                         | M                        | No                    |
| 7   | "Meet your team" gallery                   | Role cards on Blueprints (S). True single-role hire needs selective install + destination-policy preview (budgets/approvals are company policy, not per employee).                            | `blueprints/capture.rs`, `install.rs`                                                     | S cards / M–L hire       | Maybe                 |
| 8   | Recent chats in sidebar                    | Rail "Recent": last 5 places visited on this device (S). Cross-device "last touched by me" needs user-scoped history (M).                                                                     | `components/rail.tsx` (current place only)                                                | S / M                    | No                    |
| 9   | Skills marketplace                         | Company-approved, versioned skill catalog (contract review, a11y review, release verification); show required tools before assignment; record skill revision on the run.                      | — (PRD treats skills as baseline)                                                         | M–L                      | Yes                   |
| 10  | Scheduled tasks                            | **Routines**: recurring authority that creates one task per occurrence, missed-run handling, budget across occurrences. Not covered by mandate renewal/wake (those act on one existing task). | mandates ADR-0201/0205/0208                                                               | L                        | Yes                   |
| 11  | Remote control via Telegram/Slack          | One chat channel first; message carries an ordinary authenticated approval URL (grants no authority). Reuse Web Push eligibility.                                                             | `notifications/eligibility.rs`, `sender.rs`                                               | M per channel            | Yes (channel binding) |
| 12  | Auto-detect Claude Code/Codex/Gemini       | Inventory only: worker heartbeat already reports component versions → show detected CLIs (S–M). Executable adapter stays blocked by ADR-0045 (real binary, licensing, CI).                    | `crates/private-worker/src/client.rs`, ADR-0045                                           | S–M / L                  | Yes for adapter       |
| 13  | Run two agents in parallel, compare        | Needs isolated attempts, separate spend, a pick-one decision. API allows one active run per task today; `run/[id]/compare` is a file-version diff, not a run comparison.                      | `tasks/start/record.rs` unique guard                                                      | L                        | Yes                   |

Correction from revision 1: the former "S, quick win" for #13 was wrong (see last row).

## Refuse (conflicts with PRD / non-negotiables)

- **"Agents never stop / 24/7"** framing. Autonomy is bounded: mandates expire, budgets cap,
  monitors pause. Routines must show the bound.
- **Stock persona faces.** Default to role + monogram. Employee names are already user-configurable
  (`runtime_config/agents/fields.rs`) — keep the founder's chosen name; just don't ship invented ones.
- **Animated demo activity.** Violates "no fake agent activity"; empty states explain what will appear.
- **Life coach / roleplay / generic Office assistants.** Off-scope. _Narrowed:_ Office formats are fine
  as evidence exports (e.g. XLSX release-evidence register with source links; PRD SEC-009).
- **"Nothing goes through our servers"** copy. We are multi-tenant.
- **Approve by replying in chat.** Breaks authn + audit; links only.

## Next step

Per CLAUDE.md UX process: pick items → `/ux-discovery` → `/design-direction` (2–3 directions) →
spec in `docs/design/<slug>.md` → human marks `Status: APPROVED` → implement. Items 9–13 need an
ADR first.
