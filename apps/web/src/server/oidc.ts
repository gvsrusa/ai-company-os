import * as client from 'openid-client';
import { webEnv } from './env';
import type { AuthTransaction, Session } from './session';

let configPromise: Promise<client.Configuration> | undefined;

function oidcConfig(): Promise<client.Configuration> {
  const env = webEnv();
  configPromise ??= client
    .discovery(
      new URL(env.OIDC_ISSUER),
      env.OIDC_CLIENT_ID,
      env.OIDC_CLIENT_SECRET,
      undefined,
      // Local Keycloak is plain HTTP; real deployments must use HTTPS issuers. Production builds
      // accept HTTP only with the explicit DEV/TEST-ONLY flag (local acceptance runs).
      env.OIDC_ISSUER.startsWith('http://') &&
        (env.NODE_ENV !== 'production' || env.OIDC_ALLOW_INSECURE_ISSUER === 'true')
        ? { execute: [client.allowInsecureRequests] }
        : undefined,
    )
    .catch((e: unknown) => {
      configPromise = undefined;
      throw e;
    });
  return configPromise;
}

const redirectUri = () => new URL('/auth/callback', webEnv().APP_BASE_URL).toString();

/** Starts authorization code + PKCE (S256) with state and nonce bound to a sealed cookie. */
export async function beginLogin(returnTo: string): Promise<{ url: URL; tx: AuthTransaction }> {
  const config = await oidcConfig();
  const tx: AuthTransaction = {
    state: client.randomState(),
    nonce: client.randomNonce(),
    codeVerifier: client.randomPKCECodeVerifier(),
    returnTo,
  };
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri(),
    scope: 'openid profile email',
    code_challenge: await client.calculatePKCECodeChallenge(tx.codeVerifier),
    code_challenge_method: 'S256',
    state: tx.state,
    nonce: tx.nonce,
  });
  return { url, tx };
}

function toSession(
  tokens: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers,
  previous?: Session,
): Session {
  const claims = tokens.claims();
  const sub = claims?.sub ?? previous?.sub;
  if (!sub || (!tokens.refresh_token && !previous?.refreshToken))
    throw new Error('incomplete token response');
  const name = (typeof claims?.name === 'string' && claims.name) || previous?.name || sub;
  const idToken = tokens.id_token ?? previous?.idToken;
  return {
    sub,
    name,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? previous?.refreshToken ?? '',
    accessExpiresAt: Math.floor(Date.now() / 1000) + (tokens.expires_in ?? 60),
    ...(idToken ? { idToken } : {}),
  };
}

export async function completeLogin(currentUrl: URL, tx: AuthTransaction): Promise<Session> {
  const config = await oidcConfig();
  const tokens = await client.authorizationCodeGrant(config, currentUrl, {
    pkceCodeVerifier: tx.codeVerifier,
    expectedState: tx.state,
    expectedNonce: tx.nonce,
    idTokenExpected: true,
  });
  return toSession(tokens);
}

/** Rotates tokens server-side. Returns null when the IdP session is gone (forces re-login). */
export async function refreshSession(s: Session): Promise<Session | null> {
  try {
    const tokens = await client.refreshTokenGrant(await oidcConfig(), s.refreshToken);
    return toSession(tokens, s);
  } catch {
    return null;
  }
}

export async function endSessionUrl(s: Session | null): Promise<URL> {
  const config = await oidcConfig();
  const params: Record<string, string> = {
    post_logout_redirect_uri: new URL('/signed-out', webEnv().APP_BASE_URL).toString(),
    client_id: webEnv().OIDC_CLIENT_ID,
  };
  if (s?.idToken) params.id_token_hint = s.idToken;
  return client.buildEndSessionUrl(config, params);
}
