# Milestone 4 report: Engineering loop

**Date:** 2026-11-17.
**Status:** Exit gate met (engineering), with the external blockers listed below. Design approval of the new screens is pending, as it was in earlier milestones.

## Exit gate (PRD §20)

The gate: "Reviewed design implemented in real code with reproducible PR evidence."

| Gate item                | Proof                                                                                                                                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reviewed design          | Two concepts are rendered at the desktop and narrow viewports with an axe gate (DES-003/004). The author cannot approve their own concept. A second person, invited through the product, approves it (`m4-engineering.spec.ts`). |
| Real code                | An AI employee on a real local model (`qwen3:30b-a3b`) edits a verified GitHub repository. The edits happen in a sandboxed copy, and tests run in the Docker sandbox (`coding-loop.live.test.ts`, the M4 browser journey).       |
| Reproducible PR evidence | The pull request is opened on `gvsrusa/aicos-demo-orders`. The PR, its checks, and the run are recorded as evidence on the task, and the task's evidence panel shows them.                                                       |

## Delivered

- **Migration `0005_engineering`:** connections, artifacts (ADR-0024), design briefs, concepts, renders and reviews, pull requests, and the webhook inbox.
- **Migration `0006_invitations`:** single-use hashed invitation codes, with redemption through a flag-gated definer function (ADR-0025).
- **`packages/integrations`:**
  - Secret references, resolved per tenant (ADR-0028).
  - GitHub `RepositoryService`.
  - HMAC webhook signatures.
- **Integration Hub:**
  - Connection verification.
  - Repository verification.
  - Signed webhook intake with deduplication. A webhook only marks a PR for refresh; the PR state itself is re-read from GitHub.
- **Docker sandbox:** no network, read-only root filesystem, non-root user, all capabilities dropped, pids/memory/CPU/time limits.
- **Coding harness tools:** workspace list, read and write, and `run_tests`. Changes are published as a real PR.
- **Design renderer:** Chromium with a CSP response header, an offline context, and every request aborted.
- **Web:**
  - Integrations page.
  - Design brief and review pages.
  - Task evidence panel.
  - Artifact route (sandboxed, served as text).
  - Invite and join flow.

## Tests

The tests ran in the clean-clone `pnpm verify`. Results are in `M6-report.md`; the suites relevant to M4 are listed here.

- `engineering.api.test.ts`
- `invitations.api.test.ts`
- `sandbox.test.ts`
- `renderer.test.ts` (includes the two regressions from the M6 security review)
- `github.live.test.ts` and `coding-loop.live.test.ts`
- Browser journey `m4-engineering.spec.ts`: real model and real GitHub, about 4 minutes.

### Bugs caught by tests

- The browser journey read the page URL before the redirect after create had happened. It then navigated to the wrong page and timed out after 20 minutes.
- Ambiguous form labels on project pages, after briefs and tasks started sharing a page.

## Blockers and limits

- **GitHub Actions does not run on the demo repository.** The account's Actions billing is blocked.
  - Effect: PR check evidence records the provider's actual terminal state, which is "no checks". It does not record a pass.
  - Fix: account owner action.
- **Docker is not a hostile-code boundary.** A VM boundary is needed before running untrusted third-party code (ADR-011 caveat in SAD).
- **The demo uses a personal access token** shared by the operator (`SHARED_SECRET_REFS`). Multi-tenant installs must provision per-tenant tokens under `env:T_<tenant>_…` (ADR-0028), or use a GitHub App. A GitHub App is not implemented.
- **Repositories that contain symbolic or hard links cannot be worked on.** The sandbox refuses such archives before extracting them (`workspace.test.ts`), which closes the symlink-then-write path.
