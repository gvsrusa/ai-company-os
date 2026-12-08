import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import {
  CliInventoryReport,
  WorkerInstallationChallenge,
  WorkerInstallationCredential,
  WorkerInstallationEnrolled,
} from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '../../packages/domain/src/pools.js';
import type { RustTestApi } from './native-api.js';

/**
 * ADR-0195/0220: a private worker installation as the worker binary drives it (enrollment with
 * the pool token and its own Ed25519 key, proof of possession for each short-lived credential,
 * heartbeats) and its CLI inventory reports. Everything goes through the real HTTPS endpoints.
 */
export const VERSION = PRIVATE_WORKER_REQUIRED;
export const POOL_ENV = {
  POOL_HEARTBEAT_LIMIT_PER_MIN: '5000',
  POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000',
};

export interface Machine {
  id: string;
  key: KeyObject;
  publicKey: string;
}

export function machines(api: RustTestApi) {
  const post = (path: string, body?: object) => {
    const r = request(api.server).post(path);
    return body === undefined ? r : r.send(body);
  };
  const newKey = () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return { key: privateKey, publicKey: publicKey.export({ format: 'jwk' }).x as string };
  };
  const enroll = (poolToken: string, publicKey: string) =>
    post('/v1/worker-pools/installations', { publicKey, version: VERSION }).set(
      'Authorization',
      `Bearer ${poolToken}`,
    );
  async function install(poolToken: string): Promise<Machine> {
    const k = newKey();
    const r = await enroll(poolToken, k.publicKey);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { id: WorkerInstallationEnrolled.parse(r.body).installationId, ...k };
  }
  async function credential(m: Machine) {
    const c = await post(`/v1/worker-pools/installations/${m.id}/challenge`);
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const { challenge } = WorkerInstallationChallenge.parse(c.body);
    const msg = Buffer.from(`aicos-installation-credential/v1\n${m.id}\n${challenge}`);
    const r = await post(`/v1/worker-pools/installations/${m.id}/credentials`, {
      challenge,
      signature: sign(null, msg, m.key).toString('base64url'),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return WorkerInstallationCredential.parse(r.body).token;
  }
  const heartbeat = (bearer: string) =>
    post('/v1/worker-pools/heartbeat', { version: VERSION }).set(
      'Authorization',
      `Bearer ${bearer}`,
    );
  /** POST one inventory report for `installationId` with `bearer` (raw body, not validated). */
  const report = (bearer: string | null, installationId: string, body: object) => {
    const r = post(`/v1/worker-pools/installations/${installationId}/cli-inventory`, body);
    return bearer === null ? r : r.set('Authorization', `Bearer ${bearer}`);
  };
  return { post, newKey, enroll, install, credential, heartbeat, report };
}

const SHA = (c: string) => `sha256:${c.repeat(64)}`;
export const sha = SHA;

type Obs = CliInventoryReport['observations'][number];
const base: Record<string, Obs> = {
  claude_code: {
    probe: 'claude_code',
    status: 'missing',
    version: null,
    executableSha256: null,
    failure: null,
  },
  codex: {
    probe: 'codex',
    status: 'detected',
    version: '0.172.0',
    executableSha256: SHA('a'),
    failure: null,
  },
  gemini_cli: {
    probe: 'gemini_cli',
    status: 'failed',
    version: null,
    executableSha256: SHA('c'),
    failure: 'unrecognizedOutput',
  },
  hermes: {
    probe: 'hermes',
    status: 'unsupportedProbe',
    version: null,
    executableSha256: null,
    failure: null,
  },
  openclaw: {
    probe: 'openclaw',
    status: 'unsupportedProbe',
    version: null,
    executableSha256: null,
    failure: null,
  },
};

let sequence = Date.now();
/** A valid report (checked against the contract): every catalog entry, with overrides. */
export function inventoryReport(
  overrides: Partial<Record<keyof typeof base, Partial<Obs>>> = {},
  envelope: Partial<CliInventoryReport> = {},
): CliInventoryReport {
  sequence += 1;
  return CliInventoryReport.parse({
    reportId: randomUUID(),
    sequence,
    observedAt: new Date().toISOString(),
    expiresInSeconds: 1800,
    observations: Object.entries(base).map(([k, o]) => ({ ...o, ...overrides[k] })),
    ...envelope,
  });
}
