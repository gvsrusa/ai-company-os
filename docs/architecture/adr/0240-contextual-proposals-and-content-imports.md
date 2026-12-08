# ADR-0240: Contextual proposals and content imports

- **Status:** Accepted (Cowork 05c: two destination editors are registered, shared assistant
  settings and personal picker defaults; skill, model and tool editors are **not** registered
  until their own reviewed writers support a proposal)
- **Date:** 2026-12-08
- **Owner:** database (0233), api (`assistant_proposals`), contracts (`assistant-proposals.ts`),
  web (`components/assistant-proposals/`, company › AI employees › Import a character card)
- **Builds on:** ADR-0222 (assistant settings and picker defaults), ADR-0213 (Panes), ADR-0237
  (session turn identity), `Idempotency-Key` handling
- **Source:** docs/design/cowork/BATCH6.md §05c, DECISIONS.md (Batch 6 reservations 0233 / 0240)

## Context

Butler, the assistant people talk to about their setup, should be able to suggest a change from
the setting the person is looking at, and the person should see exactly what would change before
anything is written. A suggestion is easy to get wrong in three ways: it can be applied to a
record that changed after it was shown, it can carry more than it showed (a grant, a new route,
a looser permission), or it can be applied by someone who could not have made the change
themselves. Character cards (SillyTavern and TavernAI `chara_card_v1`–`v3`, as a PNG text chunk or
JSON) carry prompts and world information people want to reuse, alongside extension scripts,
remote asset references, credentials and fields this product has no meaning for.

## Decision

1. **A proposal is a draft, never a write.** `assistant_proposals` stores the target (editor type,
   assistant, project, and for personal defaults the owner), the record's revision it was made
   from, an allowlisted list of `{field, before, after}`, the dependencies reviewed with it, an
   expiry (24 hours) and a SHA-256 digest over all of these. Its content is immutable (trigger);
   the disposition moves once from `pending` to `applied`, `rejected` or `superseded` and is then
   final. The table has no grant, budget, route, tool or eligibility column: a proposal cannot
   mint authority, raise spend or install content through its own table.
2. **Only the editor's ordinary writer applies it.** A request to `PATCH
/v1/agents/{id}/assistant-settings` or `PUT /v1/companies/{id}/assistant-defaults` that names a
   proposal (`Assistant-Proposal`, `Assistant-Proposal-Digest`) runs the writer unchanged, with its
   own permission, `If-Match`/revision and validation, and then, in the same transaction, requires:
   the proposal pending, unexpired, of that editor and target, with that digest; the writer's
   pre-write revision equal to the proposal's base revision; every reviewed dependency unchanged;
   and the write equal to exactly the proposed values (every other field of the defaults as
   stored). Then it records `applied` with the revision produced — the receipt. Any failure rolls
   the write back. Two concurrent confirmations serialize on the record; the second is stale.
3. **Registered editors and their allowlists.** Shared assistant settings (`agent.manage`, owners
   and admins apply): `avatar`, `emoji`, `suggestions`; dependencies are the employee's version and
   status. Personal picker defaults (`run.start`, only the person they belong to sees and applies
   them): `model` (one of the employee's routes) and `reasoning`; dependencies add the routes and
   the execution-policy version. Picker eligibility (`enabled`) and the defaults' `permission` are
   authority, so a proposal never carries them.
4. **Who does what.** Owners, admins and members propose (`run.start`); auditors read shared
   proposals and do nothing else. Shared-settings proposals are visible to every active member;
   personal-defaults proposals only to their owner (RLS). An owner or admin, or the proposer
   withdrawing their own, rejects a shared proposal; the owner rejects a personal one. A refresh
   re-bases a pending (or expired) proposal on the record as it is now: the old row becomes
   `superseded` and keeps its diff for inspection; the new row is a fresh review. An origin turn
   is accepted only when it is the caller's own turn in the same company (trigger and API).
5. **Cards are previewed, then imported by agent create.** `POST
/v1/companies/{id}/roleplay-card-previews` accepts at most 512 KiB of PNG or JSON, verifies PNG
   chunk checksums, reads `ccv3` before `chara` from `tEXt` or `zTXt` (inflation capped at
   256 KiB), and bounds base64 text (256 KiB), JSON depth (20), field length (20,000), world
   entries (100, each 4,000 characters with at most 20 keys). Only the name, description,
   personality, scenario, character system prompt, greeting, example messages and enabled world
   entries are shown and imported. Every other present field is itemized by path with a reason
   (`notImported`, `executableExtension`, `remoteReference`, `credential`, `unknownField`); values
   are never echoed. Strings are data: `{{char}}`-style macros stay literal, nothing is fetched,
   and nothing is executed. The preview stores the decoded fields, the bytes' digest and the exact
   name and rules an import writes, never the bytes. It is personal to its uploader. `POST
/v1/companies/{id}/agents` with `Roleplay-Card-Preview` and `Roleplay-Card-Digest` creates the
   employee through the ordinary writer (`agent.manage`) and, in the same transaction, requires the
   previewed name and rules exactly, no tools, no worker pool and no design role, then records the
   import once. A card whose rules exceed the 20,000-character limit is previewed but not
   importable.

## Consequences

- Each editor that wants proposals must add its own hook after its write and its own allowlist;
  nothing in this module can write a destination record. Skill, model and tool editors stay
  unregistered until they do.
- A stale or dependency-moved proposal is visible as such and needs a refresh before it can be
  applied; the person sees why.
- Character content becomes an employee's rules only through the reviewed preview; changing an
  existing assistant from a card is not offered (it would replace reviewed rules wholesale).
- Gallery qualification of an imported role stays with 23f.
- Retention: proposals and previews are ordinary conversation-adjacent drafts under the adopted
  30-day terms; card bytes are never retained.
