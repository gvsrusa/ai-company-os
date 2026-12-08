# ADR-0248: WeCom organizational identity and per-operation channel evidence

- **Status:** Accepted (implemented and exercised against a loopback stand-in only; no WeCom
  corporate application, Slack workspace or Discord application was available, so every live
  record is `blocked` with its missing prerequisite and nothing is enabled for live use)
- **Date:** 2026-12-08
- **Source:** Cowork slice 21b "Qualify Slack, Discord and corporate WeCom independently"
  (`docs/design/cowork/BATCH7.md` §21b, `docs/design/cowork/DECISIONS.md` Batch 7), decided
  under the founder's delegation.
- **Related:** ADR-0232 (external identity and command authority; reused for Slack and Discord),
  ADR-0241 and its 0244 amendment (provider accounts, endpoint resolver, reviewed pairing
  decisions), ADR-0045 (execution restriction, unchanged)

## Context

Slice 21 merged a WeCom adapter that stored the corporation ID as the account, checked the
callback signature, but could not decrypt any callback, so no WeCom person could ever be
identified or paired. A corporation can run several applications ("agents"); each has its own
secret, callback token, AES key, visible member range and message permissions. Mapping a
platform person to "someone in this corporation" by display name, e-mail, department or a
look-alike ID would let one application's member, or a member of another corporation, acquire
another person's authority. Corporate WeCom is also distinct from personal WeChat, which has no
permitted integration.

Separately, the three adapters needed reproducible, per-operation qualification records that
distinguish stand-in observations from live provider evidence and that stop counting when the
account, its credentials or the adapter build change, without new schema (no migration is
reserved for 21b).

## Decision

### WeCom organizational identity

1. **An account is one corporation and one application.** A company channel account's external
   account ID is `{corpId}/{agentId}`. The credential check obtains a token for the corporation
   and must read back exactly the configured agent through `agent/get`; any other agent, or a
   refusal, rejects the credentials. Existing WeCom accounts (none could be bound, because
   inbound was unreadable) become `{corpId}/{agentId}` at their next credential check.
2. **Callbacks are authenticated before they are read.** In order: `msg_signature` (SHA-1 over
   the sorted token, timestamp, nonce and ciphertext), freshness (five minutes back, one ahead),
   AES-256-CBC decryption with the account's own `EncodingAESKey` (32-byte PKCS#7), the receiver
   corporation embedded in the plaintext, and the decrypted `ToUserName`. Any failure is `401`
   and records nothing. The URL verification handshake (`GET` with `echostr`) runs the same
   checks and answers the decrypted echo as plain text.
3. **A person is the corporate member ID the provider states** (`FromUserName`) in such a
   callback. The callback's `AgentID` must match the account's application; another application
   of the same corporation is recorded `wrong_account` and claims nothing. Display names,
   e-mail, departments and IDs in other corporations are never mapped.
4. **The permitted destination is that member through that application.** Application messages
   are one-to-one, so the conversation reference is the member ID itself, sent with the
   account's `agentid`. A send naming the member in `invaliduser` (removed, outside the visible
   range, unlicensed) is a definitive refusal, never counted as delivered.
5. **Pairing is unchanged in authority:** a fresh, decrypted direct message carrying a code claims
   the account's open challenge; only the initiating person approves the reviewed tuple in web
   (ADR-0241 amendment). Replays are deduplicated by `MsgId` (or member, time and event for
   events).
6. **No personal WeChat capability.** WeCom results are never evidence about personal WeChat,
   which stays `blocked`.

### Slack and Discord (under ADR-0232)

- Slack events are compared with the verified workspace (`team_id`); redeliveries are repeats of
  the same event ID.
- A Discord interaction's `application_id` must equal the verified bot/application ID, DMs
  included (they carry no guild). Only a bot DM (`context` 1, or a DM channel when `context` is
  absent) is direct; guild channels and group DMs are not.

### Per-operation evidence

- Reviewed evidence lives in a **versioned manifest** compiled into the build
  (`crates/api/src/resources/channels/adapters/qualification.json`, version 1): one entry per
  provider and operation with the stand-in suite result, the live result or its missing
  prerequisite, limits and invalidation triggers, and opaque receipt references only.
- **Eligibility is enforced at use.** A live pass counts (`qualified`, `live_evidence_current`)
  only while the adapter build, the account's verified external identity and the SHA-256 of its
  credential references equal those recorded; otherwise the record reads `not_run`,
  `evidence_invalidated`, with the cause. Stand-in evidence is labelled `loopback_stand_in` and
  never qualifies. A credential check never promotes another operation.
- Test sends report one of **confirmed, accepted/pending, definitive refusal, bounded retry or
  unknown**. An unknown outcome is never resent automatically. A test refuses a stale account
  version or binding revision (`412`) and a binding whose person is no longer an active member.
- Document and image return stay `unsupported` (`return_custody_unrepresentable`): 20b return
  requests, selections and attempts carry Telegram-specific custody. Representing a reviewed
  source, the exact bound recipient, authorized bytes and a durable provider receipt for these
  providers needs a forward migration, recorded separately and not part of this decision.
- `liveEnabled` stays `false`. Live transport selection and provider delivery dispatch belong to
  the integration lane; an operator qualification run requires that path, restricted to the
  intended account and the provider's own endpoints.

## Consequences

- WeCom inbound and pairing are implemented and tested end to end against the stand-in on the
  migrated 0244 path; the operation still reads `not_run` until a run against an authorized
  corporate application is recorded in the manifest.
- Changing a WeCom account's application is a change of account identity: bound conversations
  must be disconnected first (`channel_account_in_use`), as for any provider.
- Recording live evidence is a reviewed manifest change with a new build; credential rotation,
  identity change or a new adapter build invalidates it automatically.
- WeCom callbacks are XML; channel ingress keeps `text/xml` and `application/xml` bodies raw, as it
  does JSON.
