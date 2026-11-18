import { chunk, seal, sealKey, unseal } from './seal';
import { webEnv } from './env';

/** Server-held session (ADR-0016). Never serialized to client components. */
export interface Session {
  sub: string;
  name: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch seconds when the access token expires. */
  accessExpiresAt: number;
  idToken?: string;
}

/** Minimal surface shared by next/headers cookies() and NextRequest/NextResponse cookies. */
export interface CookieJar {
  get(name: string): { value: string } | undefined;
  set(name: string, value: string, options: CookieOptions): unknown;
  delete(name: string): unknown;
}

export interface CookieOptions {
  httpOnly: boolean;
  sameSite: 'lax';
  secure: boolean;
  path: string;
  maxAge: number;
}

const secureCookies = () => webEnv().APP_BASE_URL.startsWith('https://');
/** `__Host-` (Secure, Path=/, no Domain) blocks cookie tossing from sibling subdomains. */
const cookieName = (base: string) => (secureCookies() ? `__Host-${base}` : base);
export const sessionCookie = () => cookieName('aicos_session');
export const txCookie = () => cookieName('aicos_auth_tx');
const MAX_CHUNKS = 6;
const SESSION_TTL_SECONDS = 10 * 60 * 60; // matches the IdP's SSO max lifespan (10h)

const key = () => sealKey(webEnv().SESSION_SECRET);
export const cookieOptions = (maxAge: number): CookieOptions => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: secureCookies(),
  path: '/',
  maxAge,
});

export async function readSession(jar: Pick<CookieJar, 'get'>): Promise<Session | null> {
  let sealed = '';
  for (let i = 0; i < MAX_CHUNKS; i++) {
    const part = jar.get(`${sessionCookie()}.${i}`)?.value;
    if (!part) break;
    sealed += part;
  }
  if (!sealed) return null;
  const p = await unseal(sealed, key());
  if (
    !p ||
    typeof p.sub !== 'string' ||
    typeof p.accessToken !== 'string' ||
    typeof p.refreshToken !== 'string' ||
    typeof p.accessExpiresAt !== 'number'
  ) {
    return null;
  }
  return {
    sub: p.sub,
    name: typeof p.name === 'string' ? p.name : p.sub,
    accessToken: p.accessToken,
    refreshToken: p.refreshToken,
    accessExpiresAt: p.accessExpiresAt,
    ...(typeof p.idToken === 'string' ? { idToken: p.idToken } : {}),
  };
}

export async function writeSession(jar: CookieJar, s: Session): Promise<void> {
  const parts = chunk(await seal({ ...s }, key(), SESSION_TTL_SECONDS));
  if (parts.length > MAX_CHUNKS) throw new Error('session too large');
  parts.forEach((p, i) =>
    jar.set(`${sessionCookie()}.${i}`, p, cookieOptions(SESSION_TTL_SECONDS)),
  );
  // Unconditional: a fresh response jar cannot see the browser's existing chunks, and a stale
  // trailing chunk would corrupt the next read (code review finding 3).
  for (let i = parts.length; i < MAX_CHUNKS; i++) jar.delete(`${sessionCookie()}.${i}`);
}

export function clearSession(jar: CookieJar): void {
  for (let i = 0; i < MAX_CHUNKS; i++) jar.delete(`${sessionCookie()}.${i}`);
}

export interface AuthTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
}

export async function writeTx(jar: CookieJar, tx: AuthTransaction): Promise<void> {
  jar.set(txCookie(), await seal({ ...tx }, key(), 600), cookieOptions(600));
}

export async function readTx(jar: Pick<CookieJar, 'get'>): Promise<AuthTransaction | null> {
  const v = jar.get(txCookie())?.value;
  if (!v) return null;
  const p = await unseal(v, key());
  if (
    !p ||
    typeof p.state !== 'string' ||
    typeof p.nonce !== 'string' ||
    typeof p.codeVerifier !== 'string' ||
    typeof p.returnTo !== 'string'
  )
    return null;
  return {
    state: p.state,
    nonce: p.nonce,
    codeVerifier: p.codeVerifier,
    returnTo: safeReturnTo(p.returnTo),
  };
}

/** Only same-origin absolute paths; blocks open redirects like //evil.com or /\evil.com. */
export function safeReturnTo(value: string | null | undefined): string {
  if (
    !value ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.startsWith('/\\') ||
    /[\r\n]/.test(value)
  )
    return '/';
  return value;
}
