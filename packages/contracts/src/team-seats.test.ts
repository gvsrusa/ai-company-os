import { describe, expect, it } from 'vitest';
import {
  TeamCreate,
  TeamSeat,
  TeamSeatAdd,
  TeamSeatControl,
  TeamSeatUpdate,
  TeamUpdate,
} from './index.js';

const id = () => crypto.randomUUID();
const ada = id();
const create = (over: Record<string, unknown> = {}) => ({
  draftId: id(),
  clientRequestId: 'team-00000001',
  name: 'API team',
  workspace: 'task_records',
  seats: [
    { assignmentKey: 'schema', agentId: ada, role: 'leader' },
    { assignmentKey: 'api', agentId: ada, role: 'member' },
    { assignmentKey: 'feed', agentId: ada, role: 'member' },
  ],
  ...over,
});

describe('team seat contracts', () => {
  it('one employee may hold several seats, one per assignment, with exactly one leader', () => {
    expect(TeamCreate.safeParse(create()).success).toBe(true);
    const seats = create().seats;
    expect(
      TeamCreate.safeParse(create({ seats: seats.map((s) => ({ ...s, role: 'member' })) })).success,
    ).toBe(false);
    expect(
      TeamCreate.safeParse(create({ seats: [...seats, { ...seats[1], role: 'member' }] })).success,
    ).toBe(false);
    expect(TeamCreate.safeParse(create({ workspace: 'folder' })).success).toBe(false);
    expect(TeamCreate.safeParse(create({ clientRequestId: 'short' })).success).toBe(false);
    expect(TeamCreate.safeParse(create({ objectiveId: id() })).success).toBe(false);
  });

  it('roster edits are strict', () => {
    expect(TeamSeatAdd.safeParse({ assignmentKey: 'api', agentId: ada }).success).toBe(true);
    expect(
      TeamSeatAdd.safeParse({ assignmentKey: 'api', agentId: ada, role: 'leader' }).success,
    ).toBe(false);
    expect(TeamSeatUpdate.safeParse({ role: 'leader' }).success).toBe(true);
    expect(TeamSeatUpdate.safeParse({ role: 'member' }).success).toBe(false);
    expect(TeamSeatUpdate.safeParse({ removed: true }).success).toBe(true);
    expect(TeamSeatUpdate.safeParse({ removed: true, agentId: ada }).success).toBe(false);
    expect(TeamSeatUpdate.safeParse({}).success).toBe(false);
    expect(TeamUpdate.safeParse({ status: 'closed' }).success).toBe(true);
    expect(TeamUpdate.safeParse({ status: 'active' }).success).toBe(false);
    expect(TeamUpdate.safeParse({}).success).toBe(false);
  });

  it('controls name a kind and an idempotency id', () => {
    for (const kind of ['wake', 'retry', 'pause', 'resume', 'reset'])
      expect(TeamSeatControl.safeParse({ kind, clientRequestId: 'ctl-00000001' }).success).toBe(
        true,
      );
    expect(
      TeamSeatControl.safeParse({ kind: 'stop', clientRequestId: 'ctl-00000001' }).success,
    ).toBe(false);
    expect(
      TeamSeatControl.safeParse({ kind: 'reset', clientRequestId: 'ctl-00000001', seatId: id() })
        .success,
    ).toBe(false);
  });

  it('a seat separates a lost heartbeat from an observed failure', () => {
    const seat = {
      id: id(),
      teamId: id(),
      version: 3,
      assignment: { key: 'api', taskId: id(), title: 'Build the API', state: 'running' },
      employee: { id: ada, name: 'ada' },
      role: 'member',
      state: 'active',
      reasoningGeneration: 2,
      generationStartedAt: new Date().toISOString(),
      execution: 'dormant',
      run: { id: id(), state: 'running', createdAt: new Date().toISOString() },
      heartbeatAt: null,
      pause: null,
      removal: null,
      lastControl: null,
      mailbox: null,
      approvals: { eligible: 0 },
      delegation: { asChild: null, leading: 0 },
      history: { runs: 2, messages: null, receipts: 1 },
      createdAt: new Date().toISOString(),
      allowedControls: ['pause', 'reset'],
      viewer: { steward: false },
    };
    expect(TeamSeat.safeParse(seat).success).toBe(true);
    expect(TeamSeat.safeParse({ ...seat, execution: 'timeout' }).success).toBe(false);
    expect(TeamSeat.safeParse({ ...seat, allowedControls: ['stop'] }).success).toBe(false);
  });
});
