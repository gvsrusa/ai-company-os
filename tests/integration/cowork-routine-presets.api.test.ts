import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RecurringRoutine,
  RoutinePresetList,
  RoutineRunNowResult,
  type RoutineDraftTerms,
} from '@aicos/contracts';
import { presetWorld, type PresetWorld } from '../support/routine-presets.js';

/**
 * Cowork 19c (ADR-0231 addendum 2): routines of a conversation from presets or selected history,
 * the per-conversation ledger, and Run now. Real PostgreSQL (RLS as app_runtime), Keycloak tokens
 * and the real `aicos-api fire-routines` job; no worker listens, so fired runs stay queued.
 */
let w: PresetWorld;
let thread: string;
const soon = () => {
  const d = new Date(Date.now() + 2 * 60_000);
  return { presetId: 'hourly' as const, presetRevision: 1 as const, minute: d.getUTCMinutes() };
};
const ifm = (r: { version: number }) => ({ ...w.h, 'If-Match': `"${r.version}"` });
const occurrences = (routine: string) =>
  w.q<{ origin: string; state: string; request_key: string | null; due_at: Date }>(
    `SELECT origin, state, request_key, due_at FROM routine_occurrences
      WHERE routine_id = $1 ORDER BY created_at`,
    [routine],
  );

beforeAll(async () => {
  w = await presetWorld('routine-presets');
  thread = await w.conversation(w.ids.alice!);
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 19c: presets and drafts', () => {
  it('lists the preset catalog at revision 1', async () => {
    const list = RoutinePresetList.parse(
      (await w.carol.get(`/v1/companies/${w.p.company}/routine-presets`, w.h).expect(200)).body,
    );
    expect(list.revision).toBe(1);
    expect(list.items.map((p) => p.id)).toEqual([
      'hourly',
      'daily',
      'weekdays',
      'weekly',
      'custom',
    ]);
  });

  it('previews a preset as the cron schedule 19b would approve, with its provenance', async () => {
    const shown = await w.dpreview(w.alice, thread, {
      preset: { presetId: 'weekdays', presetRevision: 1, time: '07:30' },
      timeZone: 'Europe/Berlin',
    });
    expect(shown.source).toMatchObject({
      kind: 'preset',
      preset: { id: 'weekdays', expression: '30 7 * * 1-5' },
      messages: null,
    });
    expect(shown.conversation.id).toBe(thread);
    expect(shown.instructionSeeded).toBe(false);
    for (const i of shown.schedule.upcoming) expect(i.localTime.endsWith('T07:30')).toBe(true);
  });

  it('drafts from selected history: redacted text seeds the instruction, only references are kept', async () => {
    const body = 'Every morning list the failed checkouts. The API key is sk-live-123.';
    const m = await w.say(thread, 1, w.ids.alice!, body);
    const secret = 'sk-live-123';
    const start = body.indexOf(secret);
    const over: Partial<RoutineDraftTerms> = {
      title: 'Checkout digest',
      history: {
        messages: [{ messageId: m, redactions: [{ start, end: start + secret.length }] }],
      },
    };
    const t = w.dterms(over);
    delete t.instruction;
    const shown = await w.dpreview(w.alice, thread, { ...t, instruction: undefined });
    expect(shown.instructionSeeded).toBe(true);
    expect(shown.terms.instruction).toContain('failed checkouts');
    expect(shown.terms.instruction).not.toContain(secret);
    expect(shown.source.messages).toHaveLength(1);
    const r = await w.alice.post(
      `/v1/cowork-sessions/${thread}/routine-drafts`,
      { ...t, previewBasis: shown.basis },
      { ...w.h, 'Idempotency-Key': randomUUID() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const routine = RecurringRoutine.parse(r.body);
    const [row] = await w.q<{ source_kind: string; source_messages: unknown; session_id: string }>(
      `SELECT source_kind, source_messages, session_id::text FROM routines WHERE id = $1`,
      [routine.id],
    );
    expect(row).toMatchObject({ source_kind: 'history', session_id: thread });
    expect(JSON.stringify(row!.source_messages)).not.toContain('failed checkouts');
    expect(JSON.stringify(row!.source_messages)).toContain(m);
  });

  it('refuses an approval whose terms differ from the preview (412) and replays its key', async () => {
    const t = w.dterms({ title: 'Stale check' });
    const shown = await w.dpreview(w.alice, thread, t);
    const stale = await w.alice
      .post(
        `/v1/cowork-sessions/${thread}/routine-drafts`,
        { ...t, timeZone: 'Asia/Tokyo', previewBasis: shown.basis },
        { ...w.h, 'Idempotency-Key': randomUUID() },
      )
      .expect(412);
    expect(stale.body.code).toBe('routine_preview_stale');
    const key = randomUUID();
    const send = (body: object) =>
      w.alice.post(`/v1/cowork-sessions/${thread}/routine-drafts`, body, {
        ...w.h,
        'Idempotency-Key': key,
      });
    const first = await send({ ...t, previewBasis: shown.basis }).expect(201);
    const again = await send({ ...t, previewBasis: shown.basis });
    expect(again.body.id).toBe(first.body.id);
    const reuse = await send({ ...t, title: 'Other', previewBasis: shown.basis }).expect(422);
    expect(reuse.body.code).toBe('idempotency_key_reuse');
  });
});

describe('Cowork 19c: many routines on one conversation, and Run now', () => {
  let a: RecurringRoutine;
  let b: RecurringRoutine;

  beforeAll(async () => {
    const own = await w.conversation(w.ids.alice!);
    a = await w.dapprove(w.alice, own, { title: 'Routine A', preset: soon() });
    b = await w.dapprove(w.alice, own, { title: 'Routine B', preset: soon() });
    thread = own;
  });

  it('lists each routine with its own terms, next trigger and bound', async () => {
    const list = await w.routinesOf(w.alice, thread);
    expect(list.session.id).toBe(thread);
    expect(list.items.map((i) => i.routine.id).sort()).toEqual([a.id, b.id].sort());
    for (const i of list.items) {
      expect(i.routine.next).not.toBeNull();
      expect(i.canRunNow).toBe(true);
      expect(i.source?.kind).toBe('preset');
    }
  });

  it('pausing one routine leaves the other enabled', async () => {
    const paused = RecurringRoutine.parse(
      (await w.alice.post(`/v1/recurring-routines/${b.id}/pause`, {}, ifm(b)).expect(200)).body,
    );
    expect(paused.authority).toBe('paused');
    expect((await w.rread(w.alice, a.id)).authority).toBe('enabled');
    const list = await w.routinesOf(w.alice, thread);
    expect(list.items.find((i) => i.routine.id === b.id)?.canRunNow).toBe(false);
    const r = await w.runNow(w.alice, b.id, paused.revision).expect(409);
    expect(r.body.code).toBe('routine_authority_conflict');
    expect(await occurrences(b.id)).toHaveLength(1); // only the scheduled one
  });

  it('runs now without moving the next trigger; the same key replays, another body is refused', async () => {
    const before = (await w.rread(w.alice, a.id)).next;
    const key = randomUUID();
    const res = await w.runNow(w.alice, a.id, a.revision, key).expect(201);
    const done = RoutineRunNowResult.parse(res.body);
    expect(done.replayed).toBe(false);
    expect(done.occurrence).toMatchObject({ origin: 'manual', state: 'fired', late: false });
    expect(done.occurrence.requestedBy).toBe(w.ids.alice);
    expect(done.occurrence.taskId).not.toBeNull();
    expect(done.next).toEqual(before);
    // A retry after the dispatch answered (a restart, a lost response) is the same request.
    const again = RoutineRunNowResult.parse(
      (await w.runNow(w.alice, a.id, a.revision, key).expect(200)).body,
    );
    expect(again).toMatchObject({ replayed: true, occurrence: { id: done.occurrence.id } });
    const reuse = await w.runNow(w.alice, a.id, a.revision + 1, key).expect(422);
    expect(reuse.body.code).toBe('idempotency_key_reuse');
    const manual = (await occurrences(a.id)).filter((o) => o.origin === 'manual');
    expect(manual).toHaveLength(1);
    expect((await w.rread(w.alice, a.id)).next).toEqual(before);
  });

  it('refuses a stale revision with 412 and records nothing', async () => {
    const before = (await occurrences(a.id)).length;
    const r = await w.runNow(w.alice, a.id, a.revision + 5).expect(412);
    expect(r.body.code).toBe('routine_terms_changed');
    expect(await occurrences(a.id)).toHaveLength(before);
  });

  it('a manual run racing a scheduled tick: each decided once, spend within the bound', async () => {
    await w.rshift(a.id, 3);
    const [manual] = await Promise.all([w.runNow(w.alice, a.id, a.revision), w.fire()]);
    expect(manual.status).toBe(201);
    const rows = await occurrences(a.id);
    expect(rows.filter((o) => o.origin === 'manual')).toHaveLength(2);
    const scheduled = (state: string) =>
      rows.filter((o) => o.origin === 'scheduled' && o.state === state);
    expect(scheduled('fired')).toHaveLength(1); // the due instant, once
    expect(scheduled('scheduled')).toHaveLength(1); // the next trigger
    const [spent] = await w.q<{ reserved: string }>(
      `SELECT coalesce(sum(s.reserved_micros), 0)::text AS reserved
         FROM routine_occurrences o
         JOIN admission_requests q ON q.run_id = o.run_id
         JOIN admission_reservations s ON s.request_id = q.id AND s.resource_kind = 'spend'
        WHERE o.routine_id = $1`,
      [a.id],
    );
    expect(Number(spent!.reserved)).toBeLessThanOrEqual(a.terms.cumulativeCapMicros);
  });

  it('the ledger labels origins, pages newest first and refuses a foreign cursor', async () => {
    const first = await w.ledger(w.carol, a.id, '?limit=1');
    expect(first.items).toHaveLength(1);
    expect(first.olderCursor).not.toBeNull();
    const rest = await w.ledger(w.carol, a.id, `?limit=50&before=${first.olderCursor}`);
    const all = [...first.items, ...rest.items];
    expect(new Set(all.map((o) => o.origin))).toEqual(new Set(['manual', 'scheduled']));
    expect(all.map((o) => o.id)).not.toContain(undefined);
    const bad = await w.carol
      .get(`/v1/recurring-routines/${a.id}/occurrences?before=${randomUUID()}`, w.h)
      .expect(400);
    expect(bad.body.code).toBe('invalid_cursor');
  });
});
