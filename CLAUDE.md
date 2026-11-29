# AI Company OS — engineering guide for agents

Read `docs/product/PRD.md` and `docs/architecture/SAD.md` before changing behaviour. Current
milestone status lives in `docs/milestones/`. Do not start a milestone before the previous one
meets its acceptance criteria.

For proposed multi-agent runtime work, read the [architecture roadmap](tasks/plan.md) and pick a dependency-ready slice from the [implementation queue](tasks/todo.md).

## Non-negotiables

- Tenant isolation: every tenant table has ENABLE+FORCE RLS whose runtime policy checks
  `auth.current_tenant_id()` AND `auth.is_active_member()`; composite `(tenant_id, …)` FKs.
  Set context only with `withTenantTx`/`withUserTx` (transaction-local). Never accept tenant or
  company ids from request bodies as authority.
- The API connects as `app_runtime`; migrations run as `aicos_owner` (`pnpm db:migrate`).
- Validate every external input with the Zod schemas in `packages/contracts` (`.strict()`).
- Errors are RFC 9457 problems with stable `code`s from `packages/domain/src/errors.ts`.
- No fake data, fake agent activity, placeholder features or "coming soon" side effects.
- Respect package boundaries (enforced by ESLint + `tests/boundaries`): web never imports
  database/authz; domain imports nothing.
- Architectural changes need an ADR in `docs/architecture/adr/`.

## UX process (web UI changes)

Product: AI Company OS. Users: technical solo founders / small teams. Platform: Next.js web
(`apps/web`, port 3000). Tokens: `docs/design/DESIGN_SYSTEM.md`; gates: `docs/design/QUALITY_GATES.md`.

1. New screens or redesigns: `/ux-discovery` → `/design-direction` before editing frontend
   source. Spec goes in `docs/design/<slug>.md` from `SCREEN_SPEC_TEMPLATE.md`.
2. Show 2–3 distinct directions with tradeoffs; never proceed on adjectives alone.
3. Implement (`/implement-screen`) only after a human marks the spec `Status: APPROVED`.
   Never self-approve.
4. Reuse existing tokens/components; no invented colors, fonts, spacing or gratuitous
   gradients, cards, shadows, animation.
5. Cover loading, empty, error, conflict (stale version), permission denied, long content and
   destructive states as relevant.
6. Before calling UI done: run the app, inspect via Playwright MCP at 375/768/1440, check
   keyboard, focus, contrast, 200% zoom, then `/ux-audit` (independent `ux-auditor`).
7. Never claim a test ran or screenshot was taken without evidence paths.

Subagents (`.claude/agents/`): `ux-strategist`, `visual-designer` (read-only), `ui-implementer`,
`ux-auditor` (no edits). Main conversation owns user approval and final summary.

## Mandatory Visual Design Approval

For any significant UI or UX change:

1. Audit the existing experience.
2. Propose alternative UX directions.
3. Obtain approval of the chosen direction.
4. Produce actual visual mockups at relevant sizes.
5. Obtain explicit visual-design approval.
6. Implement the approved design.
7. Capture screenshots of the running application.
8. Perform independent UX and accessibility audits.
9. Fix critical issues before considering the work complete.

Never treat approval of a design direction as approval to begin implementation.

Never approve your own design on behalf of the user.

Never claim that visual QA passed without inspecting the rendered application.

## Commands

- `pnpm infra:up` – Postgres + Keycloak; `pnpm test:unit`; `pnpm test:db` (needs infra);
  `pnpm test:e2e`; `pnpm verify` (everything CI runs).
- Pin exact dependency versions; prefer releases ≥14 days old unless a security fix requires newer.

## Testing expectations

Security-relevant changes need negative tests (other tenant, no membership, wrong role, stale
version). Tests use real PostgreSQL and real Keycloak tokens; never mock tenant isolation.
