# Cowork implementation decisions

**2026-12-07 · Repository reviewed at `61e6e720` · Product decisions adopted under the founder’s delegation**

The pilot is **real roster → visible work item → governed plan draft**. Everyday-use parity is the larger release target selected in the addendum. This record settles the product questions and allocates implementation work. The migration and ADR numbers below are reservations in this plan. No files were edited, no tests were run, and no provider or rendered design was qualified by this review.

## 1. Direction

**Use A for the company Cowork landing, B for its Team view, and C for the Team tab of an opened objective.** A founder arriving with a task can enter intent or resume a review immediately. A founder arriving with a person in mind can open Team and carry that employee into the same composer. Dependencies, held tasks and independent review belong on the objective where those relationships have meaning. Keep Overview as the default company destination, put Cowork beside it in the company rail, and retain the existing organization home and phone navigation. This gives each direction one job and keeps existing task, run and approval URLs authoritative. [Directions and mockups](./README.md) · [Information architecture and screen behavior](./PLAN.md#b1-information-architecture)

## 2. Decisions on open questions

The numerical limits, retention periods, account priorities and support choices below are decisions made under delegation. They are release criteria to implement and measure. The repository does not establish that the system meets them today.

| PLAN §A3 question | Decision | Rationale | Reversible? |
|---|---|---|---|
| Company destination after the pilot | Keep Overview as the default **during and after** the pilot. Give Cowork a stable company URL and rail entry. A later default change requires a separate product decision based on observed use. | Overview serves portfolio and approval work. People can adopt the new work inbox without losing their existing starting point. | Yes. A navigation change leaves both URLs and their records intact. |
| First workload | Qualify governed software delivery first. Start with a repository-backed task, a reviewed plan, an isolated change, evidence and an independent decision. Qualify **23a, an editable Excel workbook with formulas and reconciled totals**, as the first Office outcome. | The first journey exercises the existing engineering loop. The second establishes whether Cowork can produce something useful outside software delivery. | Yes for subsequent priorities. Keep evidence for each workload already claimed. |
| Private-root write-back and tier | Commit to revision-checked publication to an explicitly registered root. Enable it first for an **opt-in dedicated private-worker installation**, including a designated pilot worktree. Default every root to read-only. Require separate grants to stage and publish, a reviewed path manifest, explicit confirmation for overwrite/delete, and per-path receipts. Shared-host workers cannot publish to customer roots. | This supports real folder work, duplicate cleanup and Git operations while giving the customer control of the destination and recovery from partial publication. | The entitlement and grant are revocable. A completed publication or discard can require recovery from a retained revision or customer backup. |
| Fairness, unattended spend and recovery | At the fixed capacity and load mix of R4, require tenant B’s p95 from accepted queue entry to `RUN_STARTED` to be **≤2 s** during tenant A’s 1,000-run burst and the 1,000-wake case, in three consecutive runs. Report arrivals held before admission separately, including request-to-start p95 for B, which must also be ≤2 s. Default unattended paid work to **$0**. For the pilot, an owner may authorize up to **$1 per occurrence and $10 per company per rolling 24 h**, with an explicit cumulative mandate cap and expiry. Enforce the lowest applicable limit, including outstanding reservations and descendants. After API/worker restart with dependencies healthy, require durable requests to resume or acquire a visible recovery disposition within **5 min**, with zero duplicate authorizations or charges. Unknown external outcomes stay fenced pending reconciliation. | The benchmark measured B at 0.064 s quiet and 68.1 s under the burst. Measuring from the original request prevents moving the wait outside the metric. The recovery target covers work reconciliation. Infrastructure disaster recovery retains its tier-specific RPO/RTO. [Burst benchmark](../../runbooks/burst-bench-2026-12-01.md) · [Stop drill](../../runbooks/stop-drill-2026-12-01.md) · [Backup and restore](../../runbooks/backup-restore.md) | Yes prospectively after measurement. Lowering limits fences new effects. Existing reservations, incurred charges and receipts survive. |
| Accounts to fund and personal WeChat | Support the existing private Ollama route first. Fund one organization-owned OpenAI API test project for a named compatible model, one separately entitled **Codex CLI** test installation for the first harness, and one **Telegram bot and controlled test conversation**. Next fund Slack, Discord and corporate WeCom test environments, in that order. Keep Lark/Feishu, DingTalk and **personal WeChat** separately tracked. Personal WeChat is outside the pilot gate and remains an outstanding full-target item until a permitted integration passes. | The three first accounts cover a paid route, a licensed execution path and remote delivery. A corporate WeCom receipt supplies no evidence about a personal WeChat account. | Funding order is reversible. Published support claims are versioned and may be withdrawn on drift. |
| Publishers and private data | Platform maintainers publish built-ins. Company owners/admins approve versioned company catalog entries and imports. Authors can prepare private drafts. Slice 25 consumes a reviewed public registry read-only. Keep customer-root bytes, private repository content, secrets and workloads marked private on the approved private installation and permitted destinations. Credentials stay in their vault/broker or installation boundary. Cloud transfer of other content requires an eligible destination, a disclosed data class and current authority. Private-only workloads have no cloud fallback. | Authorship, installation and authority to disclose data are different decisions. Version, digest and destination make each auditable. | Yes for future grants, publishers and routes. Previously disclosed bytes cannot be recalled. |
| Retention, deletion, residency and disconnect | Pilot defaults: keep conversation bodies, unpinned manifests and unpinned derivatives for **30 days after last use**. Delete discarded temporary microphone/upload data promptly, with a **24 h** cleanup ceiling. Hide an authorized deletion immediately and purge eligible primary bytes, search snippets, thumbnails and caches within **7 days**. Expire managed backup copies within **30 more days** and reapply deletion markers before serving a restore. Keep minimal, content-free delivery and usage receipts for **90 days**. Pinned review evidence, immutable run/spend records and explicit holds follow the parent record’s disclosed retention policy. If that policy has no purge date, disclose that before pinning. Keep primary data, search, derivatives and backups in the deployment’s selected region or expressly approved region set. Disconnect revokes the binding, stops queued sends and commands, and deletes local credentials. Show which already-delivered copies are controlled by the messaging provider. | The customer needs to know what deletion removes, what an independent review still relies on, and where copies reside. A deployment must demonstrate purge, scoped restore and residency before offering these terms. | Future defaults can change subject to existing terms. Purge and external disclosure are irreversible. |
| Distribution and storage promise | Commit to the **governed everyday workflows** listed in Option 2, on the responsive PWA and enrolled private workers. Retain the project’s existing distribution terms. This release makes no new free/open-source licensing, native installer, prepaid credit or fully local-storage commitment. Show where control-plane records, model inputs and files actually go. | This matches the explicit scope decision and can be verified journey by journey. | Future product scope is reversible. Licenses already granted and custody commitments already made remain binding. |

### Addendum decisions

Option 2 already decides what is in scope. The addendum has no second questionnaire. The following choices settle the remaining implementation and qualification forks. [Scope and dependency table](./PLAN-ADDENDUM.md)

| Area | Decision and rationale | Reversible? |
|---|---|---|
| Baseline, mockups and proof | Pin the audited AionUi **v2.2.2** baseline and separately identify the revision/source for roles, formats, agents and beta registry behavior. Use three manifests with an owner slice, supported operation and evidence per entry. The December 5 fixture can populate only the facts it records. In particular, preserve **None recorded** for the two review tasks. `README.md` still labels the mockups draft. This document selects the direction. Record the human visual disposition for the actual mockups separately under `CLAUDE.md`; backend and contract work can proceed independently. | Yes for future baselines and designs. Keep the historical qualification record. |
| Conversation ownership and live controls | Keep pins, order, read position and draft history personal. Make shared rename/archive/restore versioned and permission-checked. Delete under the retention policy above. Fork through the selected message. `@@` requires a preview of the exact excerpt, source disclosure authority and an authorized recipient. Bind questions, permissions, interjections and stops to an exact turn or command. Use ordinary draft queueing when a backend lacks interjection. | Defaults and UI are reversible. An acknowledged send, purge or downstream effect can be irreversible. |
| Files, previews and media | Default intake to a pinned attachment. Saving to a root is a separate choice. Stage folder mutations under 10. Require an exact diff under 22a before Git mutation under 10c. Save and restore create successor revisions. Dictation is opt-in, uses a qualified destination, and returns editable text before sending. Provide an authorized file-input path when microphone permission is denied. | Yes for defaults. Confirm destructive operations and external sends individually. |
| Providers, MCP and harnesses | Release 07c JSON/OAuth independently of detected CLI intake. Import configuration as data. Show sanitized skip reasons. Use connection-bound OAuth and credential references. Session selection can only narrow effective tools. Discover models and keys by observed capability. Bind harness certification to installation or gateway identity, binary/version, transport and mode. Bounded full-auto requires evidence for brokered effects, spend, stop and cleanup. | Yes. Revoke the connection or invalidate the affected tuple on drift. |
| Assistants, teams and skills | Scope remembered defaults to the person and destination and revalidate at use. Butler proposes a diff against a specific editor revision. The normal editor authorizes application. Roleplay PNG/JSON imports are reviewed data. Use stable seat IDs so the same employee can occupy two seats. A seat reset starts a new context generation and preserves attributable history. Registry reputation carries a source and observation time. Selected chat history stays private during skill authoring. | Yes for future configuration, roster and assignments. Prior receipts and disclosed excerpts persist under their retention terms. |
| Routines, delivery and feedback | Default to **skip missed occurrences**. Permit at most one explicitly authorized catch-up after recovery, subject to the same cap and expiry. Give Run now its own occurrence ID. Keep routine-enabled and occurrence-running states separate. Make the four notification classes person/device preferences. For 27, use an operator-configured, access-controlled company support intake with authenticated acceptance IDs. The operator owns reconciliation and retention. If no such destination is configured, preserve the draft and show the reason. | Yes prospectively. Delivered notifications, reports and incurred spend cannot be undone. |
| Appearance and exclusions | Ship device-local system/light/dark, approved density/layout, then zoom and approved type tokens. Retain the addendum’s exclusions for i18n/RTL, arbitrary CSS, native products and host lifecycle, public publishing, third-party extension hosting, machine settings, whole-app portability and conversation export. Authorized file download, turn copy and snapshot restore remain in scope. Preserve the audit numbering, including the gap at 26. | Yes through a later scope decision. |

## 3. Implementation order and ownership

**Numbering baseline.** The last SQL migration is `packages/database/migrations/0197_agent_run_history_idx.up.sql`. `crates/migrate/build.rs` sorts `*.up.sql` from that directory and generates `OUT_DIR/catalog.rs`. `crates/migrate/src/migrations.rs` checks that already-applied migrations are a prefix of that catalog. There is one numbering sequence. **Reserve migrations from 0198 and ADRs from 0217.** The last existing ADR is `0216-map-data-reads.md`. Merge schema migrations in numeric order even when branches build in parallel. A lower-numbered adapter schema can land disabled while live qualification waits. If another change takes a number before integration, renumber the unapplied reservations together. Never insert a migration behind an already-applied one. [Migration catalog builder](../../../crates/migrate/build.rs) · [Migration runner](../../../crates/migrate/src/migrations.rs) · [ADR baseline](../../architecture/adr/0216-map-data-reads.md)

**How to read the batches.** Batch numbers give merge order. Within each batch, rows are in integration order and can be developed in parallel against agreed interfaces, with the explicit Batch 1 dependency below. Each row owns its named feature files, its numbered SQL and ADR files, and tests named for that slice. A reference to an earlier ADR means reuse. Extensions to a shared ADR are integrated serially. API names below are relative to `crates/api/src/resources/`, contracts to `packages/contracts/src/`, and web destinations to `apps/web/src/app/t/[tenantId]/`. `C` denotes the `c/[companyId]` directory. New module names are allocations.

**One integration owner per batch** handles `crates/api/src/{main,resources}.rs`, `packages/contracts/src/{index,openapi}.ts`, shared domain error registrations, parent `mod.rs` files, `apps/web/src/components/{rail,sections}.tsx` where applicable (`sections` is actually `sections.ts`), shared layouts, and aggregate page composition. Slice owners submit leaf modules, components, route declarations and contract exports. They do not concurrently edit those shared files. The same rule applies to a shared parent such as the worker command dispatcher or the objective page. Split test files by slice. Integration tests for the whole journey belong to the batch owner. [Native route contract test](../../../tests/contracts/openapi.test.ts) · [Company sections](../../../apps/web/src/components/sections.ts)

**Verification gate V applies to every implementation batch.** Run `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`, `pnpm infra:up`, `pnpm test:db`, `pnpm db:migrate`, `pnpm build` and `pnpm test:e2e`. Run **`pnpm verify` on the integrated batch**. It also builds and tests the locked Rust workspace and exercises operational recovery. Use a disposable database for migration and restore checks. For the software-delivery release, also run `pnpm test:e2e:coding-local` against its configured real environment. Record skips and unavailable external services separately from passes. For UI releases, attach running-app evidence at 375/768/1440, keyboard/focus, 200% zoom, contrast, reduced motion and the independent UX/accessibility audit. [Root scripts](../../../package.json) · [Verification sequence](../../../scripts/verify.sh) · [Engineering guide](../../../CLAUDE.md)

### Batch 0 — 01, baseline and release evidence

**01** owns the three manifests and release-evidence index under `docs/design/cowork/`. Record the A/B/C choice, Option 2 scope, first workload, fixture gaps, rendered-design disposition and outstanding milestone gates. Reuse ADRs 0213/0214. **No migration or new ADR.** Verify with `pnpm format:check` and a manifest-to-slice coverage review. Before releasing a feature, carry forward relevant open gates from the milestone reports and `tasks/todo.md`. Historical clean-clone results are evidence for the prior milestone. [Milestone reports](../../milestones/) · [Existing runtime queue](../../../tasks/todo.md) · [Runtime roadmap](../../../tasks/plan.md)

### Batch 1 — first Cowork pilot and independent appearance work

**Reservations: migration 0198, ADR 0217. Gates: V and the pilot journey.** Start **02 and 24** after 01. Freeze the 02 roster/scope contract before 03 and 04 build against it. Merge and exercise **02 → 03 → 04**. Release 24 independently once its own visual and accessibility checks pass. This preserves the addendum’s pilot sequence without making three branches edit the landing page.

| Slice | Exclusive feature ownership | Migration / ADR |
|---|---|---|
| 02 | `cowork/roster.rs`, `cowork/roster.sql`, `cowork-roster.ts`, `C/cowork/team/` and roster components | — / reuse 0216 |
| 03 | `cowork/work.rs`, `cowork/work.sql`, `changes/{feed.sql,items.rs}`, `changes.ts`, `cowork-work.ts`, `C/cowork/{work,activity}/` and work/activity components | — / reuse Changes and run-event decisions |
| 04 | `plans/{create,eligibility,apply,launch}.rs` and their planning helpers as needed, `planning.ts`, planning activities, objective draft fields/actions and `C/cowork/_composer/` | **0198 / 0217** pinned planning intent |
| 24 | `settings/appearance/`, device preference contract and scoped preference styles. The integration owner mounts the initializer and account link. | — / reuse 0213 |

### Batch 2 — first configuration, private inventory, board and admission

**Reservations: migrations 0199–0202, ADRs 0218–0221. Gates: V; run the R4 benchmark and stop drill for 15.**

| Slice | Exclusive feature ownership | Migration / ADR |
|---|---|---|
| 05 | `blueprints/selective_hire/`, `role-hire.ts`, `C/agents/gallery/` | 0199 / 0218 selective hire and lineage |
| 07a | `runtime_config/endpoints.*`, `C/agents/models/`, provider settings components | — / reuse 0034, 0210 |
| 07b | `runtime_config/grants.rs`, employee grant-edit fields, `C/integrations/mcp/` | — / reuse effective MCP grants |
| 09 | `folder_grants/`, installation root resolver in `crates/worker-execution`, `C/worker-pools/folders/` | 0200 / 0219 private roots and manifests |
| 11 | `cli_inventory/`, installation probes in `crates/private-worker`, `C/worker-pools/detected-agents/` | 0201 / 0220 installation-scoped discovery |
| 15 | `admission/`, quota/reservation activities in `crates/workflows`, benchmark and recovery tests | 0202 / 0221 fair admission and reservations |
| 16 | `plans/team_board/`, `team-board.ts`, objective Team tab and board components | — / reuse 0197, 0201, 0206 |
| 24b | `settings/appearance/typography/` and device zoom/type validation | — / reuse 0213 |

### Batch 3 — skills, routes, files, sessions and first evidence preview

**Reservations: migrations 0203–0208, ADRs 0222–0228. Gates: V; prove 22a on an actual pinned criterion and 08 per named model.**

| Slice | Exclusive feature ownership | Migration / ADR |
|---|---|---|
| 05b | `assistant_settings/`, `assistant-defaults.ts`, installed-assistant management UI | 0203 / 0222 assistant revisions and picker defaults |
| 06 | `skills/versions/`, skill manifest/activation contracts and `C/agents/skills/` | 0204 / 0223 provenance and revocation |
| 07c | `mcp_intake/`, installation inventory reader, `C/integrations/mcp/intake/` | 0205 / 0224 intake, OAuth and revocation |
| 08 | `crates/models` capability registry and family adapters, `model-capabilities.ts`, model qualification views | 0206 / 0225 qualified routes and metering |
| 10 | `file_batches/`, worker publication/recovery module and reviewed file-batch UI | 0207 / 0226 revision-checked publication |
| 13 | `web_retrieval/`, search adapter in `crates/integrations` and sourced-result UI | — / 0227 retrieval and browser evidence. Reuse existing effect receipts for the bounded search. |
| 14 | `sessions/records/`, `cowork-sessions.ts`, `C/cowork/sessions/` | 0208 / 0228 session scope and retention |
| 15b | `admission/status.rs`, request-status contract and authorized queue view | — / reuse 0221 |
| 22a | criterion evidence projection, pinned text/diff/PNG components beside task review | — / reuse 0214 |

07c can ship JSON/OAuth first. Worker-discovered configuration needs 11. Slice 13 can qualify sourced search before its isolated browsing path. Slice 14 may attach only roots already qualified in 09.

### Batch 4 — private execution, durable history, communications and artifact infrastructure

**Reservations: migrations 0209–0219, ADRs 0229–0233. Gates: V; qualify the actual isolation and broker path before releasing external execution or untrusted rendering.**

| Slice | Exclusive feature ownership | Migration / ADR |
|---|---|---|
| 06b | `skills/intake/`, package file browser, grant impact and batch-revoke UI | 0209 / extend 0223 |
| 08b | `model_keys/`, key rotation/discovery in `crates/models`, key-group editor | 0210 / extend 0225 |
| 09b | `folder_intake/`, worker upload/manifest traversal, multi-root explorer | 0211 / extend 0219 |
| 12 | `harness_certification/`, brokered harness adapters in `crates/worker-execution`, certification receipts | 0212 / 0229 mediated harnesses. Amend 0045 only for a qualified tuple. |
| 13b | `browser_sessions/`, isolated session lifecycle in `crates/render`, browser controls | 0213 / extend 0227 |
| 14b | `sessions/history/`, history search, groups, pins, archive, restore and delete | 0214 / extend 0228 |
| 17a | `team_mail/`, addressed mailbox/attachment contracts and recipient view | 0215 / 0230 team messages, delegation and revisions |
| 19a | `routines/oneshot/`, occurrence identity and authorized one-shot editor | 0216 / 0231 recurring authority and spend |
| 20 | `channels/bindings/`, Telegram adapter and binding/QR UI | 0217 / 0232 external identity and command authority |
| 22b | `artifact_derivatives/`, isolated render jobs and format-specific read validation | 0218 / 0233 derivatives and successor access |
| 22c | `artifact_edits/`, successor editor for text/code/HTML and revision tracking | 0219 / reuse 0233 |

22b and 22c share the source-digest contract defined at integration. They own separate persistence and renderer/editor files. Slice 12 requires the applicable 2a/2b proofs in `tasks/todo.md`. Detecting a binary under 11 does not satisfy them.

### Batch 5 — editor extensions, live turns, approved adapters and first Office output

**Reservations: migrations 0220–0229, ADRs 0234–0239. Gates: V; independently open and validate the 23a workbook.**

| Slice | Exclusive feature ownership | Migration / ADR |
|---|---|---|
| 25 | `skills/registry/`, registry search/download adapter and provenance view | 0220 / 0234 read-only registry intake |
| 10b | `file_batches/duplicates/`, digest-group/survivor review UI | — / reuse 0226 |
| 10c | worker Git-index module, `git_changes/`, worktree diff and discard UI | — / 0235 worktree-scoped mutations. Reuse 10 receipts and verified 22a diff. |
| 12b | `acp_registration/`, handshake, repair, drift and mode-certification UI | 0221 / 0236 ACP registration and modes |
| 14c | `sessions/turns/`, ordered turn streaming/projection, commands and composer aids | 0222 / 0237 resumable turn events |
| 07d | `sessions/mcp_selection/`, per-session effective tools and cleanup | 0223 / reuse 0224, 0229 |
| 17b | `team_assignments/`, child reservations, staged revisions and aggregate review | 0224 / extend 0230 |
| 19b | `routines/recurrence/`, cron/interval, pause/resume, missed-trigger reconciliation | 0225 / extend 0231 |
| 20b | `channels/pairing/`, provider tests, pairing decisions and attachment-return receipts | 0226 / extend 0232 |
| 22d | `artifact_workbench/`, snapshot persistence, tabs/split view and dirty-close recovery | 0227 / extend 0233 |
| 23a | shared producer job/provenance contract, spreadsheet producer and workbook validator | 0228 / 0238 artifact production and validation |
| 27 | `feedback/`, support adapter, redaction preview and report receipt | 0229 / 0239 reviewed diagnostic disclosure |

Slice 27 can qualify as soon as 03 and the support destination are operational. Its assigned batch fixes schema order. It has no dependency on Telegram, Office or a CLI.

### Batch 6 — advanced conversations, teams, remaining outputs and channel families

**Reservations: migrations 0230–0239, ADRs 0240–0246. Gates: V; repeat reservation/stop drills for fan-out and comparison, and qualify each channel, modality and output independently.**

| Slice | Exclusive feature ownership | Migration / ADR |
|---|---|---|
| 05c | `assistant_proposals/`, roleplay card import and per-editor Butler diff components | 0230 / 0240 contextual proposals and content imports |
| 06c | `skills/chat_drafts/`, selected-history/redaction and file-diff editor | 0231 / reuse 0223 |
| 08c | `sessions/usage/`, observed context/cost gauge and reconnect attribution | — / reuse 0225, 0237 |
| 12c | `gateway_pairing/`, private gateway transport and peer revocation UI | 0232 / 0241 remote transport identity |
| 14d | `sessions/draft_queue/`, queued sends, acknowledgements and interjection | 0233 / 0242 targeted interjection |
| 14e | `sessions/command_decisions/`, structured questions, invocation approvals and command stops | 0234 / 0243 command-bound authority |
| 14f | `sessions/lineage/`, fork, reviewed `@@` delivery and agent-created chats | 0235 / 0244 lineage and disclosure |
| 14g | `sessions/media/`, media consent, transcription and temporary-byte disposal | 0236 / 0245 media and transcript custody |
| 17c | `team_seats/`, seat generations, filters, recovery and member controls | 0237 / extend 0230 |
| 18 | `comparison_groups/`, isolated attempt reservations, selection and publication fence | 0238 / 0246 single-result selection |
| 19c | `routines/presets/`, history drafts, Run now and per-conversation ledger | 0239 / extend 0231 |
| 21 | `channels/adapters/{slack,discord,wecom,lark,dingtalk,wechat}/`, one qualification record per provider | — / reuse 0232. Allocate the WeCom identity decision in Batch 7. |
| 22e | isolated math/Mermaid/WaveDrom viewers and sanitized HTML excerpt-to-chat component | — / reuse 0233, 0237 |
| 23b, 23c, 23d, 23e | Four producer/validator directories: **image**, **Word/forms**, **decks/Morph/3D**, **Markdown/PDF/conversion**. Each owns its own samples and independent-reader tests. | — / reuse 0238 |

Integrate 23b → 23c → 23d → 23e for a deterministic merge order. The four producers can build in parallel against the 23a job contract. Qualify Butler separately for each available destination editor. Qualify external command stop, session MCP sync and bounded full-auto against the actual backend that advertises each capability.

### Batch 7 — notifications, channel evidence and gallery qualification

**Reservations: migration 0240, ADRs 0247–0248. Gates: V, actual device delivery, provider-specific evidence and a catalog reconciliation against 01.**

| Slice | Exclusive feature ownership | Migration / ADR |
|---|---|---|
| 19d | `notifications/preferences/`, device preference UI, suppression and authenticated click tests | 0240 / 0247 device event preferences and minimum disclosure |
| 21b | Slack, Discord and WeCom qualification suites, corporate identity mapping and delivery evidence | — / 0248 WeCom organizational identity. Reuse 0232 for Slack/Discord. |
| 23f | role manifest qualification, real task receipts, output checks and gallery availability projection | — / reuse 0218, 0223, 0238 |

A role may appear as available as soon as its own requirements pass. The advertised total must equal the number of tested, installable revisions. The complete Option 2 claim requires the full manifest and addendum journeys, including the evidence missing from the design fixture. [Addendum evidence requirements](./PLAN-ADDENDUM.md#5-b4--data-missing-from-the-5-december-fixture)

## 4. Batch 1 implementation briefs

### Shared foundations

Use the existing authenticated web BFF, Rust `scope(...)` transaction and native authorization matrix. Browsers supply selections. The API derives tenant, actor and permitted records from the authenticated transaction. Apply company/project predicates before joins, aggregation, pagination and counts. Check membership again on detail, refresh and mutation. Use the actual SQL function **`auth.current_tenant_id()`**, alongside `auth.is_active_member()`. New tenant relations require ENABLE and FORCE RLS, composite tenant FKs and least-privilege grants. Migrations run as `aicos_owner`, API requests as `app_runtime`. [RLS definitions](../../../packages/database/migrations/0002_rls.up.sql) · [Rust authorization matrix](../../../crates/authz/src/lib.rs) · [BFF](../../../apps/web/src/server/api.ts)

The current human roles, including `auditor`, can read company/project/run records. Use a legitimate read-only auditor for read tests and deny its mutations. Test wrong-scope company/project IDs even when the caller can independently read both records. Do not invent a per-project ACL in a test fixture and then count that as proof of production enforcement. Use the actual visibility boundary for each source.

For each server slice, add strict Zod request/query and response tests, matching Rust validation, `tests/integration/cowork-*.api.test.ts`, `tests/security/cowork-*.api.test.ts` and a separate `tests/e2e/cowork-*.spec.ts`. Reuse `tests/support/{api,db,native-api}.ts`. Exercise real Keycloak sign-in through the UI/BFF and real bearer tokens directly against the native API. Seed domain records through normal APIs where practical. A deterministic test model can test dispatch mechanics. The software-delivery release needs a separate genuine model/workload receipt. [Map integration precedent](../../../tests/integration/map-data-reads.api.test.ts) · [Test project selection](../../../vitest.config.ts)

### 02 — Company roster

| Deliverable | Implementation |
|---|---|
| API | Add `GET /v1/companies/{company_id}/cowork/roster` in `cowork/roster.rs`, backed by `cowork/roster.sql`. Support bounded `limit`, signed `cursor` and an optional scoped `projectId`. Use `run.read` and the existing company/project visibility checks. Use existing `GET /v1/agents/{agent_id}/runs` in `agent_runs.rs` for authorized run history after selection. |
| Contracts | In `packages/contracts/src/cowork-roster.ts`, add `CoworkRosterQuery`, `CoworkRosterEligibility`, `CoworkRosterWait`, `CoworkRosterEntry` and `CoworkRosterPage`. Return employee ID/name, employee status, visible queued/running counts, attributable waits and source references, eligibility scope/reason and observation time. Make unavailable observations explicit. Bind the cursor to actor, tenant, company, filters and ordering. |
| Database | **No migration.** Build a visible project set, aggregate active runs and outstanding waits independently, then join each result to employees. Count distinct run IDs and review episodes. Keep a paused employee’s in-flight run visible. Reuse the planning/readiness rules for the scope actually assessed. `agent_runs.rs` has an all-history total for one agent, and the Map derives a status for a selected project. Neither is a company roster query. |
| Web | `C/cowork/team/page.tsx` owns the Team list and selected employee. Expose a small roster summary to the landing integration owner. Reuse `PageHead`, `ListPane`, `StatusWord`, `LiveRefresh` and `ListKeys`. “Plan with this employee” carries only the selected ID to 04, which revalidates it. Preserve selection and focus across refresh. |
| Tests | Unit-test status rendering for paused + running, two active runs + one human wait, known zero, unknown and offline. In PostgreSQL, give one employee runs in multiple projects, several events on one run and one review wait. Verify counts across pages, filters and revoke-between-list-and-detail. Exercise foreign tenant, suspended/nonmember, mixed company/project IDs, cursor replay across scopes and a principal lacking `run.read`. Through the browser, open Team, inspect a real assignment, return and refresh without losing focus. |
| Acceptance | A founder can distinguish **working now**, **eligible to start** and **waiting for a person** for the same employee. An unavailable source produces “Status unavailable.” Restricted project titles, counts and waits never enter the response. |

Reuse precedents: [Map projection](../../../apps/web/src/app/t/%5BtenantId%5D/map/page.tsx) · [Agent history query](../../../crates/api/src/resources/agent_runs.rs) · [Readiness SQL](../../../crates/api/src/resources/readiness/employee.sql)

### 03 — Work inbox, activity and exact record links

| Deliverable | Implementation |
|---|---|
| API | Add `GET /v1/companies/{company_id}/cowork/work` in `cowork/work.rs` for the bounded company task inbox. Reuse `GET /v1/companies/{company_id}/changes` in `changes.rs` for activity and `GET /v1/projects/{project_id}/tasks` in `tasks/list.rs` for existing project views. Reuse `GET /v1/tasks/{task_id}` and `GET /v1/agent-runs/{run_id}/events?after=…` for detail. Add the missing `RUN_STARTED` projection and exact event location to Changes. Preserve existing Changes clients, ordering, review tokens and review semantics. |
| Contracts | Add `CoworkWorkQuery`, `CoworkWorkItem`, `CoworkWorkPage` in `cowork-work.ts`. Reuse `TaskListView`, `TaskState`, `ChangesQuery`, `ChangesPage`, `ChangeSource` and `RunEventPlace`. Extend the discriminated run-event details in `changes.ts` with the real sequence/page position and a started variant. Keep source ID, actor, server time and typed destination. Preserve decoding of earlier response shapes during rollout. |
| Database | **No migration.** Read `tasks`, `task_transitions`, `agent_runs`, `run_events` and the current review source. Extend `changes/feed.sql` and `changes/items.rs`. Keep the existing signed, fixed-upper-bound Changes cursor and its `(at, source_type, id)` order. Use a separate scope-bound keyset cursor for the work inbox. A refresh starts a new window; deduplicate overlapping visible activity by `(source_type, id)`. Derive event labels from the event or transition at that time. |
| Web | `C/cowork/work/` and `C/cowork/activity/` own the list and activity components consumed by A. Reuse `ListPane`, `ListPages`, `LiveRefresh`, `TabNav` and the existing task/run pages. Link a run event to `/t/{tenantId}/run/{runId}?after={pageAfter}#event-{seq}`, including events beyond the first timeline page. Link human acceptance to its task transition/review record. Keep Back navigation, list position and keyboard selection. |
| Tests | Unit-test typed links and event labels. In PostgreSQL, create equal-timestamp events across two pages, a newly arriving event during paging, queued/started/failed runs, completed-unverified work and a later human acceptance. Check exact targets, attribution, no duplicates/skips and old Changes review tokens. Test foreign cursor, known foreign task/run, mismatched company filter and revocation between feed and detail. Browser tests must open a later-page event, return to the same row, and distinguish a missing evidence record from a failed read. |
| Acceptance | Every displayed activity has a real source. “Completed, awaiting review” and “Accepted” lead to their respective records. If no started event or evidence exists, the UI makes no such claim. An empty successful read and a denied or unavailable read produce distinct states. |

The existing feed includes queued and terminal run events; its filter omits `RUN_STARTED`. The run page already supports exact timeline anchors. [Changes source query](../../../crates/api/src/resources/changes/feed.sql) · [Changes contract](../../../packages/contracts/src/changes.ts) · [Run timeline](../../../apps/web/src/app/t/%5BtenantId%5D/run/%5BrunId%5D/page.tsx)

### 04 — Compose a governed plan

| Deliverable | Implementation |
|---|---|
| API and modules | Extend **`GET /v1/objectives/{objective_id}/plan-draft-preview`** in `plans/eligibility.rs` and **`POST /v1/objectives/{objective_id}/plan-drafts`** in `plans/create.rs`. Keep `GET /v1/plan-drafts/{draft_id}`, `POST …/apply`, `GET …/launch-preview` and `POST …/launch` as the authoritative downstream routes. Reuse objective/project selection reads. For first use, offer the existing authorized `POST /v1/companies/{company_id}/objectives` and version-checked `PATCH /v1/projects/{project_id}` link action as explicit setup steps. Creating or relinking a project objective requires its own confirmation and authority. |
| Contracts | Extend `PlanDraftCreate`, `PlanDraftPreview`, `PlanDraft` and the relevant summary/detail projection in `packages/contracts/src/planning.ts`. Add strict `CoworkPlanningIntent` and `PlanDraftPreviewBasis`. For Cowork, require trimmed intent of 1–4,000 characters, linked project, selected planner and current preview basis. Keep existing requirement ID limits. Preview returns permitted route(s), execution location, policy revision, objective/agent/project versions, token/time/cost ceilings, and a blocker/remedy. Show a price estimate only when inputs support it. Represent the existing default policy version **0**. Keep legacy objective create payloads valid. |
| Database and execution | **0198**, `0198_cowork_planning_intent.up.sql`. Extend `plan_drafts` with nullable immutable intent and preview-basis fields. Legacy rows keep their original objective/requirement semantics. Add bounded checks and an immutability guard without replacing newer draft lifecycle protections. Persist intent, effective route/limits and receipt basis in the transaction that creates the draft and dispatch. Pass the pinned intent as user input to the planner in `crates/workflows/src/planning_activities/plan.rs`, including the private-pool path. Retry preserves intended input and revalidates current authority. Keep raw prompt text out of general activity/outbox payloads. |
| Concurrency and spend | Reuse `PostKey` and the durable `plan_dispatches` identity. Bind the preview basis to actor and selected scope. On draft submission recheck policy, planner, project/objective relationship, route, admission, budget and relevant requirement revisions. Reject a missing Cowork basis with `428`, a changed reviewed basis with `412`, or the established documented domain conflict. Reuse the submission key on an ambiguous network result. At launch, enforce the separately reviewed current launch basis atomically. A policy change after preview requires fresh review before execution. |
| Web | The batch owner mounts the composer at `C/cowork/page.tsx`. Slice 04 owns `C/cowork/_composer/`, its server action and the reusable changes to `o/[objectiveId]/{plan-draft-fields.tsx,plan-actions.ts}`. Reuse `PlanDraftFields`, `ActionForm`, `Field`, `SelectField`, `Submit`, `FormError` and the existing launch preview. Show project, linked objective, eligible planner, prompt and maximum planning charge before **Draft plan**. The pilot uses effective configured routes. Folder or model overrides appear only when end-to-end enforcement supports them. |
| Tests | Unit-test legacy/new strict contracts, policy version zero, intent bounds, preview-basis comparison, prompt construction and form recovery. Test 0198 against a database containing old drafts. Test ordinary roles and the run-bound worker cannot alter pinned intent. With real Postgres/Keycloak and the native planning worker, assert the submitted text reaches the planning call, duplicate submissions create one draft/dispatch, retry after lost acknowledgement does not spend twice, and a changed policy or relinked project blocks a stale action. Test foreign objective, planner and requirements, same-tenant mismatches, suspended membership, auditor POST, removed permission, spent budget and offline pool. Browser-test first use, setup remedy, draft → review → apply, then a separately authorized launch. |
| Acceptance | The returned draft identifies the user’s intent, selected employee, bound and actual planning disposition. Drafting may spend **planning** budget. Applying materializes selected tasks. Neither operation starts task execution. A separate launch can start eligible work after its own checks. A failed planning call remains inspectable and recoverable. |

The current create handler accepts only `projectId`, `agentId` and optional `requirementIds`. Changing only the form would discard or reject the founder’s intent. The planner currently builds its input from the pinned project, objective and requirements. Both sides must change. [Create and retry](../../../crates/api/src/resources/plans/create.rs) · [Planner eligibility](../../../crates/api/src/resources/plans/eligibility.rs) · [Worker prompt construction](../../../crates/workflows/src/planning_activities/plan.rs) · [Existing planning contracts](../../../packages/contracts/src/planning.ts)

### 24 — Device appearance

| Deliverable | Implementation |
|---|---|
| API, contracts and DB | **No HTTP endpoint, Rust module, migration or tenant write.** Add a strict versioned `DeviceAppearancePreference` schema in `packages/contracts/src/device-appearance.ts` with approved mode, density and layout enums. Validate device storage as untrusted input. Use a stable opaque authenticated person identifier in the storage namespace. Apply safe defaults until the current identity is known. |
| Web | Add `settings/appearance/page.tsx` and a client preference editor. Reuse `PageHead`, `Field`, `SelectField`, existing Panes tokens and the `WorkspaceBar`/rail shell. Preview, save and reset only approved settings. Use one integration-owned initializer for layout application and clear the prior person’s applied values on identity change. Leave additional zoom/type settings to 24b. |
| Tests | Unit-test schema rejection, obsolete revisions, unavailable storage, reset and system-mode changes. With the real Keycloak-backed web session and a normal database-backed tenant, switch accounts in one browser profile, open a foreign tenant URL, suspend membership and reload. Verify preferences do not leak identity or protected page content. Assert device changes create no API mutation or database preference row. Playwright covers save/reload/reset, keyboard use, forced contrast, coarse pointer and 200% zoom. |
| Acceptance | Settings survive reload for the same person on that device. A second account starts with its own settings. Identity, approval terms, cost and focus remain legible at all three viewport sizes. |

**Pilot exit check.** In one signed-in browser journey, open the real roster, follow a real work item to its exact source, return to Cowork, enter a new intent, inspect planning limits, and create precisely one governed draft. Repeat with an auditor who can inspect but cannot draft, and with access revoked between list and action. Save the evidence separately from the visual mockups.

## 5. External dependencies and qualification

Use **`not yet qualified`** as the initial support status for each named provider/model, installation/binary/version/mode, channel/operation or output format. Record what was tested, where it ran, who owns the evidence, the date, version, permitted operations, receipt references and what invalidates the result. Keep configuration, detection, live availability and qualification separate. A successful credential probe qualifies only that probe.

| Slices | External dependency | Work that can ship before qualification and evidence needed to enable it |
|---|---|---|
| 02–04, 05, 23f | A real eligible employee/model for a successful draft; repository, Git provider permissions and possibly CI billing for a software-delivery claim | Ship reads, setup remedies, planning bounds and failure paths using existing infrastructure. Qualify a genuine planning result and software artifact against the selected route. Require real CI evidence only for claims involving CI checks. Prior milestone reports explicitly recorded GitHub billing and sign-off limitations. [Completion report](../../milestones/PRD-completion-report.md) |
| 07a, 08, 08b, 08c, 14g, 23b | Hosted credentials, approved endpoints, model entitlement and trustworthy usage data. Dictation needs a qualified local or hosted transcription engine. | Build reference-only key management, capability declarations, rotation, metering and consent. Qualify each model/modality with a real call, denied fallback, cancellation or documented limitation, and settlement. For transcription, record the actual destination and disposal result. Unknown context size or usage displays as unavailable. Local qualification requires a real installed model. |
| 07b–d, 11, 12, 12b, 12c, 14d/e | Reachable MCP server, OAuth client where needed, enrolled worker, licensed CLI/CI installation, isolated runtime and broker. OpenClaw requires a real gateway peer. | Ship manifest parsing, inventory, skip reasons, diff/approval, lifecycle and adapter interfaces. Qualify JSON and CLI intake separately. Prove handshake, permitted and denied tools, timeout, stop, cleanup, credential cutoff and drift per backend/mode. An installed binary may show **detected** while launch remains unavailable. Keep ADR-0045’s execution restriction for every unqualified tuple. |
| 09, 09b, 10, 10b/c, 13/b, 22b/e | Enrolled installation and granted roots, verified render/browser isolation, and a search provider with approved credentials or a permitted private endpoint | Use real controlled roots and worktrees for file acceptance. Ship sourced search only after a real retrieval with destination and cost bounds. Browser controls require an isolated session with demonstrated stop/clear behavior. Distinguish an offline worker, denied destination or unavailable renderer from an empty directory, zero search hits or successful render. |
| 19d, 20, 20b, 21, 21b | Real push subscription/device and sender setup; Telegram bot, Slack app/workspace, Discord bot/server, Lark/Feishu tenant, DingTalk application, WeCom corporate application and a separately permitted personal WeChat integration | Implement provider adapters and pairing records independently. Require authenticated inbound, approved external actor/conversation, text delivery, file/image return where claimed, replay/rate-limit handling, revoke and delivery receipts. Verify DingTalk streaming/card fallback and WeCom corporate identity separately. A fixture receiver or webhook `200` alone cannot qualify end-to-end delivery. |
| 23a–f | Independent readers/renderers, representative format samples, and licensed software where a fidelity claim needs it | Validate actual editable files. Recalculate workbook formulas and reconcile totals, inspect editable form fields and slide objects, and exercise claimed Morph/3D playback in a capable reader. Record conversion loss. Qualify image jobs against the actual route. Count each role only after its required adapters and output checks pass. |
| 25, 27 | Reachable permitted public registry; operator-owned support destination with receipt semantics | Qualify registry search/download against real bytes, digest and provenance. Send no tenant history or public write request. For support, show the redacted payload and destination before sending. Persist a pending or unknown attempt after timeout, reconcile by idempotency key, and show **delivered** only after confirmed acceptance. |

An unavailable account blocks the corresponding live qualification and support claim. It leaves the adapter, policy enforcement, negative tests and unrelated customer journeys buildable. The release evidence must say exactly which operation worked.
