# ADR-0016: BFF session for the web tier

- **Status:** Accepted (user decision 2026-11-16)
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** SAD §5.1, §15.1

## Context

SAD requires auth-code + PKCE and forbids long-lived tokens in browser storage but does not say where tokens live.

## Decision

Next.js server performs OIDC (openid-client v6, PKCE S256, state, nonce). Access/refresh tokens are sealed (JWE dir/A256GCM, jose) into httpOnly, SameSite=Lax, Secure-in-production cookies, chunked below 3800 bytes. Browser JavaScript never sees tokens. Mutations use Server Actions (Origin-checked by Next.js) so CSRF is covered by SameSite + Origin. Tokens refreshed server-side.

## Alternatives considered

Browser in-memory tokens (XSS exposure, re-auth on reload); server-side session store (web would need DB access, violating SAD §17.1).

## Trade-offs and costs

Cookie size limits; every API call proxies through the Next server.

## Verification

`apps/web/src/server/session.test.ts`, e2e login/refresh/logout.

## Re-evaluation trigger

Need for a shared session store or token revocation lists.
