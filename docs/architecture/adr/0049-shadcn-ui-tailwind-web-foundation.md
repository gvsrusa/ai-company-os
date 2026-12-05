# ADR-0049: shadcn/ui on Base UI with Tailwind CSS as the web component foundation

- **Status:** Accepted
- **Date:** 2026-11-23
- **Owner:** web
- **Requirements:** `docs/design/enterprise-ui.md` (removed 2026-12-05; see git history) (APPROVED 2026-11-23); supersedes the visual
  parts of ADR-0014 (Concept B "Workbench" tokens)

## Context

The web app had no component library: one hand-written stylesheet (`globals.css`, 1,435 lines),
12 colour tokens and one font size. It had no dialogs, drawers, tabs or toasts; every form was a
`<details>` block or a `:target` reveal, and irreversible actions ran on one click. Two rounds of
in-house visual design did not produce something the founder accepted as enterprise grade. The
founder chose to adopt an established open-source design rather than invent a third.

## Decision

1. **Components: shadcn/ui, Base UI variant, copied into `apps/web/src/components/ui/`.** The
   code is ours to read and change; behaviour (focus trap, Escape, focus return, ARIA) comes from
   `@base-ui/react`. Components are added with the `shadcn` CLI at a pinned version and then
   formatted and reviewed like any other source.
2. **Styling: Tailwind CSS v4** through `@tailwindcss/postcss`, scanning `apps/web/src` only
   (scanning the app root picks up `.next/dev` logs and loops the dev server).
3. **Theme: "Ledger"** — zinc neutrals, indigo primary, success / warning / info / destructive,
   Inter at 14 px — as CSS variables in `globals.css`. Dark mode follows `prefers-color-scheme`
   (Tailwind's default `dark:` variant); there is no theme switch and no `next-themes`.
4. **Migration by cascade layer, not by big bang.** The old stylesheet stays, wrapped in
   `@layer legacy`, ordered after Tailwind's reset and before components and utilities:
   `@layer theme, base, legacy, components, utilities`. Unconverted screens keep working with
   the old class names (now carrying Ledger values); converted screens use shadcn components and
   utilities, which win over the legacy layer. Legacy element selectors skip anything with a
   `data-slot` (every shadcn part has one), and the browser defaults the reset removes are
   restored for non-shadcn elements. A screen leaves the legacy layer when it is rebuilt; the
   layer is deleted when it is empty.
5. **Dependencies, exact versions, each at least 14 days old on 2026-11-23:**
   `tailwindcss` 4.3.5, `@tailwindcss/postcss` 4.3.5, `postcss` 8.5.32, `@base-ui/react` 1.9.0,
   `lucide-react` 1.70.0, `sonner` 2.0.8, `class-variance-authority` 0.7.1, `cn` 0.5.2
   (shadcn's class merger, used by the generated components), `tw-animate-css` 1.4.0. Licences:
   MIT (shadcn/ui, Base UI, Tailwind, Sonner — GitHub API; `cn`, `tw-animate-css`, `postcss` —
   npm metadata), ISC (Lucide — licence file), Apache-2.0 (`class-variance-authority` — npm
   metadata). Inter is loaded through `next/font` (OFL-1.1).

## Consequences

- Package boundaries are unchanged: the new code is presentation only, inside `apps/web`. No API,
  contract, authorization or database change.
- Two styling systems coexist until every screen is converted. The rule for contributors: new or
  rebuilt UI uses `components/ui/*` and utilities; do not add rules to `@layer legacy`.
- `shadcn add` rewrites `package.json` with caret ranges and may add packages (it added
  `next-themes`); pin and prune after every run.
- Sonner injects a `<style>` element at runtime; the CSP already allows inline styles
  (`style-src 'unsafe-inline'`). Moving to nonces (see the note in `next.config.ts`) must cover it.
- Form-control borders use `--input` at `#71717a` / `#8b8b94`, darker than stock shadcn, to meet
  WCAG 1.4.11 (3:1). This closes P2-4 from `docs/design/visual-refresh-implemented/README.md` (removed 2026-12-05; see git history) (in git history at
  `6ecb43a`).
- The tenant error page distinguishes "not allowed" from a failure by a `digest` that
  `ProblemError` sets to the problem code. This relies on Next.js forwarding an error's own
  digest; if that changes, the page falls back to the generic message, never to a wrong one.

## Alternatives considered

- **Native platform only** (`<dialog>`, Popover API, our CSS): no dependency, but every
  component's appearance would again be designed in-house.
- **Base UI headless with our CSS:** library behaviour, same in-house visual design problem.
- **A full replacement in one change:** rejected; 30 pages and the e2e suite cannot be verified
  in one step.
