import { beforeAll, describe, expect, it } from 'vitest';
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  UnsecuredJWT,
  type JWTVerifyGetKey,
} from 'jose';
import { createVerifier, TokenRejected, type TokenVerifier } from './jwt-verifier.js';

const ISS = 'http://localhost:8080/realms/aicos';
const AUD = 'aicos-api';
let verify: TokenVerifier;
type Key = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let key: Key;
let otherKey: Key;

async function token(
  over: {
    iss?: string;
    aud?: string;
    exp?: number | string;
    nbf?: number;
    sub?: string | null;
    kid?: string;
    k?: Key;
    alg?: string;
  } = {},
) {
  const jwt = new SignJWT({ name: 'Alice Alpha' })
    .setProtectedHeader({ alg: over.alg ?? 'RS256', kid: over.kid ?? 'k1' })
    .setIssuer(over.iss ?? ISS)
    .setAudience(over.aud ?? AUD)
    .setIssuedAt()
    .setExpirationTime(over.exp ?? '5m');
  if (over.sub !== null) jwt.setSubject(over.sub ?? 'subject-1');
  if (over.nbf) jwt.setNotBefore(over.nbf);
  return jwt.sign(over.k ?? key);
}

beforeAll(async () => {
  const kp = await generateKeyPair('RS256');
  key = kp.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256' };
  const keys: JWTVerifyGetKey = createLocalJWKSet({ keys: [jwk] });
  verify = createVerifier({ issuer: ISS, audience: AUD, keys });
});

const rejected = async (t: Promise<string> | string) => {
  await expect(verify(await t)).rejects.toBeInstanceOf(TokenRejected);
};

describe('JWT verification (SAD §15.2 JWT misuse)', () => {
  it('accepts a valid token and maps the principal', async () => {
    await expect(verify(await token())).resolves.toEqual({
      issuer: ISS,
      subject: 'subject-1',
      displayName: 'Alice Alpha',
    });
  });
  it('rejects wrong issuer', () => rejected(token({ iss: 'http://evil/realms/aicos' })));
  it('rejects wrong audience', () => rejected(token({ aud: 'aicos-web' })));
  it('rejects expired tokens beyond skew', () =>
    rejected(token({ exp: Math.floor(Date.now() / 1000) - 120 })));
  it('rejects not-yet-valid tokens', () =>
    rejected(token({ nbf: Math.floor(Date.now() / 1000) + 600 })));
  it('rejects tokens signed by an unknown key', () => rejected(token({ k: otherKey })));
  it('rejects unknown kid', () => rejected(token({ kid: 'nope' })));
  it('rejects alg=none', () =>
    rejected(
      new UnsecuredJWT({ sub: 's' })
        .setIssuer(ISS)
        .setAudience(AUD)
        .setIssuedAt()
        .setExpirationTime('5m')
        .encode(),
    ));
  it('rejects a tampered payload', async () => {
    const [h, , s] = (await token()).split('.');
    const forged = Buffer.from(
      JSON.stringify({ iss: ISS, aud: AUD, sub: 'admin', exp: 9999999999, iat: 1 }),
    ).toString('base64url');
    await rejected(`${h}.${forged}.${s}`);
  });
  it('rejects tokens without subject', () => rejected(token({ sub: null })));
  it('rejects garbage', () => rejected('not.a.jwt'));
  it('rejects HS256 even if the secret were known', async () => {
    const hs = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISS)
      .setAudience(AUD)
      .setSubject('s')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('x'.repeat(32)));
    await rejected(hs);
  });
});
