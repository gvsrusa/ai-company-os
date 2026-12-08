import { generateKeyPairSync, sign } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import {
  InvitationCreated,
  WorkerInstallationChallenge,
  WorkerInstallationCredential,
  WorkerInstallationEnrolled,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '../../packages/domain/src/pools.js';
import type { RustTestApi } from './native-api.js';
import { createTenant, type ApiClient } from './api.js';
import { seedPortfolio, type Portfolio } from './catalog.js';

/**
 * ADR-0219 test fixture: a tenant with an owner, member and auditor, an owner of another tenant,
 * the seeded portfolio, and real enrolled installations that talk to the real API over HTTP.
 */
export interface FolderWorld {
  api: RustTestApi;
  alice: ApiClient; // owner
  dave: ApiClient; // member
  carol: ApiClient; // auditor
  bob: ApiClient; // owner of another tenant
  tenant: string;
  h: Record<string, string>;
  bh: Record<string, string>;
  p: Portfolio;
}

export async function folderWorld(api: RustTestApi, slug: string): Promise<FolderWorld> {
  const alice = await api.as('alice@alpha.test');
  const dave = await api.as('dave@alpha.test');
  const carol = await api.as('carol@alpha.test');
  const bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, slug);
  const bh = { 'X-Tenant-Id': await createTenant(bob, `${slug}-other`) };
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  const p = await seedPortfolio(alice, tenant);
  return { api, alice, dave, carol, bob, tenant, h: { 'X-Tenant-Id': tenant }, bh, p };
}

export async function createPool(w: FolderWorld, name: string, company = w.p.company) {
  const issued = WorkerPoolIssued.parse(
    (await w.alice.post(`/v1/companies/${company}/worker-pools`, { name }, w.h).expect(201)).body,
  );
  return { id: issued.id, token: issued.token ?? '' };
}

/** Enroll a fresh Ed25519 key with the pool token and fetch its short-lived credential. */
export async function enrollInstallation(api: RustTestApi, poolToken: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x as string;
  const post = (path: string) => request(api.server).post(path);
  const e = await post('/v1/worker-pools/installations')
    .set('Authorization', `Bearer ${poolToken}`)
    .send({ publicKey: x, version: PRIVATE_WORKER_REQUIRED });
  expect(e.status, JSON.stringify(e.body)).toBe(200);
  const id = WorkerInstallationEnrolled.parse(e.body).installationId;
  const c = await post(`/v1/worker-pools/installations/${id}/challenge`).expect(200);
  const { challenge } = WorkerInstallationChallenge.parse(c.body);
  const message = Buffer.from(`aicos-installation-credential/v1\n${id}\n${challenge}`);
  const t = await post(`/v1/worker-pools/installations/${id}/credentials`).send({
    challenge,
    signature: sign(null, message, privateKey).toString('base64url'),
  });
  expect(t.status, JSON.stringify(t.body)).toBe(200);
  const token = WorkerInstallationCredential.parse(t.body).token;
  // Online: the pool heartbeat with the installation's own credential.
  await post('/v1/worker-pools/heartbeat')
    .set('Authorization', `Bearer ${token}`)
    .send({ version: PRIVATE_WORKER_REQUIRED })
    .expect(200);
  return { id, token };
}

/** The installation transport, with one bearer, against one installation path. */
export function installationCalls(api: RustTestApi, bearer: string, installationId: string) {
  const base = `/v1/worker-pools/installations/${installationId}`;
  const send = (method: 'put' | 'post', path: string, body: object) => {
    const r = request(api.server);
    return (method === 'put' ? r.put(base + path) : r.post(base + path))
      .set('Authorization', `Bearer ${bearer}`)
      .send(body);
  };
  return {
    register: (handle: string, generation = 1, label = 'Customer docs') =>
      send('put', `/folder-roots/${handle}`, { generation, label }),
    lease: () => send('post', '/folder-reads/lease', { waitSeconds: 0 }),
    renew: (read: string, leaseId: string) =>
      send('post', `/folder-reads/${read}/renew`, { leaseId }),
    result: (read: string, leaseId: string, result: object) =>
      send('post', `/folder-reads/${read}/result`, { leaseId, result }),
    fail: (read: string, leaseId: string, outcome: string, reason = 'No.') =>
      send('post', `/folder-reads/${read}/fail`, { leaseId, outcome, reason }),
  };
}

export const grantPath = (project: string, handle: string) =>
  `/v1/projects/${project}/folder-grants/${handle}`;
