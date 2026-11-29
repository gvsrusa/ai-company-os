# ADR-0135: Per-reader review marks on company "Changes since"

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0110 (company "Changes since")
- **Requirements:** WORK-001, NFR-002 (tenant isolation)

## Context

"Changes since" (ADR-0110) pages a fixed window, but a founder coming back must pick a window
and recognise by eye which entries they read yesterday. Each teammate reads at a different pace,
so "seen" belongs to the reader, not to the company. A timestamp watermark ("reviewed up to
T") is not safe: ADR-0110 already documents that a transaction which began before a window's
upper bound but committed after a session paged past its position is not seen by that session.
A watermark would then mark that row reviewed without anyone having read it.

## Decision

- **Store per entry, per reader.** Migration 0122 adds `change_reviews (tenant_id, company_id,
  user_id, source_type, source_id, reviewed_at)`, primary key over all but the time, with
  composite FKs to `companies (tenant_id, id)` and `memberships (tenant_id, user_id)`. The source
  is the entry's immutable `source: {type, id}` from the feed. `reviewed_at` is set by trigger;
  updates are refused (`immutable_row`). ENABLE + FORCE RLS: select and insert only for
  `tenant_id = auth.current_tenant_id()`, an active member, and `user_id =
  auth.current_user_id()`, so nobody reads or writes another person's marks. `app_runtime` has
  SELECT and INSERT only. It is a new table; no existing row is read or changed.
- **Reading has no side effects.** `GET …/changes` never writes. Every item carries
  `reviewedAt` (the caller's own mark, or null). `view=unreviewed` (default `all`) leaves out
  entries the caller marked. The keyset order, window and cursor are unchanged; the cursor
  scope now includes the view, so a cursor from one view does not continue the other (400
  `invalid_cursor`).
- **Mark exactly one page.** Every non-empty page returns `reviewToken`, sealed with the cursor
  HMAC key (`CursorCodec.seal`). It holds the page's entries (source type index and id), every
  project they name (including a capability decision's counterpart), and when it was issued.
  It is sealed under the tenant, the **reader**, the company, the window start (as an instant)
  and the sorted project filter.
  `POST /v1/companies/:companyId/changes/reviews` `{token, since, project?}` (`project.read`,
  every role, 200) checks that the company is visible (404), then opens the token under the
  caller's own scope. Another reader's token, another company, another window start or filter,
  or an edited payload is 400 `invalid_cursor`, and so is a token older than 24 hours. It then
  checks current read authorization: every project the entries name must still be one of this
  company's visible projects (404). It inserts one mark per entry with `ON CONFLICT DO
  NOTHING` and returns `{marked, alreadyReviewed}`. Marking a page twice marks nothing new.
  The server never marks a range or a time, only the entries it returned.
- **Late commits.** A row that commits late with an earlier source time has no mark, so any
  later read whose window covers its time shows it as unreviewed (as the oldest entry). Marks
  hold under every project filter and on every device, because they are keyed by source and
  stored on the server.
- **Web.** The Changes page has a "Show" select (All changes, Not reviewed by me) next to the
  window. The coverage line names the preset and the exact `from … to …`. In the unreviewed
  view it says that marked entries are hidden and that older entries need a longer window. When
  the page has unmarked entries, a secondary "Mark this page reviewed" form sends that page's
  token, `since` and filter, and says the marks are the reader's only. A marked entry shows a
  muted "Reviewed by you" under its time, folded into the second line on phones. No status
  colour is used. An out-of-date token shows "Reload it" instead of a technical error.

## Consequences

- A returning reader opens "Not reviewed by me", reads and marks page by page, and sees only
  what is new to them, including late rows, without picking a window by eye.
- Marks are per entry: one row per reader per entry they marked. Nothing is pruned yet.
- The feed query joins the caller's marks by primary key. No new index is needed.

## Verification

`tests/integration/change-reviews.api.test.ts`:

- opening the feed writes nothing;
- paging an unreviewed view of equal timestamps two at a time, marking each page twice, makes
  each entry disappear exactly once;
- a second sign-in of the same reader sees nothing unreviewed, while a teammate still sees
  every entry;
- marks hold across project filters, and a token is bound to its filter;
- a late row with an earlier source time appears unreviewed in the same and in an overlapping
  window;
- these are rejected: another reader's token, another company, another window start, a forged
  payload or tag, a cursor used as a token, a non-strict body, and a cursor across views;
- other tenant 404, non-member 404, unknown company 404, unauthenticated 401, suspended member
  404;
- row security hides other readers' marks and refuses inserting one for another reader.
