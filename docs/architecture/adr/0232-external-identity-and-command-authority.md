# ADR-0232: External identity and command authority

- **Status:** Accepted (Cowork 20: Telegram text commands and web handoff; the Telegram adapter is
  **not yet qualified** and runs only against a loopback stand-in)
- **Date:** 2026-12-08
- **Owner:** database (0217), api (`channels::bindings`), contracts (`channel-bindings.ts`), web
  (company › Integrations › Channels, chat drafts, `/t/<tenant>/handoff/<code>`)
- **Builds on:** ADR-0213 (Panes), ADR-0217 (Cowork composer), the signal webhook rate limiter,
  secret references (`vault:` / `env:`)
- **Source:** docs/design/cowork/BATCH4.md §20, DECISIONS.md Batch 4 reservations (0217 / 0232)

## Context

People want to ask "where does this project stand?" or jot down "plan X" from a phone chat. A chat
account is not a person of this organization, a chat message is not a signed request, and a bot
token is a credential that can be replaced. Nothing that approves, launches or spends may happen
from a chat. Deliveries over a third-party network can be refused, throttled or end with no answer.

## Decision

1. **One binding = one verified person, one private chat, one company, one project, an explicit
   command list.** A person creates a 10-minute, one-use challenge in the web app (code stored as
   a SHA-256 hash only while pending). Sending `/start <code>` from Telegram only _claims_ it; the
   binding exists after the same person confirms, in the web app, the exact Telegram user and chat
   that claimed it. A private chat whose chat id equals the sender's user id is required; groups,
   channels and bots are refused. Partial unique indexes allow one active binding per (bot, chat),
   per (bot, Telegram user) and per (bot, person).
2. **Commands run as the bound person, rechecked each time.** The webhook authenticates the bot
   (per-endpoint uuid path plus constant-time secret header, verified bot only), dedupes by
   `update_id`, drops stale messages, then switches the transaction identity to the bound person
   and evaluates the command under that person's RLS: active membership, role (`task.write` for
   drafts, `company.read` for status), project still in the company and not archived. Allowed
   commands are `/status` (counts with a link to the project) and `/draft` (a draft record only
   its person can open; the composer is prefilled, nothing is planned until "Draft plan").
   Everything else is refused as `command_not_allowed`. Replies carry links to existing records,
   never record content beyond counts.
3. **Bot identity is pinned.** Changing the token to a different bot while bindings are active is
   refused (`channel_bot_in_use`); disconnect first.
4. **Delivery is honest.** Outbound attempts move queued → sending → delivered / rejected / unknown,
   or queued → fenced. Only a provider-confirmed send is "delivered". A send with no answer is
   `unknown` and never resent. 429 requeues with `not_before` and a bot-level back-off; a failed
   connection requeues. Message text is erased when an attempt finishes; receipts are purged after
   90 days. Disconnect fences queued attempts, marks in-flight ones, and tells the person that
   delivered messages remain in Telegram. Losing membership fences deliveries at send time.
5. **Drain without a new background service.** Attempts drain synchronously after the commit that
   queued them, and a manager can drain again (`POST …/deliveries/retry`). A durable worker can
   replace this later without a schema change.
6. **Web handoff.** "Continue on another device" makes a 2-minute, one-use code (hash stored only
   while pending) bound to the person and a local return path of the organization. Opening the
   link needs ordinary sign-in; continuing redeems it once for that person only. Another person's,
   used or unknown codes answer 404; an expired one 409.
7. **Adapter qualification gate.** The Telegram adapter is enabled only when `TELEGRAM_BOT_API_URL`
   is a loopback URL and loopback integrations are allowed. Otherwise a bot is saved unverified
   with `adapter_not_qualified` and nothing is sent. Qualification needs, recorded as one tuple:
   an organization-controlled bot and conversation, the Bot API version, deployment build, inbound
   update evidence (webhook received and deduped) and outbound evidence (provider-confirmed
   message id, a 429 and an unanswered send handled as above). Until then the live path stays off.

## Consequences

- Seven new stable 409 codes: `channel_bot_unverified`, `channel_bot_in_use`,
  `channel_binding_exists`, `channel_challenge_closed`, `channel_identity_mismatch`,
  `channel_binding_disconnected`, `channel_handoff_expired`.
- Tables (ENABLE+FORCE RLS, composite tenant keys): `channel_telegram_bots`,
  `channel_binding_challenges`, `channel_bindings`, `channel_inbound_updates`,
  `channel_outbound_attempts`, `channel_drafts`, `channel_web_handoffs`. The webhook resolves its
  endpoint through the definer function `auth.telegram_endpoint_target`.
- 20b owns provider pairing queues and file/image return; each later provider qualifies its own
  identity and delivery semantics under this ADR.

## Addendum: pairing queue, provider tests and file return (Cowork 20b, 2026-12-08)

- **Source:** docs/design/cowork/BATCH5.md §20b, DECISIONS.md Batch 5 reservations (0226 / extend
  0232). **Owner:** database (0226), api (`channels::pairing`), contracts (`channel-pairing.ts`),
  web (Integrations › Channels: provider tests, pairing requests, file requests;
  `…/channels/returns/<request>`). The Telegram adapter remains **not yet qualified**.

### Decision

8. **Pairing queue on top of 20's challenge.** A pairing request is a chat binding challenge.
   Approval stays the same-person web confirmation of 20 (`POST /v1/channel-pairings/{id}/approve`
   runs the same confirmation; repeating an approval of the identity already bound answers the
   binding again with 200 and sends nothing twice). Its person or an owner/admin may reject an open
   request (`state = rejected`, final, code dropped); removing is disconnecting. Owners and admins
   read the company's challenges to review them. Every approve / reject / remove writes an
   immutable `channel_pairing_decisions` receipt from a trigger in the same transaction.
9. **Provider tests are per operation.** `credential` (owners/admins: `getMe` must answer as the
   pinned bot id), `text_send`, `document_send`, `image_send` (the bound person, to their own
   chat only) are recorded separately in `channel_provider_tests`, pinned to the bot version and
   identity, current for 24 hours. A send passes only with a provider message id (DB check). A
   429 sets the bot back-off; no answer is `unknown`. Confirming a file return requires a current
   passing credential test (`channel_provider_test_required`).
10. **File return is reviewed, pinned and keyed.** `/file <note>` from a binding that allows the
    new `file` command records `channel_return_requests` (24 h) pinned to the bot, binding
    revision, external sender, private chat and inbound update. The bound person or an
    owner/admin previews one artifact against that destination and confirms it with the digest,
    binding revision and request version they saw. The **authorized source** is an immutable
    artifact of the binding's company that is company-level or produced by a run of the binding's
    project (open), not a data export, PNG / plain text / CSV, whose bytes match its digest, and
    that both the reviewer and the bound person (owner, admin or member) can read under RLS.
    Confirmation writes an immutable `channel_return_selections` row (DB-checked against the
    request, binding revision, bot version and identity, artifact digest/size/MIME) and exactly
    one `channel_return_attempts` row keyed by the selection. A repeated identical confirmation
    replays; a different one is `channel_return_closed`.
11. **Recheck immediately before bytes leave.** The drain holds the binding for share and fences
    the attempt when the binding is disconnected or at another revision (`binding_disconnected`
    / `binding_changed`), the bot is no longer verified at the pinned version and identity
    (`bot_replaced`), the bound person may no longer share company files (`person_ineligible`) or
    the artifact is no longer authorized for them with the pinned digest (`source_revoked`).
    Disconnect and bot reconfiguration fence queued returns in the same transaction (triggers).
    `sendDocument` / `sendPhoto` go only to the adapter's base URL and the pinned chat id; the
    caller can name neither a URL nor a chat.
12. **Honest outcomes.** As for text: delivered only with the provider message id; 429 and no
    connection requeue (429 holds the whole bot); anything else ambiguous is `unknown` and never
    resent. A send left `sending` for over two minutes (interrupted process) is reconciled to
    `unknown` (`interrupted`): the Bot API cannot read back what a bot sent, so there is no
    provider evidence to reconcile against and no blind resend.
13. **Retention.** Decisions, tests, finished requests, selections and attempts are content-free
    receipts purged after 90 days by the drain; a request's note is cleared once decided.

### Consequences

- Four new 409 codes: `channel_return_closed`, `channel_return_destination_changed`,
  `channel_return_source_ineligible`, `channel_provider_test_required`.
- Tables (ENABLE+FORCE RLS, composite tenant keys): `channel_pairing_decisions`,
  `channel_provider_tests`, `channel_return_requests`, `channel_return_selections`,
  `channel_return_attempts`. 0217 checks widened: command `file`, challenge state `rejected`,
  inbound disposition `file_request`, outbound purpose `file_request`.
- 09b private-pin return is not offered: it waits for qualified private source delivery. Only
  artifacts are returnable. Live Telegram file return waits for real bot qualification, recorded
  per operation (credential, text, document, image) with its own receipt.
