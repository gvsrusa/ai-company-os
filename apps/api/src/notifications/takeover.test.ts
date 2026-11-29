import { describe, expect, it } from 'vitest';
import { isSafeAppPath, queueLinkPath, WorkQueueItem, WorkQueueLink } from '@aicos/contracts';
import { payloadFor, queueKindOf, takeoverOf } from './push.sender.js';

const t = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const s = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const task = '0b3458fd-f972-435a-b84a-9a83876b2bc1';
const x = '3fe53c59-8d75-44af-802d-664608943b0b';

describe('suspension takeover deliveries (ADR-0104)', () => {
  it('parse back the suspension and the task episode they hand over', () => {
    expect(takeoverOf(`takeover:${s}:task:${task}:${x}`)).toEqual({
      suspensionId: s,
      taskEpisode: `task:${task}:${x}`,
    });
    expect(takeoverOf(`takeover:${s}:task:${task}:v3`)).toEqual({
      suspensionId: s,
      taskEpisode: `task:${task}:v3`,
    });
    for (const other of [
      `task:${task}:${x}`,
      `run_intent:${x}`,
      `takeover:not-a-uuid:task:${task}:${x}`,
      `takeover:${s}:deployment:${task}`,
      `takeover:${s}:`,
    ])
      expect(takeoverOf(other)).toBeNull();
  });

  it('stay under their own opt-in kind and read as a takeover on the lock screen', () => {
    expect(queueKindOf('failed_run', `takeover:${s}:task:${task}:${x}`)).toBe('failed_run');
    expect(queueKindOf('blocked_task', `takeover:${s}:task:${task}:${x}`)).toBe('blocked_task');
    const item = WorkQueueItem.parse({
      kind: 'blocked_task',
      approvalKind: null,
      record: { type: 'task', id: task, title: 'Secret title' },
      detail: 'Blocked: secret reason.',
      company: { id: s, name: 'Acme Robotics' },
      project: null,
      actor: { type: 'role', role: 'admin' },
      runId: null,
      waitingSince: new Date(0).toISOString(),
      link: { resource: 'task', id: task, tab: null, anchor: null },
      routedFrom: { userId: x, as: 'blocker', reason: 'suspended' },
      transitionId: x,
    });
    const p = payloadFor(t, item, true);
    expect(p).toEqual({
      title: 'AI Company OS',
      body: 'Open work from a suspended teammate is now yours in Acme Robotics.',
      url: `/t/${t}/task/${task}`,
      tag: `blocked_task:${task}`,
    });
    expect(JSON.stringify(p)).not.toMatch(/secret/i);
    expect(payloadFor(t, item).body).toBe('A blocked task is waiting for you in Acme Robotics.');
  });
});

describe('unknown run outcome links (ADR-0104)', () => {
  it('open the run at its unknown outcome', () => {
    const link = WorkQueueLink.parse({ resource: 'run', id: task, tab: null, anchor: 'outcome' });
    const path = queueLinkPath(t, link, task);
    expect(path).toBe(`/t/${t}/run/${task}#outcome-unknown-h`);
    expect(isSafeAppPath(path)).toBe(true);
  });
});
