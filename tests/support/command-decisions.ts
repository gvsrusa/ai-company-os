import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { signEnvelope } from '@aicos/agent-runtime';
import {
  DecisionOutcome,
  SessionCommandRecord,
  SessionDecisionRequestState,
  TurnDecisions,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { RustTestApi } from './native-api.js';
import { TEST_ENVELOPE_KEY } from './env.js';

/**
 * Cowork 14e fixtures. The "backend" here calls the API exactly as a run does: with a run
 * envelope signed by the deployment key (the same token API dispatch hands the worker). Nothing
 * is inserted behind the API's back except the run's state, which the worker would set.
 */
export const digestOf = (v: unknown) =>
  `sha256:${createHash('sha256').update(JSON.stringify(v)).digest('hex')}`;

export function envelopeFor(tenantId: string, runId: string, ttl = 180) {
  return signEnvelope(
    { tenantId, runId, exp: Math.floor(Date.now() / 1000) + ttl },
    TEST_ENVELOPE_KEY,
  );
}

export function backend(api: RustTestApi, tenantId: string, runId: string, token?: string) {
  const bearer = () => `Bearer ${token ?? envelopeFor(tenantId, runId)}`;
  const base = `/v1/agent-runs/${runId}`;
  return {
    ask: (body: Record<string, unknown>) =>
      api.anon.post(`${base}/session-decisions`, body).set('Authorization', bearer()),
    status: (id: string) =>
      api.anon.get(`${base}/session-decisions/${id}`).set('Authorization', bearer()),
    use: (id: string, body: Record<string, unknown>) =>
      api.anon.post(`${base}/session-decisions/${id}/use`, body).set('Authorization', bearer()),
    command: (body: Record<string, unknown>) =>
      api.anon.post(`${base}/session-commands`, body).set('Authorization', bearer()),
    stops: () => api.anon.get(`${base}/session-command-stops`).set('Authorization', bearer()),
    receipt: (command: string, body: Record<string, unknown>) =>
      api.anon
        .post(`${base}/session-commands/${command}/receipts`, body)
        .set('Authorization', bearer()),
  };
}
export type Backend = ReturnType<typeof backend>;

export const question = (over: Record<string, unknown> = {}) => ({
  clientRequestId: randomUUID(),
  kind: 'question',
  expiresInSeconds: 600,
  prompt: 'Which market first?',
  mode: 'single',
  options: [
    { id: 'eu', label: 'Europe' },
    { id: 'us', label: 'United States' },
  ],
  ...over,
});

export const invocation = (toolRevision: string, over: Record<string, unknown> = {}) => {
  const args = { taskId: randomUUID() };
  return {
    clientRequestId: randomUUID(),
    kind: 'invocation',
    expiresInSeconds: 600,
    toolSeq: 3,
    tool: 'task_details',
    argumentsRedacted: args,
    argumentsDigest: digestOf(args),
    toolRevision,
    destination: 'This project’s tasks',
    scope: 'Read one task',
    consequences: {
      allow: 'The employee reads the task.',
      deny: 'The employee continues without it.',
    },
    ...over,
  };
};

export async function ask(b: Backend, body: Record<string, unknown>) {
  const r = await b.ask(body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return SessionDecisionRequestState.parse(r.body);
}

export async function registerCommand(b: Backend, over: Record<string, unknown> = {}) {
  const r = await b.command({
    clientRequestId: randomUUID(),
    instanceId: `pid-${Math.floor(Math.random() * 1e6)}`,
    generation: 1,
    name: 'pnpm test',
    stopSupported: true,
    ...over,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return SessionCommandRecord.parse(r.body);
}

export const turnPath = (sid: string, tid: string) => `/v1/cowork-sessions/${sid}/turns/${tid}`;

export async function readDecisions(
  who: ApiClient,
  h: Record<string, string>,
  sid: string,
  tid: string,
) {
  const r = await who.get(`${turnPath(sid, tid)}/decisions`, h);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return TurnDecisions.parse(r.body);
}

export const outcome = (body: unknown) => DecisionOutcome.parse(body);
