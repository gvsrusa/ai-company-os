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
   copied into the run's limits as `maxCostMicros` and checked before every model step like the
   token budget; exceeding it ends the run `budget_exhausted`. A zero budget means "free models
   only" (cost 0 never exhausts it). Runs queued before 0015 have `maxCostMicros: null`.
4. **Sandbox network is a policy field** `sandboxNetwork: 'none'`, the only accepted value
   (Zod literal, CHECK). It records what is already enforced (sandboxed tests run without
   network) and is displayed on the policy page.
5. **OpenAI-compatible adapter** (`OpenAICompatibleAdapter`, `openai-compatible-chat@1`):
   `POST {baseUrl}/chat/completions` with tools/function calling, temperature 0, fixed seed,
   bearer key only when configured. Route form `openai-compatible:<alias>:<model>`. Endpoints are
   company-scoped rows in `model_endpoints` (alias, base URL, credential reference, prices). The
   base URL must be https, or plain http to a loopback host (127.0.0.1, localhost, [::1]); no
   credentials, query or fragment (`isAllowedEndpointUrl` in `@aicos/domain`, mirrored by a
   CHECK). The credential is a tenant-namespaced secret reference (ADR-0028), checked on write
   and resolved by the worker with `resolveTenantSecret`; it is never stored or logged.
6. **Fallback only on provider unavailability.** Connection refused/reset, timeout, HTTP 5xx and
   429 (`ModelError.transient`) may fall back; 4xx refusals, malformed responses, policy denials
   and tool denials never do. Within one model step the worker falls back at most once, to the
   next route of the run's list only, and only if the company's current policy allows that route
   (`nextFallback`); it never skips ahead. Each fallback emits `MODEL_FALLBACK {from, to, reason}`;
   a refused fallback emits `MODEL_FAILED {route, error, fallback: reason}`. Both appear in the
   run inspector (highlighted). Later steps keep the route that answered.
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
   version, the connection ids the run may use (only the task repository's own active
   connection) and the access grant ids (approved, unexpired grants whose consumer application is
   owned by the task's project). The worker refuses a repository whose connection is not in the
   context. `agent_runs.adapter_version` records `@aicos/agent-runtime@<version>` when the worker
   starts the run, next to `adapter_id`.
10. **Worker reads of endpoints** are narrowed to endpoints of the run's company named by one of
    the run's recorded routes.
11. **Proprietary non-OpenAI-compatible APIs have no adapter.** No credentials for such providers
    are available to test against, and the project does not ship untested adapters. A route for
    any other provider fails the run explicitly (`ModelRouteUnavailable`). Commercial providers
    that offer an OpenAI-compatible endpoint work through decision 5. This is **blocked by
    unavailable credentials**, not deferred by design.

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

- Event sequence numbers per model step move from 2 to 3 (REQUESTED, FALLBACK/FAILED,
  COMPLETED).
- Fallback can repeat on a Temporal retry of the same step (the events are idempotent per
  sequence number, so the record shows one fallback per step).
- `observed` ranking is based on recent history and may route a run to a slower-but-reliable
  provider; the configured order is kept until a route has 5 samples.

## Known limitations

- No adapters for proprietary non-OpenAI-compatible APIs (decision 11).
- Endpoints have no delete route; an unused endpoint can be left in place or its route removed
  from the policy.
- A budget is checked before each step, so the step that crosses it completes (same as tokens).

## Verification

- `packages/agent-runtime/src/routing.test.ts`: ordering (ordered, observed, sample threshold,
  ties, missing latency), fallback decisions, cost arithmetic, Ollama's explicit zero price,
  package version, OpenAI-compatible request/response mapping and failure classification.
- `packages/domain/src/models.test.ts`: base URL rule.
- `tests/migrations/routing.test.ts`: route list CHECK, policy fields, endpoints (URL CHECK,
  immutable alias, tenant isolation, column grants), run-bound worker endpoint read and statistics
  insert, worker column grants, `MODEL_FALLBACK`.
- `tests/integration/routing.api.test.ts`: endpoint CRUD with 428/412, non-https remote URL and
  foreign secret reference rejected, cross-tenant 404, member 403, cost budget stop at the
  endpoint price with cost in the operations summary, fallback on a closed port, no fallback to a
  disallowed route, no fallback on 401, preferred route not allowed (409), observed ordering from
  same-company statistics only, authorization context contents and adapter version; live against
  Ollama's OpenAI-compatible endpoint (adapter call and closed-port → Ollama fallback in a real
  run), skipped when Ollama is down.
