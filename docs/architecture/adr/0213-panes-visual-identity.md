# ADR-0213: Panes visual identity

- **Status:** Accepted
- **Date:** 2026-12-05
- **Supersedes:** ADR-0212 decisions on tokens, fonts and signature styling; `Paged` (ADR-0211)
  and the left sidebar stand
- **Source:** `docs/design/v6/` (removed 2026-12-05; see git history) direction A, "Panes" (founder chose A over B and C on
  2026-12-05 and authorised building it into the app); Blueprint rejected
  (`docs/design/blueprint/README.md` (removed 2026-12-05; see git history))

## Context

The founder rejected Blueprint, the last of five reskins: "same layouts, new paint; too boxy and
heavy; colour, mood, type and density wrong". Every page was a column of bordered boxes. The
brief for v6 (`docs/design/v6/BRIEF.md` (removed 2026-12-05; see git history)) required structure from layout, type and whitespace
instead of borders. Of three structural mockups the founder picked A: a quiet list beside the
open record, the way Linear and mail clients work.

## Decision

1. **Structure, not boxes.** Sections (`Section` in `components/bits.tsx`) are a 13 px/600 head
   over content, with no border or fill. A record's facts (`Strip`) are a properties grid between
   two hairlines. Notices and panels are a 2 px rule on the left, coloured by meaning
   (border-strong, warning, destructive, accent-mark), never a box.
2. **The list beside the record.** `components/list-pane.tsx` (`ListPane`) shows a record's
   siblings grouped by state, with the open one marked (`--select` fill and a 2 px accent-mark
   rule). It is visible from 1280 px; narrower, the breadcrumb leads back. It is used on the task
   page (the project's active tasks, one extra read of `/v1/projects/{id}/tasks?view=active`),
   the approval record (pending approvals grouped by kind) and the run page (the task's runs, from
   the task detail read). If a read fails, only the pane disappears. The pane follows the record in
   the DOM, so keyboard and screen-reader order reach the record first; CSS grid places it left.
3. **Tokens.** Light uses white, near-white list (#fafafa), grey sidebar (#f3f3f4) and ink
   #0b0b0c. Dark uses #0e0e0f, #121213, #09090a and ink #ededee. One accent: lime `--primary`
   #84cc16 with black text (#c5f04a in dark) for the primary action only, and `--accent-mark`
   #4d7c0f for the open-row marker. Status keeps meaning (`--success`,
   `--destructive`, `--person` amber for waiting on a person) and is always shown as a word with
   an icon. Radius is 6 px. Hairlines are #e6e6e9 / #242427, and control borders #8a8a92 / #6a6a71.
4. **Type and density.** Geist 400/500/600 and Geist Mono (SIL OFL 1.1, via `next/font/google`).
   Rows are 34 px in lists and 36 px in tables. Controls are 32 px with a mouse and 44 px on
   coarse pointers. The sidebar is 224 px.
5. **Status** (`StatusBadge`) is text in the status colour with an icon and no chip.
6. **Facts column.** The task overview puts Responsible person and Details in a 20 rem column to
   the right of the description and criteria from 1280 px (`.record-doc` / `.record-props`), so
   the primary action sits in the first viewport. Run pages offer "Retry from the task" as the
   primary button under why it stopped.
7. **Quiet rows.** A list row's own actions (`.row-quiet`) are borderless until the row is
   hovered or the action focused; home filters fold behind a "Filter" disclosure (open while a
   filter is on). Stat tiles are hairline-ruled numbers, not filled boxes. Names are ink; amber
   only means waiting on a person.
8. **Focus.** The ring is ink (`--ring` = foreground: #0b0b0c light, #ededee dark), 2 px at 1 px
   offset, so it stays visible against the lime button and the select fill.
9. **Run facts.** The run page puts its summary (state, agent, model, spend, queued) and limits
   in the facts column beside why it stopped and the brief.
10. **No dot-joined meta.** Inline facts are joined with commas or colons, never a middle
    dot (Hallmark floor). The command palette's hints keep theirs: its code parses them.

11. **Home inbox.** From 1280 px the Needs attention queue is the list pane (grouped by kind,
    server order kept within a group) and the open item (the first, or `?open=`) shows in full
    with its detail and actions beside it; "New company" is an outline button so the lime action
    belongs to the work. Narrower, the queue is a list of two-line rows.
12. **Keys and phones.** J and K move focus through the list pane or the home inbox once focus is in
    it (WCAG 2.1.4: active only while the list has focus); Enter opens
    (`components/panes-client.tsx`). Below 1024 px a bottom tab bar holds
    Home, Approvals (with the count waiting for you) and Operations; search and the full menu stay
    in the top bar. Narrow task pages say where the task sits ("3 of 15 in Commerce").

Not taken from mockup A: duplicate titles stay separate rows, because each is its own task with
its own link.

## Consequences

- Contrast (WCAG 2.2) holds:
  - Text pairs, light: muted on white 5.7, faint on list 5.5, accent-mark on white 5.0, black on
    lime 10.0.
  - Text pairs, dark: faint 5.7, lime 14.6.
  - Control borders: 3.4 light, 3.6 dark.
- `@layer legacy` still carries old screens' spacing. Its tokens (`--teal*`, `--fog`…) are
  re-pointed at Panes values, and legacy filled buttons use `--primary`.
- Evidence: `docs/design/panes-implemented/` (removed 2026-12-05; see git history) from the visual tour.
