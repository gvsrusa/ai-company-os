# ADR-0155: A private worker stops at its last confirmed lease deadline

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker (private pool client, pool activities, sandbox)
- **Amends:** ADR-0046 (private pools over HTTPS job leases), ADR-0122 (verified publication)
- **Requirements:** RUN-012, SEC-004
- **Queue:** `tasks/todo.md` L1 (stop locally on lease expiry) and L2 (carry lease loss into
  execution)

## Context

A private worker receives `leaseExpiresAt` with each job and renews every 20 s. A refused renewal
(404/409) aborted the job's signal, but a network failure only logged a warning and retried, and
the work loop never armed a timer from the expiry it had received. Only the model call used the
signal: the sandbox had its own wall-clock timeout, and the publication handler went from the
pre-publication tests to GitHub writes without checking anything. A worker that lost its
connection could therefore keep testing and publishing after the platform had already given the
job to someone else. The platform refuses its late answer, but that cannot undo what ran on the
customer's machine.

## Decision

1. **Local deadline.** `LeaseDeadline` (`apps/worker/src/lease-deadline.ts`) is armed on
   acquisition. The granted span is measured on the control plane's own clock: `leaseExpiresAt`
   minus the response's `Date` header, capped at the platform's 60 s lease length (60 s when the
   header is missing or unusable, 0 when the expiry cannot be parsed). The span is counted on the
   worker's monotonic clock from when the granting request was **sent**, minus a 2 s safety margin
   (Date-header one-second resolution, timer lateness). Time in flight and a wall-clock difference
   between the machines cannot lengthen it. A lease that grants less than the margin starts
   nothing.
2. **Only a validated renewal of the same live lease moves it.** A renewal answer must be 200 with
   a strict `{ leaseExpiresAt }` body. A network error, a 5xx or an invalid body leaves the last
   confirmed deadline in force. The deadline only moves forward, so an older answer arriving after
   a newer one changes nothing. 404/409 or a rejected token ends the claim at once.
3. **Expiry is terminal for the claim.** At the deadline the job's signal aborts with
   `LeaseExpired`. A renewal the platform answers after that point (late success) is logged and
   ignored. The job's answer is never sent, and a step that ignores its signal is abandoned rather
   than awaited. The worker's drain on SIGTERM does not extend a lease: during a drain the
   deadline still applies.
4. **The signal reaches every step.** `poolJobHandler` passes it to every job kind.
   - **Sandbox:** `runInSandbox({ signal })` spawns nothing once the signal has aborted. If the
     signal aborts while the container starts or runs, the worker sends `docker kill` repeatedly
     until the client exits, because a container still being created is not there to kill yet.
     It then force-removes the container and rejects with `SandboxAborted` (so a stopped run has
     no test result).
   - **Provider:** the repository adapter of a leased job is wrapped (`leaseBound`), so no
     provider call starts after the signal aborts. A request that was already sent is not cut off.
     Each mutation (`treeWithChanges`, `commitToNewBranch`, `openPullRequest`,
     `mergePullRequest`) is recorded with whether it was acknowledged. When the lease ends after
     a mutation was sent, the worker logs the list, so an operator can see what needs
     verification.
   - **Publication** re-checks the signal after the tests and before its first provider call.
5. **Uncertainty is kept and reconciled.** If a mutation was sent, the expired worker claims
   nothing either way. The platform's own lease runs out and the job is leased again (up to three
   times). The replacement worker's `publishVerified` (ADR-0122) then verifies the recorded branch
   against the exact tested revision (its parent and tree) and finds any pull request already
   opened, instead of opening another.

## Consequences

- An honest, disconnected worker stops starting tests and provider writes at most 2 s before the
  platform's own lease ends, measured on the platform's clock. Connected workers are unaffected:
  renewals every 20 s keep a 60 s lease.
- This is local enforcement. A partitioned or customer-controlled host cannot prove from across
  the partition that it stopped, and a request already sent can still succeed. Only verified
  recovery on the next attempt establishes what exists. Cutting off a worker remotely would need a
  credential path that does not leave the repository token on the worker (out of scope).
- No contract, migration or API change: `WorkerPoolJobRenewed` already carried
  `leaseExpiresAt`. The worker version is unchanged because the protocol is the same.
- Not yet shown to operators in the UI: the last confirmed lease, a worker's acknowledgement of
  stopping, and provider actions that need verification remain queue items (H2).

## Verification

- `apps/worker/src/lease-deadline.test.ts` (controlled clock): the span is measured on the
  server clock and capped; it is independent of local wall-clock skew; arming counts from the
  send time; a successful renewal extends the deadline; a lost response keeps the old deadline;
  a late success after expiry is ignored; an out-of-order answer cannot shorten it; a lease with
  no usable span expires at once; a late timer is caught on read; close.
- `apps/worker/src/pool-client.test.ts` (controlled clock, real HTTP stand-in): successful
  renewals carry a job past its first deadline; lost responses stop it at the last confirmed
  deadline with no answer and no further renewal; a late success never revives it; an invalid
  body leaves the deadline unchanged; 409 ends it at once; a lease under the margin starts
  nothing; drain with a dead connection stops at the deadline, and drain with a live lease
  answers.
- `tests/security/sandbox-abort.test.ts` (real Docker): an abort while the test runs, during
  container startup and before the start leaves no container.
- `tests/integration/pool-lease-deadline.api.test.ts` (real API, PostgreSQL, Keycloak, Temporal,
  Docker; two real pool clients on one token):
  - The lease expires between branch creation and PR creation. The old claim then makes no
    provider call, and the replacement verifies the recorded branch and opens one PR
    (`recovered: true`, attempt 2).
  - The acknowledgement of a created PR is lost. The worker logs the unacknowledged mutation, and
    the replacement finds the existing PR and opens none.
  - The lease expires while the pre-publication suite runs in the sandbox. The container is
    removed, the old claim makes no provider mutation, and the replacement publishes.
