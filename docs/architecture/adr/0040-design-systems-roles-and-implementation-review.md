# ADR-0040: Design systems, designer roles and implemented-UI review with deviation tracking

- **Status:** Accepted
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD DES-002 (designer roles), DES-005 (versioned design systems, reuse),
  DES-006 (deviation tracking, re-review), DES-008 (approved design → PR → rendered evidence);
  builds on DES-001..004/007 (migration 0005), ADR-0024 (artifacts) and threat model T26

## Context

Briefs, concepts, renders and reviews existed (migration 0005), but anyone with `design.write`
could author a concept, anyone with `design.review` could approve one, there was no shared token
set across projects, and nothing compared what a pull request implemented with the approved
concept. A task linked to a brief could be accepted however far its UI drifted.

## Decisions

### 1. Designer roles (DES-002, migration 0022)

- People: `member_roles (tenant_id, user_id, role)` with `role ∈ {creative_director,
product_designer}`, unique per (membership, role), FK to `memberships`. Rows are inserted and
  deleted only by owners/admins acting as themselves (RLS `WITH CHECK assigned_by =
auth.current_user_id() AND membership_role IN (owner, admin)`), through
  `PUT /v1/tenants/:tenantId/members/:userId/design-roles` (action `member.roles`), audited as
  `member.design_roles_changed` with the added/removed lists. The member directory returns
  `designRoles`. The service principal never holds one.
- The design-roles PUT replaces a person's whole role set and is **last-write-wins**:
  `member_roles` rows are unversioned, so the route takes no `If-Match`, and two owners/admins
  editing the same person concurrently both succeed, the later request deciding the final set.
  Each change is audited with its added/removed lists, so an overwritten edit stays visible in the
  audit trail. Versioning the set is a follow-up if concurrent role administration becomes common.
- Agents: `agents.design_role ∈ {creative_director, product_designer, none}` (default `none`),
  set on create/update by whoever manages agents.
- Concept submission requires the author to hold `product_designer` or `creative_director`. The
  API answers 403 first; a BEFORE INSERT trigger on `design_concepts` enforces the same rule for
  both the API (human authors via `member_roles`) and the worker (agent authors via `agents`),
  running as the caller so anything it cannot see fails closed.
- Brief approval (a `design_reviews` row with `decision = approved`) requires owner/admin or
  `creative_director`, the reviewer to be the caller, and the reviewer to be neither the concept's
  human author nor the brief's author. "Never the author" is read as both: the brief author
  defines the problem, the concept author proposes the answer; neither signs it off. Enforced in
  the API (403 with an explanation) and by a BEFORE INSERT trigger. `changes_requested` stays open
  to any `design.review` holder.

### 2. Design systems (DES-005)

- `design_systems` (company, unique name), immutable `design_system_versions` (semantic version
  unique per system, `tokens` jsonb, `components` jsonb `[{name, html, css}]` ≤ 50, `digest` =
  sha256 over key-sorted JSON of tokens and components, `published_by`), and
  `project_design_systems` (one adopted version per project, versioned row; `PUT
/v1/projects/:id/design-system` with `If-Match: "0"` to adopt, the current version to change).
  Another company's version is answered 404, like another tenant's.
- New briefs record the project's adopted version (`design_briefs.design_system_version_id`);
  later adoption changes do not move existing briefs, so a brief's concepts and its implementation
  reviews render with the same tokens. Renders record the version they used.
- The design system page lists each version with the projects that currently use it (reuse).
  Components are stored and shown as source text only; they are never rendered in the web app.

### 3. Token grammar and injection (security)

Tokens are a W3C Design Tokens Community Group subset: groups and tokens with `$type` (inherited
from groups) of `color`, `dimension`, `fontFamily`, `fontWeight`, `duration`; `$description`
allowed; aliases, `$extensions` and other types refused. Strict per-type grammars:

- color: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()/rgba()` and `hsl()/hsla()` with bounded
  numeric arguments (comma syntax);
- dimension: number with `px`, `rem` or `em` (string or `{value, unit}`), or `0`;
- duration: non-negative number with `ms` or `s` (string or `{value, unit}`);
- fontWeight: integer 100..900;
- fontFamily: one or up to 10 names of letters, digits, spaces, `_` and `-`; generic families are
  emitted bare, everything else double-quoted.

Names are `--` + the group path joined with `-` (segments `[A-Za-z0-9][A-Za-z0-9_-]{0,47}`;
collisions refused). No emitted value can contain `;`, `{`, `}`, `:`, `/`, `\`, `'`, `<` or
`url(`; every emitted name/value is checked again against a final safe character class
(`SAFE_CSS_NAME`, `SAFE_CSS_VALUE`). The stored tree is re-validated at render time, and the
renderer refuses any token outside the safe classes before launching anything.

Injection uses the CSSOM, not stylesheet text: after navigation, `document.documentElement.style
.setProperty(name, value)` for each token, evaluated through the DevTools protocol under the same
bounded-evaluation timeout (T26). Each property's computed value is read back; a token the browser
rejected fails the render. The prototype CSP (response header, `default-src 'none'`) and offline,
route-aborting context are unchanged.

### 4. Implemented-UI review (DES-006, DES-008)

- `POST /v1/design-briefs/:id/implementation-reviews {pullRequestId, html}` (design.write, idempotent). The
  pull request must belong to a task linked to the brief (409 otherwise; unknown/other-company PR 404) and the brief must have an approved concept (409). The HTML is rendered with the same
  contained renderer and tokens at both review viewports.
- Comparison (pure Node, no new dependency): a minimal PNG decoder over `node:zlib` supports what
  headless Chromium emits — 8-bit RGB or RGBA, non-interlaced, all five row filters, CRCs checked
  — and refuses everything else with a clear error. Screenshots of the same viewport are compared
  pixel by pixel with a per-channel tolerance of 8/255 (antialiasing). If sizes differ, the
  top-left overlap is compared and the rest of the larger image counts as differing. Deviation =
  differing pixels / the larger area, in [0, 1]. The review's `deviation_score` is the highest
  per-viewport deviation. The approved concept render is the render of `approved_concept_id` at
  the same viewport.
- New accessibility findings: axe rule ids with impact critical or serious on the implementation
  that are not critical/serious on the approved concept at the same viewport.
- Status: `re_review_required` if `deviation_score > threshold` (per brief, default 0.15,
  0.0–1.0, set at brief creation) or any new blocking finding; otherwise `passed`. A renderer or
  decoder failure is stored as `render_failed` with the reason (explicit error state, NFR-010),
  never as a pass. The HTML, both screenshots per viewport and the concept screenshots compared
  against are artifacts; the row links approved concept → pull request → implementation renders.
- Re-review: `POST /v1/design-implementation-reviews/:id/decision {decision: approved|rejected, notes}` with
  `If-Match`, by an owner/admin or creative director who did not request the review. A trigger
  allows only `re_review_required → deviation_approved | deviation_rejected`, once, by the
  caller, with the role, and keeps every other column fixed; `decided_by <> requested_by` is a
  CHECK.
- Acceptance gate (DES-004): accepting a task is refused (409) while any implementation review of
  one of its pull requests is `re_review_required`, or while a pull request's latest non-failed
  review is `deviation_rejected`. Approval of the deviation clears the block; after a rejection, a
  new review of the changed implementation that passes clears it. Enforced in the API (agents
  cannot accept tasks at all, WORK-005).

## Consequences

- Existing flows need roles: concept authors must be designers and approvers owners/admins or
  creative directors. Tests and the M4 journey assign them explicitly.
- The submitted HTML is what the caller says the pull request renders; the platform does not
  build the PR. A requester who submits different HTML than the PR serves gets a misleading
  result, but cannot clear a pending re-review by doing so (a pending `re_review_required`
  blocks regardless of later reviews), and every submission is stored and audited.
- Rendering is synchronous on the API instance's single render queue (as for concepts); volume
  growth moves it to a worker pool.
- Full-page screenshots are capped at 4000 px height by the renderer, so very long pages compare
  their first 4000 px.

## Fix round 1 (migration 0023)

- **Gate in the database.** `design_acceptance_block(task)` returns why a task cannot be accepted
  for design reasons; a BEFORE UPDATE OF state trigger on `tasks` refuses `→ accepted` when it is
  non-null (check_violation), for every writer of `tasks.state`. The API keeps its own check for a
  readable 409. Capability delivery (`capability.service`) no longer auto-accepts a provider task
  the gate blocks: the delivery is published and a `provider_task_held` decision records why the
  task stays in review.
- **Head-bound rejections.** Each implementation review records the pull request's `head_sha`.
  A `deviation_rejected` review keeps blocking until a later non-failed review of a _different_
  head of that pull request exists; a new review of the rejected head is refused (409). Brief
  status, the approved concept and the head are re-checked in the insert transaction, because
  rendering happens outside it.
- **Attestation limit.** The HTML is supplied by the caller, not built from the pull request. The
  platform binds the review to the observed PR head and stores the HTML as an artifact, so a
  misrepresentation is attributable and cannot clear a rejection at the same head, but the
  platform does not prove the HTML is what that head serves. Building the PR in the sandbox is
  the way to close this.
- Routes are `/v1/design-briefs/:id/implementation-reviews` and
  `/v1/design-implementation-reviews/:id[/decision]`. An idempotent replay is answered before
  rendering.
