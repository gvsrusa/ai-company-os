import { readFileSync } from 'node:fs';

/**
 * Temporal client TLS/mTLS from configuration (ADR-0035; the API and the platform worker only,
 * private pools no longer connect to Temporal, ADR-0046), shaped like the SDK's native
 * `TLSConfig` (`Connection`/`NativeConnection` `tls` option). Each of TEMPORAL_TLS_CA,
 * TEMPORAL_TLS_CERT and TEMPORAL_TLS_KEY is a PEM text or a path to a PEM file.
 * TEMPORAL_TLS=true enables TLS with the system trust store and no client certificate.
 */
export interface TemporalTls {
  serverNameOverride?: string;
  serverRootCACertificate?: Uint8Array;
  clientCertPair?: { crt: Uint8Array; key: Uint8Array };
}

const pem = (name: string, v: string): Uint8Array => {
  let text = v;
  if (!v.includes('-----BEGIN')) {
    try {
      text = readFileSync(v, 'utf8');
    } catch {
      // Never echo the value: it may be a misplaced key rather than a path.
      throw new Error(`${name} could not be read (not inline PEM, and not a readable file)`);
    }
  }
  if (!text.includes('-----BEGIN')) throw new Error(`${name} is not PEM (inline or a file path)`);
  return Buffer.from(text, 'utf8');
};

export interface TemporalTlsEnv {
  TEMPORAL_TLS?: string | undefined;
  TEMPORAL_TLS_CA?: string | undefined;
  TEMPORAL_TLS_CERT?: string | undefined;
  TEMPORAL_TLS_KEY?: string | undefined;
  TEMPORAL_TLS_SERVER_NAME?: string | undefined;
}

/** Returns null when no TLS setting is present (plain connection). Throws on bad input. */
export function temporalTlsFromEnv(env: TemporalTlsEnv): TemporalTls | null {
  const { TEMPORAL_TLS, TEMPORAL_TLS_CA, TEMPORAL_TLS_CERT, TEMPORAL_TLS_KEY } = env;
  const server = env.TEMPORAL_TLS_SERVER_NAME;
  if (
    TEMPORAL_TLS !== undefined &&
    TEMPORAL_TLS !== '' &&
    !['true', 'false'].includes(TEMPORAL_TLS)
  )
    throw new Error('TEMPORAL_TLS must be "true" or "false"');
  if (Boolean(TEMPORAL_TLS_CERT) !== Boolean(TEMPORAL_TLS_KEY))
    throw new Error('TEMPORAL_TLS_CERT and TEMPORAL_TLS_KEY must be set together');
  const any = TEMPORAL_TLS_CA || TEMPORAL_TLS_CERT || server;
  if (TEMPORAL_TLS === 'false') {
    if (any) throw new Error('TEMPORAL_TLS=false contradicts the TEMPORAL_TLS_* settings');
    return null;
  }
  if (!any && TEMPORAL_TLS !== 'true') return null;
  return {
    ...(server ? { serverNameOverride: server } : {}),
    ...(TEMPORAL_TLS_CA
      ? { serverRootCACertificate: pem('TEMPORAL_TLS_CA', TEMPORAL_TLS_CA) }
      : {}),
    ...(TEMPORAL_TLS_CERT && TEMPORAL_TLS_KEY
      ? {
          clientCertPair: {
            crt: pem('TEMPORAL_TLS_CERT', TEMPORAL_TLS_CERT),
            key: pem('TEMPORAL_TLS_KEY', TEMPORAL_TLS_KEY),
          },
        }
      : {}),
  };
}
