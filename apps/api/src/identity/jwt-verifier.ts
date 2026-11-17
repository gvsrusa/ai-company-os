import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';

export interface VerifiedPrincipal {
  issuer: string;
  subject: string;
  displayName: string;
}

export interface VerifierOptions {
  issuer: string;
  audience: string;
  /** JWKS resolver; defaults to the remote key set at `jwksUrl`. */
  keys: JWTVerifyGetKey;
}

export class TokenRejected extends Error {
  constructor(readonly reason: string) {
    super(`token rejected: ${reason}`);
  }
}

export type TokenVerifier = (token: string) => Promise<VerifiedPrincipal>;

export function remoteKeys(jwksUrl: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(jwksUrl), { cooldownDuration: 30_000, cacheMaxAge: 600_000 });
}

/**
 * Verifies an OIDC access token (SAD §5.1): signature against the issuer's keys, exact issuer,
 * required audience, expiry/nbf with 30s skew, asymmetric algorithms only, and a subject.
 */
export function createVerifier(opts: VerifierOptions): TokenVerifier {
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, opts.keys, {
        issuer: opts.issuer,
        audience: opts.audience,
        algorithms: ['RS256', 'ES256', 'PS256'],
        clockTolerance: 30,
        requiredClaims: ['sub', 'exp', 'iat'],
      });
      if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 255) {
        throw new TokenRejected('invalid subject');
      }
      const name = [payload.name, payload.preferred_username, payload.email].find(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      );
      return { issuer: opts.issuer, subject: payload.sub, displayName: name ?? payload.sub };
    } catch (e) {
      if (e instanceof TokenRejected) throw e;
      if (e instanceof errors.JOSEError) throw new TokenRejected(e.code);
      throw e; // infrastructure failure (e.g. JWKS unreachable): surfaces as 500, not as "bad token"
    }
  };
}
