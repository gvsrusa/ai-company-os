# Redesign v6 brief: three structural directions (mockups only)

Five looks have been rejected (Ledger, Holding Pattern, Cobalt, Console, Blueprint). The founder's
verdict on the last one: same layouts with new paint; too boxy and heavy; colour and mood wrong;
type and density wrong. Reference: "a mix of everything": Linear's quiet density and keyboard
speed, Vercel/Geist's crisp contrast and space, Notion's readable document pages, Raycast/Arc's
personality and command bar.

**The failure to avoid:** every page as a vertical stack of full-width bordered boxes with a
header band ("cards in a column"). No section boxes. Structure must come from layout (panes,
columns, a list beside a detail), type hierarchy, whitespace and a few hairlines, not borders
around everything.

## Product

AI Company OS: a technical solo founder runs AI agent teams (agents "Ada", "Rex") that do tasks
inside companies and projects. Their job each day: what needs me, what shipped, what's blocked,
what it cost. Every claim of done is backed by evidence; agent work stays "unverified" until a
person accepts it. Never show invented metrics, charts, activity or people.

## Real data (use exactly this, nothing invented)

Organization: "Alpha" (owner Alice Alpha; member Dave Alpha). Company: Acme. Objective: Grow
exports. Project: Commerce. Applications: Commerce API, Notifications Service.

Needs your attention (home queue):
1. Production check failed: Notifications Service, revision 60f91d9bbaf7 in production. "Its
   post-release check failed. Link a remediation task or request a rollback to an earlier
   release. No on-call person is set, so it falls to admins and owners." Where: Acme › Commerce.
   Waiting 6 days.

Pending approvals (4): "Summarize this week's orders" (work review, 3 days); "Reconcile refund
totals" (work review, 6 days); "Orders API 2.0.0 → 2.1.0" (contract change, 6 days); "Orders API
1.0.0 → 1.1.0" (contract change, 7 days). Executed: "Promote to production 60f91d9bbaf7"
(requested by Dave Alpha "Release with the retry fix", approved by Alice, 28 Nov 2026 20:00 UTC).

Tasks in Commerce (state, updated): Summarize this week's orders (in review, 1 Dec); Reconcile
refund totals (in review, 29 Nov); Export orders as CSV for finance (accepted, 29 Nov); Publish
refund report (proposed, waiting on "Reconcile refund totals"); Migrate Notifications Service for
Orders API 2.1.0 (proposed, ×2); Remediate high incident in Notifications Service (proposed, ×8);
Support local currency at checkout for the chosen market (proposed); Rank three export markets
by demand and tariff cost (proposed); Set export price lists in local currencies (EUR, GBP)
(proposed); 11 finished tasks (10 cancelled, 1 accepted). Counts: 15 active, 2 in review, 13
proposed.

Task detail, "Summarize this week's orders": in review, created by Alice Alpha, changed 1 Dec
2026 12:56 UTC, version 4. Banner: "An agent finished the work. It stays unverified until a
person checks it against the acceptance criteria. You created this task, so another member who
may review work accepts or sends it back." Description: none. Acceptance criteria: 1. Lists
order count and total. Responsible person: nobody yet (actions: Take responsibility, Hand off).
Reviewer: anyone who may review. Outcome: awaiting review, no recorded evidence. Tabs: Overview,
Runs (1), Dependencies, Evidence, History.

Run detail, "Run by Ada" on task "Export orders as CSV for finance": failed, ended 1 Dec 2026
12:08 UTC. Model ollama:qwen3:4b, adapter ollama-chat@1. Why it stopped: "The model endpoint
could not be reached" (event 7 of 7). Spent $0.00 of $1.00. Limits: model steps 0/8, tool calls
0/10, tokens 0/60,000, cost $0.00/$1.00, time limit 600 s. Brief: acceptance criteria "CSV has
one row per order", "Includes refund totals", "Download finishes under 10 seconds for 10k
orders". Agent runs this week: 4 succeeded, 2 failed.

Navigation destinations that must exist somewhere: Home, Approvals (4 waiting), Operations,
company Acme with sections Overview, Changes since, AI employees, Knowledge, Cross-team requests,
Incidents, Portfolio, Find an API, Design systems, Blueprints, Integrations, Worker pools,
Secrets; and a search / command palette (⌘K) that already exists.

## Deliverable per direction

`docs/design/v6/<slug>/` with `home.html`, `task.html`, `run.html` and one shared `style.css`.
Static HTML/CSS (a few lines of JS only for a mode toggle is fine). Light and dark via
`prefers-color-scheme` plus `?mode=dark|light` override. Must work at 375, 768 and 1440 px with
no sideways scroll. Every colour and font through `:root` tokens; Google Fonts allowed (open
licence). Text contrast ≥ 4.5:1, control borders ≥ 3:1. Visible `:focus-visible`. Hallmark floor
applies: no eyebrows or tracked-capital labels, no middle-dot meta strings, no decorative status
dots, no emoji icons, no purple-to-blue gradients, no card inside a card, no invented numbers.

Then render screenshots with Playwright (node, `npx playwright` is installed in the repo):
`docs/design/v6/<slug>/shots/<screen>-<light|dark>-<375|1440>.png` (viewport 900 high at 1440,
812 at 375, full page). Look at them yourself and fix what looks bad before finishing.
