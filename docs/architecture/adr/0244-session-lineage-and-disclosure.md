# ADR-0244: Fork at a message, reviewed @@ disclosure and agent-created conversations

- **Status:** Accepted (14f: fork, one-hop disclosure into a conversation of the same project,
  allowance-bound agent creation; disclosure into an addressed assignment is deferred)
- **Date:** 2026-12-08
- **Owner:** database (0238), api (`sessions/lineage`), contracts (`session-lineage.ts`), web
  (session page › per-message Fork and Share links, `sessions/lineage/{fork,share}`)
- **Builds on:** ADR-0228 (session records, participants, references), ADR-0237 (governed turns,
  file pins), ADR-0230 (run-authenticated routes with the signed run envelope), ADR-0242
- **Source:** docs/design/cowork/BATCH6.md §14f, DECISIONS.md Batch 6 reservations (0238 / 0244)

## Context

People want to branch a conversation at a message without dragging later work along, to bring a
few lines of one conversation into another, and to let an AI employee open a follow-up
conversation. Each moves content across a boundary someone else set: references the forker may no
longer read, a destination whose readers differ from the source's, and an agent acting for a
person. Silent leaks, chains of forwarding and unbounded creation are the risks.

## Decision

1. **A fork is reviewed for the forker, now.** `POST …/forks/preview` returns what a fork through
   one message copies: messages 1..n (with authors and times), the references the caller can read
   now (the rest are dropped and counted), and the copied turns' file pins revalidated with the
   14c pin rules (only qualified pins carry, recorded in lineage, never authority). A prefix
   digest (sequence and content digest of each copied message) and a review digest (prefix,
   kept references, pin states, title scope) bind the confirmation. `POST …/forks` re-reviews under
   an advisory lock; any difference is 412 `session_fork_review_stale` and nothing is created.
2. **The child is private and inert.** It is owned by the forker alone, in the parent's project,
   with no participants, drafts, approvals, turns, runs or authority. The copy runs in one definer
   (`cowork_session_fork_copy`) gated by `app.definer`. Lineage (`cowork_session_lineage`) names
   the parent; a reader who cannot read the parent sees its ID only (`readable: false`).
3. **Disclosure is one reviewed excerpt, delivered once.** `@@` takes an exact excerpt of one
   message (control and bidirectional-override characters removed) and a destination. The only
   destination kind today is a conversation in the same project the caller can write to; the
   union is the extension point for an addressed assignment. Only the author, or the source's
   owner or a manager, may share (403 `session_disclosure_forbidden`). The review shows the text,
   the destination and its recipients and expires after 15 minutes. Confirmation re-checks the
   source message's revision, the excerpt and the destination's recipient revision; any change is
   412 and nothing is delivered. The excerpt is appended to the destination as the caller's
   message and recorded append-only (`cowork_session_disclosures`) with both ends.
4. **One hop.** A delivered excerpt cannot itself be shared (409
   `session_disclosure_forwarding_refused`, enforced by a trigger as well), which also stops
   reciprocal forwarding. Each end shows the other only to a reader who can read it.
5. **Agents create conversations only on a sponsor's bounded allowance.** The person who started a
   turn grants its run an allowance (`…/turns/{turn}/session-allowance`: 1–5 conversations, at
   most 24 hours, one per run, revocable). The run calls `POST /v1/agent-runs/{run}/cowork-sessions`
   with its signed envelope; the sponsor, project and mandate come from the allowance and the
   run, never from the body. The run's effect fence must pass. The definer
   (`cowork_session_agent_create`) locks the allowance, checks the turn, the sponsor's active
   membership and access to the origin session, creates an empty conversation owned by the
   sponsor with agent lineage, and counts it. It starts no run. Replays return the same
   conversation; the runtime role cannot move the counter or write agent lineage directly.

## Consequences

- The reference visibility rule of ADR-0228 is duplicated in the fork review rather than widened;
  both must change together.
- Disclosure into an addressed assignment needs a sender assignment for team mail and is left to a
  later slice; the destination union and the frozen `DisclosureProof` shape do not change for it.
- Allowances are granted from the API only; no page grants one yet.
