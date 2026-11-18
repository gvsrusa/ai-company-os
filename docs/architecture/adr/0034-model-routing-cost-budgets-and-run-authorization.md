# ADR-0034: Model routing, cost budgets, OpenAI-compatible endpoints and run authorization context

- **Status:** Accepted
- **Date:** 2026-11-17
- **Requirements:** RUN-003, RUN-007, RUN-008, RUN-009, RUN-010, RUN-011, NFR-010, OPS-002;
  SAD §10.3–10.6

## Context

Until now an agent had one model route, the worker served only local Ollama, budgets covered
steps, tool calls, tokens and time but not money, and a run recorded which adapter served it but
not which version, nor what it was allowed to use. The PRD requires provider-neutral adapters
(RUN-007), ordered routes with fallback (RUN-008), routing on measured behaviour (RUN-009), cost
budgets (RUN-003), an authorization context per run (RUN-010/011), cost next to tokens (OPS-002),
and no silent fallback (NFR-010).

## Decisions

1. **Ordered routes.** `agents.model_route` becomes `agents.model_routes text[]` (1–5 distinct,
   preferred first; CHECK via `valid_model_routes`). The API accepts `modelRoutes` or, for
   compatibility, the single `modelRoute` (exactly one of them); responses carry both
   (`modelRoute` = first). Existing agents migrate to a one-element list.
2. **Cost units are integer micro-dollars** (`*_micros`) everywhere: policy budget, endpoint
   prices (per 1000 tokens), per-call cost, run usage. A call costs
   `ceil((prompt × promptPrice + completion × completionPrice) / 1000)`. Adapters must declare
   their pricing; local Ollama declares zero explicitly. An `openai-compatible` route is charged
   at its endpoint's prices.
3. **Cost budget.** `execution_policies.max_cost_micros` (default 1,000,000 = $1, 0–10¹²) is
   copied into the run's limits as `maxCostMicros`. Like the token budget it is checked before
   each model step, not during one: when usage has reached the limit, the run ends
   `budget_exhausted` before the next call, so the step that crosses the limit completes and is
   charged. A zero budget does **not** mean "free models only": free calls never exhaust it, and because the check runs before each step, a run can make at most one paid step (charged in full) before it stops. Runs queued before
   0015 keep their recorded limits unchanged (no cost limit existed): the API reports
   `maxCostMicros: null` and no cost budget applies to them. Their usage gains `costMicros: 0`
   (nothing was metered before 0015).
4. **Sandbox network is a policy field** `sandboxNetwork: 'none'`, the only accepted value
   (Zod literal, CHECK). It records what is already enforced (sandboxed tests run without
   network) and is displayed on the policy page.
5. **OpenAI-compatible adapter** (`OpenAICompatibleAdapter`, `openai-compatible-chat@1`):
   `POST {baseUrl}/chat/completions` with tools/function calling, temperature 0, fixed seed,
   bearer key only when configured. Route form `openai-compatible:<alias>:<model>`. Endpoints are
   company-scoped rows in `model_endpoints` (alias, base URL, credential reference, prices). The
   base URL must be https, or plain http to a loopback host (127.0.0.1, localhost, [::1]); no
   credentials, query or fragment (`isAllowedEndpointUrl` in `@aicos/domain`, mirrored by a
   CHECK; the input rule applies the CHECK's exact patterns to the text as stored, so text the URL
   parser would normalize is a 400, and a CHECK violation is mapped to 400 as well, never a 500).
   The credential is a tenant-namespaced secret reference (ADR-0028), checked on write and
   resolved by the worker with `resolveTenantSecret`; it is never stored or logged.
   - **Redirects are never followed** (`redirect: 'manual'`, any 3xx is a permanent
     `ModelError`): the key and the prompt reach only the configured URL (SSRF). `'manual'` rather
     than `'error'` so a redirect is classified as a misconfiguration, not as an outage that could
     trigger a fallback.
   - **Malformed tool-call arguments are not coerced.** Arguments that are not a JSON object mark
     the call `invalid`; the gateway refuses it with that reason (`TOOL_REJECTED`) and the model
     is told, so it never runs on substituted arguments.
   - **Usage must be reported on a priced route.** A response without integer token counts on a
     route with a non-zero price is a permanent `ModelError` (the run fails with `MODEL_FAILED`)
     instead of being charged 0. On a free route the tokens stay 0 and `MODEL_COMPLETED` records
     `usageReported: false`. The inspector says "local inference is free" only when every route
     of the run is local Ollama.
   - **Loopback endpoints are a deployment decision.** `ALLOW_LOOPBACK_MODEL_ENDPOINTS`
     (`true`/`false`; unset = allowed only when the raw `NODE_ENV` is exactly `development` or `test`, refused otherwise, including when `NODE_ENV` is unset (final-review fix: the API decides from the raw environment, not the schema default)) is
     enforced by the API on create and update (400) and by the worker's registry
     (`ModelRouteUnavailable`), since such an endpoint reaches services on the host itself. The
     operator's own `OLLAMA_URL` is configuration, not a tenant endpoint, and is not gated.
6. **Fallback only on provider unavailability.** Connection refused/reset, timeout, HTTP 5xx and
   429 (`ModelError.transient`) may fall back; 4xx refusals, malformed responses, policy denials
   and tool denials never do. Within one model step the worker falls back at most once, to the
   next route of the run's list only, and only if the company's current policy allows that route
   (`nextFallback`); it never skips ahead. Each fallback emits `MODEL_FALLBACK {from, to, reason}`.
   Every failure is recorded before the step fails: a refused fallback, or a next route that
   cannot be resolved (e.g. its endpoint is missing or disabled), emits
   `MODEL_FAILED {route, error, fallback: reason}`; a permanent failure or a failed fallback
   attempt emits `MODEL_FAILED {route, error}`. All appear in the run inspector (highlighted).
   Later steps keep the route that answered.
   **Sequence numbers:** the workflow reserves `MODEL_STEP_SEQS` (8) numbers per step:
   `MODEL_REQUESTED` first, `MODEL_COMPLETED` last, and two slots per activity attempt
   (`modelStepSeqs(seq, attempt)`, at most `MODEL_STEP_ATTEMPTS` = 3, the activity's retry
   limit) for the fallback/failure records. Run events are idempotent per sequence number, so a
   retried attempt can only re-write its own slots and never swallows another attempt's
   `MODEL_FALLBACK`.
7. **Routing modes.** `execution_policies.routing`: `ordered` (default) records the agent's list
   as configured; its preferred route must be allowed (409 otherwise). `observed` keeps only the
   agent's allowed routes and ranks them by success rate, then median latency of successful calls,
   then mean cost, over the last 50 calls per route of the **same company**
   (`model_call_stats`). Routes with fewer than 5 samples keep their configured position; ranked
   routes are permuted among the positions they already occupy (`orderRoutes`). The order is
   computed by the API when the run is queued and recorded on the run (`agent_runs.model_routes`,
   `routing`), so it is visible and stable for the run's lifetime.
8. **Call statistics** (`model_call_stats`, immutable) are written by the run-bound worker after
   each call (route, ok, latency, cost, short error), through an INSERT-only policy limited to its
   own run, its company and the run's recorded routes. Members can read them; nobody updates them.
   A failure to record statistics is logged and never fails the run.
9. **Authorization context** (`agent_runs.authz_ctx`, fixed at queue time): the execution policy
   version, the effective tools (also kept in `effective_tools`, which the gateway enforces), the
   connection ids the run may use (only the task repository's own active connection) and the
   access grant ids (approved, unexpired grants whose consumer application is owned by the task's
   project). The inspector shows the tools and every connection and grant id. Runs queued before
   0015 recorded no context: the API reports `policyVersion: null`, their `effective_tools` as
   tools, and no connections or grants. The worker refuses a repository whose connection is not in the
   context. `agent_runs.adapter_version` records `@aicos/agent-runtime@<version>` when the worker
   starts the run, next to `adapter_id`.
10. **Worker reads of endpoints** are narrowed to endpoints of the run's company named by one of
    the run's recorded routes (row policy), and the lookup also filters on the run's company.
11. **Proprietary non-OpenAI-compatible APIs have no adapter.** No credentials for such providers
    are available to test against, and the project does not ship untested adapters. A route for
    any other provider fails the run explicitly (`ModelRouteUnavailable`). Commercial providers
    that offer an OpenAI-compatible endpoint work through decision 5. This is **blocked by
    unavailable credentials**, not deferred by design.

## Amendment: review outcomes steer `observed` routing (RUN-009, migration 0034)

12. **Human review is a quality signal.** `model_quality_stats` (company-scoped, ENABLE+FORCE RLS,
    insert-only for `app_runtime`, immutable, one row per run) records a person's verdict on a
    reviewed task: `accepted` (positive) or `rework` (`in_review -> ready`, negative). The API
    writes it in the transition's own transaction (no worker write). It is attributed to the
    route in the `MODEL_COMPLETED` event with the highest sequence number of the task's latest
    `succeeded` run, i.e. the route that actually served the final model step, after any fallback.
    No completed run or no such event means no signal. Cancelling or failing a task records none.
    Only a person's transition records a verdict: a system-driven acceptance (a capability
    delivery auto-accepting its provider task, ADR-0039) records no quality signal. A verdict on a
    route that has fewer than 5 call samples is stored but has no effect on ordering (decision
    13: such routes keep their configured position), so it only counts once the route has calls.
13. **Ordering.** For `observed`, among routes with at least 5 call samples (decision 7), the
    sort key is: review acceptance rate (accepted / reviewed over the last 50 reviews of the route,
    same company), then call success rate, then p50 latency, then mean cost; ties keep the
    configured order. A route with fewer than 5 reviewed runs counts as a neutral 0.5 on the
    review key, so it is neither rewarded nor punished and is ranked by the remaining signals; a
    neutral key keeps the comparison transitive (a rule that skipped the key when either side
    lacked reviews would not be a valid ordering). Routes with fewer than 5 call samples keep their
    configured position as before. Other companies' reviews are never read.
14. Limits: the signal is a coarse human verdict per run, not an evaluation of the output; a
    verdict is attributed once (the first one per run), and a route's reviews roll in a window of
    50, so old verdicts age out.

## Alternatives considered

- **Fallback in the workflow via Temporal retries:** each failed attempt would first exhaust the
  activity retry policy on the unavailable route, and the policy check would sit in deterministic
  workflow code that cannot read the database. Falling back inside the activity keeps the check
  against the stored run and current policy, and the event sequence numbers are reserved per step.
- **Routing at execution time in the worker:** the worker role is run-bound and should not read
  other runs' statistics; ranking at queue time in the API also makes the order part of the run
  record.
- **Decimal money columns:** integer micro-dollars avoid rounding drift in sums and fit JSON
  numbers exactly far beyond any realistic budget.

## Consequences

- Event sequence numbers per model step move from 2 to 8 (decision 6); numbers between events
  can be unused.
- A Temporal retry of a step starts again from that step's route, so a run can record one
  fallback per attempt of the same step (each in its own slots, decision 6).
- `observed` ranking is based on recent history and may route a run to a slower-but-reliable
  provider; the configured order is kept until a route has 5 samples.

## Known limitations

- No adapters for proprietary non-OpenAI-compatible APIs (decision 11).
- Endpoints have no delete route; an unused endpoint can be left in place or its route removed
  from the policy.
- A budget is checked before each step, so the step that crosses it completes and is charged
  (same as tokens).
- `observed` ordering is fixed when the run is queued; a route that degrades during a long run
  is handled by fallback, not by re-ranking.
- Runs that were in flight across the deploy of this change replay with the old workflow code
  only up to their next activity: they continue from their first route (the route index was not
  in their history) and leave unused gaps in their event sequence. Drain the task queue (let
  running runs finish, or cancel them) before deploying workflow changes; the same applies to
  the activity-queue split of ADR-0035.
- A priced call rejected because the provider reported no token usage was already billed by the
  provider, but is recorded with cost 0 (the run fails with `MODEL_FAILED`; nothing can be
  metered without usage). The provider's own invoice is the record for such calls.
- Loopback detection (`ALLOW_LOOPBACK_MODEL_ENDPOINTS`) covers http and https to 127.0.0.1,
  localhost and [::1]; another https host name whose DNS resolves to a loopback or private
  address is not detected (no resolution-time pinning).

## Verification

- `packages/agent-runtime/src/routing.test.ts`: ordering (ordered, observed, sample threshold,
  ties, missing latency), fallback decisions, cost arithmetic, Ollama's explicit zero price,
  package version, OpenAI-compatible request/response mapping and failure classification,
  redirects to another host not followed (local servers), malformed tool-call arguments flagged,
  missing usage on priced and free routes, per-attempt sequence slots.
- `apps/worker/src/models.test.ts`: loopback endpoints refused when the flag is off; missing
  endpoint and unknown provider refused.
- `packages/domain/src/models.test.ts`: base URL rule (including text the URL parser would
  normalize), `ALLOW_LOOPBACK_MODEL_ENDPOINTS` defaults.
- `tests/migrations/routing.test.ts`: route list CHECK, policy fields, endpoints (URL CHECK,
  immutable alias, tenant isolation, column grants), run-bound worker endpoint read and statistics
  insert, worker column grants, `MODEL_FALLBACK`.
- `tests/migrations/model-quality.test.ts`, review-aware ordering in `routing.test.ts`, and
  review-outcome routing in `tests/integration/routing.api.test.ts` (amendment, decisions 12-14).
- `tests/integration/routing.api.test.ts`: endpoint CRUD with 428/412, non-https remote URL and
  foreign secret reference rejected, cross-tenant 404, member 403, cost budget stop at the
  endpoint price with cost in the operations summary, fallback on a closed port, no fallback to a
  disallowed route, no fallback on 401, preferred route not allowed (409), observed ordering from
  same-company statistics only, authorization context contents (tools, connection and grant ids)
  and adapter version, garbled tool-call arguments refused as `TOOL_REJECTED`, a priced route
  without usage failing with `MODEL_FAILED`, a free route recording `usageReported: false`, an
  unresolvable fallback target recorded before failing, loopback endpoints refused with the flag
  off; live against
  Ollama's OpenAI-compatible endpoint (adapter call and closed-port → Ollama fallback in a real
  run), skipped when Ollama is down.
