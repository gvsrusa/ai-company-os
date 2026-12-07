# Ten design flows for the AI Company OS command center

The founder liked a team-centred direction (`../command-center/team.html`: the AI employees as
the heart of the home screen) and now wants **ten whole, different designs** of the product,
each covering every screen below, to compare screen by screen. A flow is not a colour swap: each
has its own **navigation model**, its own **layout and composition**, its own **visual identity**
(type, colour, density, shape), and its own way of moving between screens (tabs, sidebar, drawers,
command bar, pages, canvas…). The team-centred idea (agents are teammates, you direct them) runs
through all of them.

## Product in one paragraph

AI Company OS: a technical solo founder runs a company of AI employees (agents) that work on
tasks inside projects. Every claim of done is unverified until a person accepts it. The founder
returns to see what needs them, what the team is doing, what shipped, what is stuck, what it cost,
and to give the team work.

## Data

Use **only** the facts in `data.json` (real state of the workspace). Never invent people, runs,
numbers, activity, logos or quotes. Empty states are real here (nobody is running; nothing is
ready; nothing shipped in December): design them well, do not fill them with fake items.

## Screens (exactly these seven files in every flow)

| File             | Screen                | Must show                                                                                                                                                                 |
| ---------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `overview.html`  | Home / command center | Needs you (the failed production check with its 2 actions), the AI team and each one's state, work in flight, recent runs or activity, spend                              |
| `team.html`      | The team              | All 3 AI employees: role, model, allowed or not, tools, runs, status, why 2 can't run, a way to hire                                                                      |
| `agent.html`     | One employee: Ada     | Status now, stats (5 runs, 3 succeeded, 23 s average, 13,215 tokens, $0.00), latest run's steps, run history, tools, limits, "Give Ada a task"                            |
| `work.html`      | Work                  | The 16 tasks of Commerce by state and/or by who holds them; in review, proposed (with dependencies, Remediate ×7, Migrate ×2), accepted; nothing ready, nothing running   |
| `task.html`      | Review a task         | "Summarize this week's orders" in review: criteria, what Ada produced (the run), no evidence recorded, who may review, Accept work / Request rework with the reason field |
| `run.html`       | Ada's latest run      | The 7 events with times, model, usage, spend vs limit, outcome waiting for review                                                                                         |
| `approvals.html` | Approvals             | 0 waiting for you, 4 waiting for others (2 work reviews, 2 contract changes), 1 executed                                                                                  |

Every flow's screens link to each other through that flow's own navigation, so a person can
click through the whole flow. Links that leave the seven screens use `href="#"`.

## Files

Write only inside your flow folder: `fNN-slug/` with the seven HTML files and one `style.css`
(plus a tiny `app.js` only if the navigation model needs behaviour: drawers, palette, pages).
No build step, no frameworks, no external images. Google Fonts allowed. Inline SVG icons
(simple strokes) allowed; no emoji.

## Floor (every flow)

- Works at 1440 px and 390 px wide with **no sideways scroll** (`overflow-x: clip` on html and
  body; `minmax(0,1fr)` tracks; long titles wrap or truncate). On a phone the navigation model
  adapts in a way that fits that flow.
- Text contrast ≥ 4.5:1, control borders ≥ 3:1, visible `:focus-visible`, real `<button>`/`<a>`,
  landmarks and headings, alt text or `aria-label` on visual data.
- Any animation uses only `transform`/`opacity` and has a `prefers-reduced-motion: reduce`
  fallback. Content is visible without JavaScript.
- Every colour and font through CSS custom properties at `:root`.
- No middle-dot-joined meta ("a · b"), no tracked-capital eyebrows, no decorative status dots
  (status is always a word, optionally with an icon), no purple-to-blue gradients, no card inside
  a card, no emoji.
- Status words: red only for failure / can't run, amber only for waiting on a person.

## The ten flows

| #   | Folder         | Navigation model                                                                                                                                                                        | Composition and identity                                                                                                                               |
| --- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 01  | `f01-tabs`     | Top bar with workspace switcher and **horizontal tabs** (Overview, Team, Work, Approvals, Usage…); records open as pages with their own sub-tabs                                        | Vercel-like: black and white, Geist, hairline cards, big agent cards. Extend `../command-center/team.html` (the one the founder liked) to every screen |
| 02  | `f02-sidebar`  | **Left sidebar** (sections + agents listed by name) and **list/detail split panes**; J/K keys                                                                                           | Linear-like: dark by default, compact rows, Inter, one accent, quiet                                                                                   |
| 03  | `f03-command`  | **No persistent nav**: a command bar (⌘K) is the way to move; show it open on the overview; breadcrumb + key hints on every screen                                                      | Raycast/Superhuman-like: keyboard-first, monospace accents, centred focused panels, shortcuts everywhere                                               |
| 04  | `f04-drawers`  | One **home canvas** that never goes away; agents, tasks, runs and approvals open as **stacked right-hand drawers** over it (each screen file = home with that drawer open)              | Stripe-dashboard-like: light, crisp, one teal/green accent, dense tables in drawers                                                                    |
| 05  | `f05-dock`     | **Mobile-first app**: bottom dock (5 icons), big touch cards, **bottom sheets**; on desktop the app sits in a centred column with the dock as a side rail                               | iOS-like: large rounded cards, big type, soft greys, generous spacing                                                                                  |
| 06  | `f06-chat`     | **Conversation-first**: a thread with the team is the main surface; screens appear as rich cards in the thread; left list of threads (one per agent + "Company"); right context panel   | Calm, warm neutral, messaging app feel; composer always visible                                                                                        |
| 07  | `f07-canvas`   | **Spatial canvas**: the company as a zoomable map (company → objective → project → people and agents → tasks); selecting a node opens an **inspector panel**; toolbar + minimap         | Figma/tldraw-like: dotted grid, nodes as cards, connectors as lines, floating panels                                                                   |
| 08  | `f08-briefing` | **Paged**: the product as a sequence of full pages with **Prev / Next and a page index** (like a daily briefing deck); each screen is one page with one idea                            | Editorial: large serif headlines, generous white space, one strong colour                                                                              |
| 09  | `f09-wall`     | **Tiled operations wall**: many panels visible at once, each with its own **in-panel tabs**; a top status bar; screens are different wall layouts                                       | NOC-like: dark, dense, monospace numbers, sharp corners, status colours                                                                                |
| 10  | `f10-notebook` | **Notebook**: an outline tree of pages on the left (collapsible), pages built from blocks: callouts, **toggles**, inline databases with **view switchers** (table / board), breadcrumbs | Notion-like: document typography, soft, wide reading column, toggles and inline tables                                                                 |

Make each flow unmistakably itself: if two flows' screenshots could be confused, push them apart.

## Check your work

From the repo root run, for your flow:

```
PW=$PWD/node_modules/.pnpm/playwright@1.64.1/node_modules/playwright node docs/design/flows/check.cjs fNN-slug
```

It renders the seven screens at 1440 and 390, writes `fNN-slug/shots/<screen>-<width>.png`, and
prints any sideways overflow. Look at the screenshots, fix what looks wrong or unfinished, and
run it again until there is no overflow and every screen looks designed at both widths.
