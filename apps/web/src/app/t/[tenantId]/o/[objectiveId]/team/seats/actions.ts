'use server';
import type { z } from 'zod';
import { Team, TeamSeatControlReceipt, type TeamSeatControlKind } from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { CONTROL_TEXT } from './model';

const enc = encodeURIComponent;
const page = (t: string, o: string) => `/t/${t}/o/${o}/team/seats`;

/** One write to the API, then the page re-reads; a refusal keeps the typed values. */
async function send<S extends z.ZodType>(
  schema: S,
  method: 'POST' | 'PATCH',
  tenantId: string,
  objectiveId: string,
  path: string,
  body: Record<string, unknown>,
  values: Record<string, string>,
  done: (data: z.infer<S>) => string,
  ifMatch?: number,
): Promise<FormState> {
  const r = await api(schema, path, {
    method,
    tenantId,
    body,
    canWriteCookies: true,
    ...(ifMatch === undefined ? {} : { ifMatch }),
  });
  revalidatePath(page(tenantId, objectiveId));
  if (!r.ok) return fromProblem(r.problem, values);
  return { done: done(r.data) };
}

/**
 * Set up the team over the applied plan: one leader seat and member seats, each held by the
 * assignment's employee (one employee may hold several). The request id is fixed when the form
 * renders, so a retried submit returns the original team.
 */
export async function createTeamAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  clientRequestId: string,
  employees: Record<string, string>,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const leader = text(fd, 'leader');
  const members = fd
    .getAll('members')
    .map(String)
    .filter((k) => k !== leader);
  const values = { name: text(fd, 'name'), leader, members: members.join('\n') };
  if (!employees[leader])
    return { fieldErrors: { leader: 'Choose an assignment with an employee.' }, values };
  return send(
    Team,
    'POST',
    tenantId,
    objectiveId,
    `/v1/objectives/${enc(objectiveId)}/teams`,
    {
      draftId,
      clientRequestId,
      name: values.name,
      workspace: 'task_records',
      seats: [
        { assignmentKey: leader, agentId: employees[leader], role: 'leader' },
        ...members.flatMap((k) =>
          employees[k] ? [{ assignmentKey: k, agentId: employees[k], role: 'member' }] : [],
        ),
      ],
    },
    values,
    (t) => `Team set up with ${t.seats.length} seats.`,
  );
}

/** Close the team: roster edits and seat controls stop; its records stay. */
export async function closeTeamAction(
  tenantId: string,
  objectiveId: string,
  teamId: string,
  revision: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  return send(
    Team,
    'PATCH',
    tenantId,
    objectiveId,
    `/v1/teams/${enc(teamId)}`,
    { status: 'closed' },
    {},
    () => 'Team closed.',
    revision,
  );
}

/** Add a member seat for an assignment of the plan. */
export async function addSeatAction(
  tenantId: string,
  objectiveId: string,
  teamId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { assignmentKey: text(fd, 'assignmentKey'), agentId: text(fd, 'agentId') };
  return send(
    Team,
    'POST',
    tenantId,
    objectiveId,
    `/v1/teams/${enc(teamId)}/seats`,
    values,
    values,
    () => 'Seat added.',
    revision,
  );
}

/** Promote a seat to leader, change its employee (a new generation), or remove it. */
export async function editSeatAction(
  tenantId: string,
  objectiveId: string,
  teamId: string,
  seatId: string,
  revision: number,
  edit: 'promote' | 'employee' | 'remove',
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { agentId: text(fd, 'agentId') };
  const body =
    edit === 'promote'
      ? { role: 'leader' }
      : edit === 'remove'
        ? { removed: true }
        : { agentId: values.agentId };
  return send(
    Team,
    'PATCH',
    tenantId,
    objectiveId,
    `/v1/teams/${enc(teamId)}/seats/${enc(seatId)}`,
    body,
    values,
    () =>
      edit === 'promote'
        ? 'Seat is now the leader.'
        : edit === 'remove'
          ? 'Seat removed. Late work from its runs is refused.'
          : 'Employee changed; the seat starts a new generation.',
    revision,
  );
}

/** Wake, retry, pause, resume or reset one seat. The form's idempotency key is the request id. */
export async function controlSeatAction(
  tenantId: string,
  objectiveId: string,
  teamId: string,
  seatId: string,
  version: number,
  kind: TeamSeatControlKind,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { note: text(fd, 'note') };
  return send(
    TeamSeatControlReceipt,
    'POST',
    tenantId,
    objectiveId,
    `/v1/teams/${enc(teamId)}/seats/${enc(seatId)}/controls`,
    {
      kind,
      clientRequestId: text(fd, 'idempotencyKey'),
      ...(values.note.trim() ? { note: values.note } : {}),
    },
    values,
    (r) =>
      `${CONTROL_TEXT[r.kind]} recorded${r.startedRunId ? '; a run started' : ''}${
        r.generationAfter !== r.generationBefore ? `; generation ${r.generationAfter}` : ''
      }.`,
    version,
  );
}
