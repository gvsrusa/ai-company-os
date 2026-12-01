# ADR-0204: Bounded repository intake, runtime inventory per executed job, and runtime retirement

- **Status:** Accepted
- **Date:** 2026-12-01
- **Owner:** workspace (archive intake), sandbox, worker-execution, workflows (hosted worker),
  private-worker, api (exposure, pool inventory, operator commands, renders), database, contracts
- **Amends:** ADR-0035 (private worker pools), ADR-0118 (baseline checks), ADR-0155 (sandbox stop on
  lost authority), ADR-0195 (worker installations)
- **Requirements:** SEC-004 (sandbox), NFR-002 (tenant isolation), OPS-001 (operations)
- **Source:** tasks/todo.md R7 and the runtime-selection part of 2a; tasks/plan.md scorecard rows
  "Strongly isolated sandboxes" and "Retiring vulnerable kernels, browsers and runtimes"

## Context

Repository archives were inspected for links, special files and paths outside the tree, but not
for size: a gzip bomb, a tarball padded with zeros after its end marker, a million empty files or
a deeply nested path were decompressed onto the worker's disk, and the GitHub download itself was
buffered without a ceiling. Nothing recorded which sandbox image, container engine, OCI runtime
or host kernel executed a run's tests, or which Chromium build rendered a design, so when one of
them turned out to be vulnerable nobody could list the affected runs, and nothing could stop new
work from landing on it. Private worker hosts reported only their release.

## Decision

1. **Bounded intake** (`crates/workspace/src/archive.rs`). `Limits` (defaults: 256 MiB
   compressed, 1 GiB expanded, 100,000 files and directories, 48 path components, 1,024 path
   bytes, 128 MiB per file, 180 s wall clock) are enforced in an in-memory pass before anything is
   written: the compressed size first, then per entry (count, depth, length, declared size with
   sparse files at their real size, running total), and the whole decompressed stream is counted
   so padding after the tar end marker is bounded too. The unpacker (the host's `tar`, unchanged)
   runs under the same deadline and a cancellation check and is killed when either fires. The
   staged tree is then walked again (no symlinks or special files, same limits) and hashed into
   the **verified manifest digest** (sorted path and SHA-256 per file, the `tree_revision`
   encoding). Every refusal, timeout or cancellation drops the staging directory and leaves the
   caller's existing directory as it was; it is replaced only after verification. Errors carry a
   stable code: `archive_too_large`, `archive_expands_too_large`, `archive_too_many_entries`,
   `archive_path_too_deep`, `archive_path_too_long`, `archive_file_too_large`,
   `archive_timed_out`, `archive_interrupted`, `archive_refused` (links, devices, escapes).
   Workers surface them as `RepositoryNotReady` with the code in the message (an interruption is
   the lease ending). GitHub downloads stop at the compressed ceiling while streaming. The hosted
   worker records the manifest digest of the prepared base in `WORKSPACE_PREPARED.manifestSha256`.
2. **Runtime inventory per executed job.** Before a sandboxed job starts, the worker asks the
   container engine to describe itself (`docker info`) and derives the components that would
   execute it: `sandbox_image` (the pinned `image@sha256:` reference), `test_runner`
   (`<runner>@<image tag>`, from the runner catalog), `container_engine` (server version),
   `container_runtime` (the configured or default OCI runtime, with the version its OCI features
   annotate, e.g. `runc@1.3.5`) and `host_kernel` (as the engine reports it). The sandbox result
   carries them as `runtime.components`. The hosted worker records them for its own run in
   `run_runtime_components` (migration 0187: tenant-scoped, ENABLE+FORCE RLS, composite FK to
   `agent_runs`, immutable, one row per run, tool call and kind; INSERT only by `aicos_worker`
   for `auth.current_run_id()` in the run's company; members read). Run tests and the tests of a
   publication are recorded, on the platform (`executor = platform`) and from a private worker's
   result (`executor = pool`, as the worker reported it). Renders record the Chromium build the
   browser itself reports in the renderer identity of each concept and implementation review
   render (`…+chromium-<version>`); renders are not agent runs and keep that record in their own
   rows.
3. **Retirement.** `runtime_retirements` (platform-level, no tenant; ENABLE+FORCE RLS; the API
   and worker roles only SELECT) holds component kind, exact version, reason, `retired_at`, and
   `unretired_at` when lifted (history is kept; at most one retirement in force per component).
   It is written only by the one-shot operator commands `aicos-api retire-runtime --kind <k>
--version <v> --reason <r>` and `aicos-api unretire-runtime --kind <k> --version <v>`, which
   connect with `DATABASE_OWNER_URL` (the migration role, as for secret rotation). No tenant API
   writes it. Enforcement happens **before any container is created**: the hosted worker reads
   the retirements in force and the worker refuses a test run, baseline check or publication test
   on a retired component with a non-retryable failure whose message starts `runtime_retired:`
   and says no container was started. A private worker receives the retirements in force in the
   answer to each heartbeat that reported its components and refuses the same way; when a
   private result still reports a retired component (an older worker), the platform records the
   inventory and fails the tool call instead of accepting the result. A render whose browser
   reports a retired version is refused after the browser starts and before any prototype HTML
   is loaded (`runtime_retired: browser …; nothing was rendered`).
4. **Affected runs.** `GET /v1/companies/{companyId}/runtime-exposure?kind=&version=` (`run.read`,
   RLS-scoped, keyset-paged by last execution, HMAC cursor bound to tenant, company and
   component) lists the company's runs that executed one exact component, with executors, count
   of executions, and the retirement in force, if any.
5. **Unknown inventory.** A private worker sends `runtime: {components}` with each heartbeat
   (an older platform refuses the field with 400 and the worker retries the plain heartbeat).
   `auth.worker_pool_runtime_report` records it on the installation the bearer resolves to (or
   the pool, for the shared token). The installation list shows `runtimeInventory` per
   installation and `sharedTokenRuntimeInventory`, each component marked `retired`; `null` means
   the host never reported (unknown inventory). Older workers that do not report get no
   retirements in the answer (their strict decoder refuses unknown fields).
6. **Runtime selection (2a plumbing).** `SANDBOX_RUNTIME` (e.g. `runsc`) is passed as
   `docker run --runtime` and recorded as the `container_runtime` component. A job requiring a
   runtime the engine does not list in `Runtimes` is refused before launch
   (`runtime_unavailable: … no container was started`).

## Consequences

- An oversized or hostile archive costs bounded memory, disk and time and leaves nothing behind.
- An operator can retire a build, see every company's exposure through its members' API, and know
  no new sandboxed job or render starts on it. Retirement reaches private workers within one
  heartbeat interval; a job already running is not stopped.
- Matching is by exact version string as recorded; retiring a family (every 6.1.x kernel) takes
  one retirement per reported version.
- The inventory is what the container engine reports; a compromised host can lie about itself.
  Private worker inventory is labeled `pool` for that reason.

## Not done (remaining for 2a)

- **No VM-grade runtime is qualified.** This development host is macOS with Docker Desktop;
  gVisor (`runsc`), Kata and Firecracker are not available on it and were not faked. Qualifying
  one for the repository test profile (network denial, resource ceilings, termination and
  cleanup under that runtime, with the inventory proving it was selected) requires a Linux host.
- **Chromium renders still run in the API process boundary** (the Playwright driver is a child of
  the API). Moving untrusted renders to an isolated worker/runtime also requires that Linux host
  and remains open. The legacy TypeScript API's native render binding does not check
  retirements.
- A canary of a replacement build and the web pool view's "unknown inventory" display are not
  built; the API provides the data.
- Interrupted extraction killed with SIGKILL can leave a `*.build-archive-*` staging directory;
  it is not swept at startup.
