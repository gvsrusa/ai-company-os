import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import {
  CoworkSessionCreated,
  DisclosurePreview,
  FolderReadLease,
  FolderReadResult,
  ForkPreview,
  SessionAppended,
  SessionLineage,
  TurnCreated,
  TurnPreview,
  type TurnPinInput,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { TestDatabase } from './db.js';
import type { RustTestApi } from './native-api.js';
import { queueWorld, type QueueWorld } from './draft-queue.js';
import { createPool, enrollInstallation, grantPath, installationCalls } from './folder-grants.js';

/** The API options lineage tests need: real worker pools, for file pins on a granted folder. */
export const LINEAGE_API_ENV = {
  WORKER_POOLS_ENABLED: 'true',
  FOLDER_PREVIEW_DELIVERY: 'api-relay',
  POOL_HEARTBEAT_LIMIT_PER_MIN: '5000',
  POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000',
};

/**
 * Cowork 14f (ADR-0244) fixtures, on the 14d world (tests/support/draft-queue.ts): alice (owner),
 * dave (member) and carol (auditor) of one tenant, bob of another; session A (analytics, shared
 * with dave and carol), B (commerce) and C (analytics, shared with dave). A real enrolled
 * installation lists a folder granted to analytics, so a turn can pin `notes.txt`.
 */
export interface LineageWorld extends QueueWorld {
  handle: string;
  pin: TurnPinInput;
  /** Appends one message as `who` and returns its id. */
  say: (who: ApiClient, sid: string, body: string, refs?: object[]) => Promise<string>;
  /** Starts a governed turn in `sid` as alice with these pins; returns its message, turn and run. */
  pinnedTurn: (
    sid: string,
    task: string,
    pins: TurnPinInput[],
  ) => Promise<{ message: string; turn: string; run: string }>;
  session: (who: ApiClient, project: string, title: string) => Promise<string>;
  forkPreview: (who: ApiClient, sid: string, messageId: string) => ReturnType<ApiClient['post']>;
  reviewFork: (who: ApiClient, sid: string, messageId: string) => Promise<ForkPreview>;
  fork: (
    who: ApiClient,
    sid: string,
    v: ForkPreview,
    extra?: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  discPreview: (
    who: ApiClient,
    sid: string,
    body: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  reviewDisclosure: (
    who: ApiClient,
    sid: string,
    messageId: string,
    excerpt: string,
    dest: string,
  ) => Promise<DisclosurePreview>;
  disclose: (
    who: ApiClient,
    sid: string,
    v: DisclosurePreview,
    excerpt: string,
    extra?: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  lineage: (who: ApiClient, sid: string) => Promise<SessionLineage>;
  grant: (
    who: ApiClient,
    sid: string,
    turn: string,
    body?: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  asAgent: (
    run: string,
    body: Record<string, unknown>,
    token?: string,
  ) => ReturnType<ApiClient['post']>;
  revokeGrant: () => Promise<void>;
}

export async function lineageWorld(
  api: RustTestApi,
  db: TestDatabase,
  slug: string,
): Promise<LineageWorld> {
  const w = await queueWorld(api, db, slug);
  const session = async (who: ApiClient, project: string, title: string) =>
    CoworkSessionCreated.parse(
      (
        await who
          .post(
            `/v1/projects/${project}/cowork-sessions`,
            { title, clientSessionId: randomUUID() },
            w.h,
          )
          .expect(201)
      ).body,
    ).session.id;
  w.ids.c = await session(w.alice, w.p.analyticsProject, 'Launch notes');
  await w.alice
    .put(
      `/v1/cowork-sessions/${w.ids.c}/participants/${w.ids.dave}`,
      { canManage: false },
      { ...w.h, 'If-Match': '"0"' },
    )
    .expect(200);
  // A real listing of a granted folder, for file pins.
  const handle = randomUUID();
  const pool = await createPool(w, 'folders');
  const inst = await enrollInstallation(api, pool.token);
  await installationCalls(api, inst.token, inst.id).register(handle).expect(201);
  await w.alice
    .put(grantPath(w.p.analyticsProject, handle), { access: 'read' }, { ...w.h, 'If-Match': '"0"' })
    .expect(200);
  const m = await w.alice
    .post(`${grantPath(w.p.analyticsProject, handle)}/reads`, { kind: 'manifest' }, w.h)
    .expect(202);
  const lease = FolderReadLease.parse(
    (await installationCalls(api, inst.token, inst.id).lease().expect(200)).body,
  );
  await installationCalls(api, inst.token, inst.id)
    .result(lease.readId, lease.leaseId, {
      directory: '',
      truncated: false,
      entries: [{ name: 'notes.txt', kind: 'file', sizeBytes: 12 }],
    })
    .expect(204);
  const listing = FolderReadResult.parse(
    (await w.alice.get(`/v1/folder-reads/${m.body.id}`, w.h).expect(200)).body,
  );
  const pin = {
    rootHandle: handle,
    manifestId: listing.manifest!.id,
    entryId: listing.manifest!.entries.find((e) => e.name === 'notes.txt')!.id,
  };
  const say = async (who: ApiClient, sid: string, body: string, refs: object[] = []) => {
    const rev = (await who.get(`/v1/cowork-sessions/${sid}`, w.h).expect(200)).body.session
      .revision as number;
    const r = await who.post(
      `/v1/cowork-sessions/${sid}/messages`,
      { clientMessageId: randomUUID(), expectedRevision: rev, body, references: refs },
      w.h,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return SessionAppended.parse(r.body).message.id;
  };
  const pinnedTurn = async (sid: string, task: string, pins: TurnPinInput[]) => {
    const command = { name: 'run' as const, taskId: task, agentId: w.agent };
    const p = await w.alice.post(
      `/v1/cowork-sessions/${sid}/turns/preview`,
      { command, pins },
      w.h,
    );
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const v = TurnPreview.parse(p.body);
    const r = await w.alice.post(
      `/v1/cowork-sessions/${sid}/turns`,
      {
        clientSendId: randomUUID(),
        expectedRevision: v.sessionRevision,
        body: 'Summarize notes.txt for me.',
        command,
        pins,
        effectDigest: v.effectDigest,
      },
      w.h,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const t = TurnCreated.parse(r.body).turn;
    return { message: t.messageId, turn: t.id, run: t.runId };
  };
  const forkPreview = (who: ApiClient, sid: string, messageId: string) =>
    who.post(`/v1/cowork-sessions/${sid}/forks/preview`, { messageId }, w.h);
  const discPreview = (who: ApiClient, sid: string, body: Record<string, unknown>) =>
    who.post(`/v1/cowork-sessions/${sid}/disclosures/preview`, body, w.h);
  return {
    ...w,
    handle,
    pin,
    say,
    pinnedTurn,
    session,
    forkPreview,
    reviewFork: async (who, sid, messageId) => {
      const r = await forkPreview(who, sid, messageId);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return ForkPreview.parse(r.body);
    },
    fork: (who, sid, v, extra = {}) =>
      who.post(
        `/v1/cowork-sessions/${sid}/forks`,
        {
          clientRequestId: randomUUID(),
          messageId: v.parent.messageId,
          messageSequence: v.parent.sequence,
          prefixDigest: v.prefixDigest,
          reviewDigest: v.reviewDigest,
          title: v.suggestedTitle,
          ...extra,
        },
        w.h,
      ),
    discPreview,
    reviewDisclosure: async (who, sid, messageId, excerpt, dest) => {
      const r = await discPreview(who, sid, {
        messageId,
        excerpt,
        destination: { kind: 'session', sessionId: dest },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return DisclosurePreview.parse(r.body);
    },
    disclose: (who, sid, v, excerpt, extra = {}) =>
      who.post(
        `/v1/cowork-sessions/${sid}/disclosures`,
        {
          clientRequestId: randomUUID(),
          messageId: v.source.messageId,
          excerpt,
          destination: { kind: 'session', sessionId: v.destination.sessionId },
          recipientRevision: v.destination.recipientRevision,
          expiresAt: v.expiresAt,
          reviewDigest: v.reviewDigest,
          ...extra,
        },
        w.h,
      ),
    lineage: async (who, sid) => {
      const r = await who.get(`/v1/cowork-sessions/${sid}/lineage`, w.h);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return SessionLineage.parse(r.body);
    },
    grant: (who, sid, turn, body) =>
      who.post(
        `/v1/cowork-sessions/${sid}/turns/${turn}/session-allowance`,
        body ?? { maxSessions: 2, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        w.h,
      ),
    asAgent: (run, body, token) =>
      w.api.anon
        .post(`/v1/agent-runs/${run}/cowork-sessions`, body)
        .set('Authorization', `Bearer ${token ?? w.envelope(run)}`),
    revokeGrant: async () => {
      await w.alice
        .delete(grantPath(w.p.analyticsProject, handle), { ...w.h, 'If-Match': '"1"' })
        .expect(200);
    },
  };
}
