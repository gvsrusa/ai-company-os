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
