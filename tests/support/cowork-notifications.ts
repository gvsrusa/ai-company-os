import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import {
  CoworkNotificationPreferences,
  OneShotRoutine,
  OneShotRoutinePreview,
  PushSubscription,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { TestDatabase } from './db.js';
import type { FolderWorld } from './folder-grants.js';
import { runNativeJob } from './native-api.js';
import { nativeRelay } from './native-relay.js';
import { browser, type Browser, type PushReceiver } from './push-receiver.js';

/**
 * Cowork 19d fixtures (ADR-0247): a person's browsers subscribed through the API (then pointed
 * at the scripted push service, the only arranged write), their Cowork choices, and the real
 * relay and sender jobs.
 */
export const prefsPath = (sub: string) => `/v1/me/push-subscriptions/${sub}/cowork-preferences`;
export const actionPath = (sub: string, delivery: string) =>
  `/v1/me/push-subscriptions/${sub}/deliveries/${delivery}/action`;

export function pushRig(db: TestDatabase, push: PushReceiver, env: Record<string, string>) {
  const keys: Record<string, Browser> = {};
  const relay = () => nativeRelay(db.runtimeUrl);
  const drain = async () => {
    const r = relay();
    for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
    throw new Error('relay did not drain');
  };
  const send = (e: Record<string, string> = env) =>
    runNativeJob(db.runtimeUrl, 'send-push-deliveries', e);
  return {
    keys,
    drain,
    send,
    settle: async () => {
      await drain();
      await send();
    },
    /** One browser of `who`, subscribed for an existing kind only, at its own receiver path. */
    async device(who: ApiClient, h: Record<string, string>, name: string) {
      keys[name] = browser();
      const r = await who.post(
        '/v1/me/push-subscriptions',
        {
          endpoint: `https://push.example.test/${name}`,
          keys: keys[name].keys,
          kinds: ['approval'],
        },
        h,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const sub = PushSubscription.parse(r.body);
      await db.su.query(`SET session_replication_role = replica`);
      await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
        sub.id,
        `${push.base}/${name}`,
      ]);
      await db.su.query(`SET session_replication_role = DEFAULT`);
      return sub.id;
    },
    hits: (name: string) => push.seen.filter((s) => s.path === `/${name}`),
    deliveries: async (sub: string) =>
      (
        await db.su.query<{
          id: string;
          kind: string;
          episode: string;
          status: string;
          reason: string | null;
          attempts: number;
        }>(
          `SELECT id::text, kind, episode, status, reason, attempts FROM push_deliveries
            WHERE subscription_id = $1 ORDER BY created_at, id`,
          [sub],
        )
      ).rows,
  };
}
export type PushRig = ReturnType<typeof pushRig>;

export async function readPrefs(who: ApiClient, h: Record<string, string>, sub: string) {
  const r = await who.get(prefsPath(sub), h);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return CoworkNotificationPreferences.parse(r.body);
}

/** Saves the given classes on top of the current choices (at the current revision). */
export async function setPrefs(
  who: ApiClient,
  h: Record<string, string>,
  sub: string,
  over: Partial<Record<'turnComplete' | 'needsInput' | 'toolPermission' | 'routineEvent', boolean>>,
) {
  const cur = await readPrefs(who, h, sub);
  const r = await who.put(
    prefsPath(sub),
    {
      expectedRevision: cur.revision,
      turnComplete: cur.turnComplete,
      needsInput: cur.needsInput,
      toolPermission: cur.toolPermission,
      routineEvent: cur.routineEvent,
      ...over,
    },
    h,
  );
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return CoworkNotificationPreferences.parse(r.body);
}

/** Approves a one-shot routine through the API, moves it due and runs the real scheduler. */
export async function fireRoutine(
  w: FolderWorld,
  db: TestDatabase,
  agent: string,
  title: string,
): Promise<{ routine: OneShotRoutine; occurrence: { id: string; state: string } }> {
  const due = new Date(Date.now() + 3 * 60_000);
  const terms = {
    projectId: w.p.commerceProject,
    agentId: agent,
    title,
    instruction: 'Summarize what changed in the commerce project since yesterday.',
    localTime: due.toISOString().slice(0, 16),
    timeZone: 'UTC',
    expiresAt: new Date(due.getTime() + 60 * 60_000).toISOString(),
  };
  const base = `/v1/companies/${w.p.company}/routines`;
  const shown = OneShotRoutinePreview.parse(
    (await w.alice.post(`${base}/preview`, terms, w.h).expect(200)).body,
  );
  const r = await w.alice.post(base, { ...terms, previewBasis: shown.basis }, w.h);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const routine = OneShotRoutine.parse(r.body);
  await db.su.query('BEGIN');
  await db.su.query('SET LOCAL session_replication_role = replica');
  await db.su.query(
    `WITH r AS (UPDATE routines SET created_at = created_at - interval '5 minutes',
                     due_at = due_at - interval '5 minutes',
                     expires_at = expires_at - interval '5 minutes'
                 WHERE id = $1 RETURNING id)
     UPDATE routine_occurrences SET due_at = due_at - interval '5 minutes',
            created_at = created_at - interval '5 minutes'
      WHERE routine_id IN (SELECT id FROM r)`,
    [routine.id],
  );
  await db.su.query('COMMIT');
  const report = (await runNativeJob(db.runtimeUrl, 'fire-routines', {
    TEMPORAL_TASK_QUEUE: `notify-idle-${randomUUID()}`,
    NODE_ENV: 'test',
  })) as Record<string, unknown>;
  expect(report.failed ?? 0, JSON.stringify(report)).toBe(0);
  const occurrence = (
    await db.su.query<{ id: string; state: string }>(
      `SELECT id::text, state FROM routine_occurrences WHERE routine_id = $1`,
      [routine.id],
    )
  ).rows[0]!;
  return { routine, occurrence };
}
