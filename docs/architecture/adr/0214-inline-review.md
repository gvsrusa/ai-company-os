# ADR-0214: Review in place

- **Status:** Accepted
- **Date:** 2026-12-05
- **Builds on:** ADR-0213 (Panes), ADR-0073 (acceptance receipt), ADR-0056 (rework)

## Context

A returning member mostly comes to review agent work: open a task in review, check it against
the criteria, accept it or send it back, move to the next. Walked as Dave (member, may review):

- The decision was two equal outline buttons in the task's banner. The page's only lime button
  was "Take responsibility", which the page itself says does not let you review.
- Criteria were on Overview, the run on Runs, evidence on Evidence. "Accept work" opened a modal
  over all of them asking "Why it meets the criteria" and to pick a run, a pull request and
  evidence by label, so the reviewer worked from memory.
- After deciding, nothing pointed to the next review; the reviewer went back to a list.

Two organisations were compared:

- **A. Review in place** (taken): the task page, when the viewer may review, puts the criteria
  and what was produced (latest run, pull requests, evidence count) side by side in the decide
  panel, with Accept work (primary) and Request rework under them. Choosing one opens its
  form in place under the buttons. After a decision, the page names the next task in the
  project waiting for review.
- **B. Review queue** (`/t/…/review`, one task at a time, auto-advance): fastest on a phone for
  a run of small reviews, but it duplicates the task page's review logic and loses the context
  a reviewer sometimes needs (dependencies, history, questions, receipt fields), and adds a route
  whose direct links and Back behaviour differ from the task's own.

A wins: no new route or API, every existing capability stays on the record it belongs to, and
on a phone the decision is in the first screen with its context directly above it.

## Decision

1. `components/decision-choice.tsx` (`DecisionChoice`): buttons with `aria-expanded` /
   `aria-controls`; the chosen form mounts in a labelled region under them. Choosing again,
   Cancel or a saved decision folds it (`CloseProvider` from `overlay.tsx`, so `ActionForm`'s
   Cancel and success handling work as in a dialog). The accept and rework forms, their fields,
   validation and receipts are unchanged.
2. While reviewing, the Overview's Acceptance criteria section is not repeated, and
   "Take responsibility" is an outline button so Accept work is the one primary action.
3. After acceptance, or a rework not yet picked up, the page links the next task in the project
   still in review (from the list pane's read; nothing extra is fetched).
4. Motion: the opened form and the next-review line fade in and settle 4 px (180 / 220 ms,
   opacity and transform only); the buttons above do not move. With reduced motion they appear
   at once. Nothing blocks input during the animation.

## Consequences

- People who cannot review keep the banner and who-reviews text; they see no review block.
- Tests drive the region "Accept work" / "Request rework" instead of a dialog.
- Not measured: whether reviewers decide faster or cite evidence more often; that needs use.
