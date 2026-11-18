import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { temporalTlsFromEnv } from './temporal-tls.js';

const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

describe('Temporal TLS configuration (ADR-0035)', () => {
  it('is off without settings and on with TEMPORAL_TLS=true', () => {
    expect(temporalTlsFromEnv({})).toBeNull();
    expect(temporalTlsFromEnv({ TEMPORAL_TLS: 'false' })).toBeNull();
    expect(temporalTlsFromEnv({ TEMPORAL_TLS: 'true' })).toEqual({});
  });
  it('reads inline PEM or a file path, and an SNI override', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tls-'));
    const keyFile = path.join(dir, 'key.pem');
    writeFileSync(keyFile, PEM.replaceAll('CERTIFICATE', 'PRIVATE KEY'));
    const t = temporalTlsFromEnv({
      TEMPORAL_TLS_CA: PEM,
      TEMPORAL_TLS_CERT: PEM,
      TEMPORAL_TLS_KEY: keyFile,
      TEMPORAL_TLS_SERVER_NAME: 'temporal.internal',
    });
    expect(t?.serverNameOverride).toBe('temporal.internal');
    expect(Buffer.from(t!.serverRootCACertificate!).toString()).toBe(PEM);
    expect(Buffer.from(t!.clientCertPair!.key).toString()).toContain('PRIVATE KEY');
  });
  it('refuses half a client pair, contradictions and non-PEM', () => {
    expect(() => temporalTlsFromEnv({ TEMPORAL_TLS_CERT: PEM })).toThrow(/together/);
    expect(() => temporalTlsFromEnv({ TEMPORAL_TLS: 'false', TEMPORAL_TLS_CA: PEM })).toThrow();
    expect(() => temporalTlsFromEnv({ TEMPORAL_TLS: 'yes' })).toThrow();
    const dir = mkdtempSync(path.join(tmpdir(), 'tls-'));
    writeFileSync(path.join(dir, 'x'), 'not pem');
    expect(() => temporalTlsFromEnv({ TEMPORAL_TLS_CA: path.join(dir, 'x') })).toThrow(/PEM/);
  });
  it('reports an unreadable path by variable name only, never its value', () => {
    const secretish = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-not-a-path';
    let message = '';
    try {
      temporalTlsFromEnv({ TEMPORAL_TLS_CERT: secretish, TEMPORAL_TLS_KEY: secretish });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/TEMPORAL_TLS_CERT could not be read/);
    expect(message).not.toContain(secretish);
  });
});
