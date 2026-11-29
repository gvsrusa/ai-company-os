import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { CodingSetupStep } from '@aicos/contracts';
import { continueSummary, setupLink } from './setup-actions';

type Step = z.infer<typeof CodingSetupStep>;
type Action = NonNullable<Step['nextAction']>;

const BASE = '/t/00000000-0000-4000-8000-0000000000t1';
const CO = '00000000-0000-4000-8000-0000000000c1';
const PROJECT = '00000000-0000-4000-8000-0000000000p1';
const APP = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000r1';
const TASK = '00000000-0000-4000-8000-0000000000k1';
const AGENT = '00000000-0000-4000-8000-0000000000e1';
const RUN = '00000000-0000-4000-8000-0000000000u1';
const CHECKLIST = `${BASE}/p/${PROJECT}?tab=tasks#setup-h`;

const step = (nextAction: Action | null, extra: Partial<Step> = {}): Step => ({
  key: 'repository_verified',
  title: 'Verify the repository',
  state: 'todo',
  evidence: 'Not verified yet.',
  observedAt: null,
  subject: null,
  links: [],
  nextAction,
  ...extra,
});
const act = (kind: Action['kind'], target: Action['target'], permitted = true): Action => ({
  kind,
  label: permitted ? 'Do it' : 'An owner or admin can do this.',
  permitted,
  target,
});

describe('Home setup link (ADR-0144)', () => {
  it('opens the repository that needs verification', () => {
    expect(
      setupLink(
        BASE,
        CO,
        PROJECT,
        step(act('verify_repository', { type: 'repository', id: REPO, applicationId: APP })),
      ),
    ).toEqual({
      kind: 'act',
      href: `${BASE}/a/${APP}?tab=repositories&repo=${REPO}#repo-${REPO}`,
      label: 'Do it',
    });
  });

  it('ADR-0165: a local repository blocker opens the task with its employee kept', () => {
    expect(
      setupLink(
        BASE,
        CO,
        PROJECT,
        step(act('prepare_task', { type: 'task', id: TASK, agentId: AGENT }), {
          key: 'run_preview',
        }),
      ),
    ).toEqual({ kind: 'act', href: `${BASE}/task/${TASK}?agent=${AGENT}`, label: 'Do it' });
    expect(
      setupLink(BASE, CO, PROJECT, step(act('prepare_task', { type: 'task', id: TASK }))),
    ).toEqual({ kind: 'act', href: `${BASE}/task/${TASK}`, label: 'Do it' });
  });

  it('opens a ready task with the selected employee and repository', () => {
    const link = setupLink(
      BASE,
      CO,
      PROJECT,
      step(act('start_run', { type: 'task', id: TASK, agentId: AGENT, repositoryId: REPO })),
    );
    expect(link).toEqual({
      kind: 'act',
      href: `${BASE}/task/${TASK}?agent=${AGENT}&repo=${REPO}`,
      label: 'Do it',
    });
  });

  it('opens the start offered beside a clean run preview (a done step)', () => {
    const preview = step(
      act('start_run', { type: 'task', id: TASK, agentId: AGENT, repositoryId: REPO }),
      { key: 'run_preview', state: 'done' },
    );
    expect(setupLink(BASE, CO, PROJECT, preview)).toMatchObject({
      kind: 'act',
      href: `${BASE}/task/${TASK}?agent=${AGENT}&repo=${REPO}`,
    });
  });

  it('opens the review of a task waiting for its reviewer', () => {
    expect(
      setupLink(BASE, CO, PROJECT, step(act('review_task', { type: 'task', id: TASK }))).href,
    ).toBe(`${BASE}/task/${TASK}#decide-h`);
  });

  it('opens the run inspector, the integrations and the employees', () => {
    expect(
      setupLink(BASE, CO, PROJECT, step(act('inspect_run', { type: 'run', id: RUN }))).href,
    ).toBe(`${BASE}/run/${RUN}`);
    expect(
      setupLink(BASE, CO, PROJECT, step(act('connect_github', { type: 'company', id: CO }))).href,
    ).toBe(`${BASE}/c/${CO}/integrations#conns-h`);
    expect(
      setupLink(BASE, CO, PROJECT, step(act('configure_employee', { type: 'company', id: CO })))
        .href,
    ).toBe(`${BASE}/c/${CO}/agents#agents-h`);
  });

  it('names who must act and the evidence when the reader may not (an auditor)', () => {
    const s = step(act('review_task', { type: 'task', id: TASK }, false), {
      subject: { type: 'run', id: RUN },
    });
    expect(setupLink(BASE, CO, PROJECT, s)).toEqual({
      kind: 'other',
      href: CHECKLIST,
      who: 'An owner or admin can do this.',
      evidence: `${BASE}/run/${RUN}`,
    });
    // Without a step subject, the action's own target is the evidence.
    expect(
      setupLink(BASE, CO, PROJECT, step(act('review_task', { type: 'task', id: TASK }, false))),
    ).toMatchObject({ kind: 'other', evidence: `${BASE}/task/${TASK}` });
  });

  it('uses the checklist for its own forms, a waiting step and no step', () => {
    expect(
      setupLink(BASE, CO, PROJECT, step(act('create_task', { type: 'project', id: PROJECT }))),
    ).toEqual({ kind: 'checklist', href: CHECKLIST });
    const retry = step(act('retry_task', { type: 'task', id: TASK }), {
      recovery: {
        kind: 'move_to_ready',
        taskId: TASK,
        taskTitle: 'Fix checkout',
        taskState: 'failed',
        taskVersion: 3,
        failedRunId: RUN,
        permitted: true,
        waitsFor: null,
        authorization: null,
      },
    });
    expect(setupLink(BASE, CO, PROJECT, retry)).toEqual({ kind: 'checklist', href: CHECKLIST });
    // A retry without the in-place form opens the task page's own Retry.
    expect(
      setupLink(BASE, CO, PROJECT, step(act('retry_task', { type: 'task', id: TASK }))).href,
    ).toBe(`${BASE}/task/${TASK}#decide-h`);
    expect(
      setupLink(
        BASE,
        CO,
        PROJECT,
        step(act('review_task', { type: 'task', id: TASK }), { state: 'waiting' }),
      ),
    ).toEqual({ kind: 'checklist', href: CHECKLIST });
    expect(setupLink(BASE, CO, PROJECT, null)).toEqual({ kind: 'checklist', href: CHECKLIST });
  });

  it('opens registration for the project the checklist named (ADR-0158)', () => {
    expect(
      setupLink(
        BASE,
        CO,
        PROJECT,
        step(act('register_application', { type: 'project', id: PROJECT }), {
          key: 'application',
        }),
      ),
    ).toEqual({
      kind: 'act',
      href: `${BASE}/c/${CO}/portfolio/register?project=${PROJECT}`,
      label: 'Do it',
    });
    // A target naming no project (an older answer) opens the general Portfolio form.
    expect(
      setupLink(
        BASE,
        CO,
        PROJECT,
        step(act('register_application', { type: 'company', id: CO }), { key: 'application' }),
      ).href,
    ).toBe(`${BASE}/c/${CO}/portfolio`);
    // Someone who may not register is told who may; the link is the checklist.
    expect(
      setupLink(
        BASE,
        CO,
        PROJECT,
        step(act('register_application', { type: 'project', id: PROJECT }, false), {
          key: 'application',
        }),
      ),
    ).toMatchObject({ kind: 'other', href: CHECKLIST, evidence: null });
  });
});

describe('continue from a failed attempt (ADR-0175)', () => {
  const pin = { runId: RUN, terminalSeq: 17, manifestDigest: `sha256:${'b'.repeat(64)}` };
  const continueFrom = {
    runId: RUN,
    eligible: true,
    refusal: null,
    pin,
    withheld: true,
    files: 2,
    deletions: 1,
    totalBytes: 30,
    lastTest: {
      seq: 15,
      source: 'pre_publish' as const,
      outcome: 'failed',
      exitCode: 1,
      afterLastWrite: true,
      recordedAt: '2026-11-29T10:00:00.000Z',
    },
  };
  const recovery = {
    kind: 'start_run' as const,
    taskId: TASK,
    taskTitle: 'Fix checkout',
    taskState: 'ready' as const,
    taskVersion: 4,
    failedRunId: RUN,
    permitted: true,
    waitsFor: null,
    authorization: null,
    continueFrom,
  };

  it('a ready task opens the preview on the chosen attempt, pinned', () => {
    const s = step(
      act('start_run', {
        type: 'task',
        id: TASK,
        agentId: AGENT,
        repositoryId: REPO,
        startFrom: pin,
      }),
      { key: 'inspect_result', recovery },
    );
    const link = setupLink(BASE, CO, PROJECT, s);
    expect(link.kind).toBe('act');
    const url = new URL(link.href, 'https://x.test');
    expect(url.pathname).toBe(`${BASE}/task/${TASK}`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      agent: AGENT,
      repo: REPO,
      from: RUN,
      seq: '17',
      digest: pin.manifestDigest,
    });
    expect(url.hash).toBe('#start-from-files');
  });

  it('a failed task continues through the checklist’s own move to Ready', () => {
    const s = step(
      act('retry_task', {
        type: 'task',
        id: TASK,
        agentId: AGENT,
        repositoryId: REPO,
        startFrom: pin,
      }),
      {
        key: 'inspect_result',
        recovery: { ...recovery, kind: 'move_to_ready', taskState: 'failed' },
      },
    );
    expect(setupLink(BASE, CO, PROJECT, s)).toEqual({ kind: 'checklist', href: CHECKLIST });
  });

  it('says the final test and what can be kept, or why the files cannot be used', () => {
    expect(continueSummary(continueFrom)).toBe(
      'Publication withheld · Final test: failed, exit 1 · 2 files (1 deleted) to keep',
    );
    expect(
      continueSummary({
        ...continueFrom,
        eligible: false,
        pin: null,
        withheld: false,
        lastTest: null,
        refusal: { code: 'digest_mismatch', message: 'The stored content does not match.' },
      }),
    ).toBe('No test recorded · Files cannot be used: The stored content does not match.');
  });
});
