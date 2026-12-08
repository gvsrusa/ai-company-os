'use server';

import { unstable_rethrow } from 'next/navigation';
import {
  CommandStopRequest,
  DecisionOutcome,
  InvocationDecision,
  QuestionAnswer,
  QuestionDecline,
  TurnDecisions,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 14e: the BFF behind the turn's question, permission and stop cards. The API authorizes
 * each call again (session, turn, decision authority) and binds it to what was shown: the
 * request digest or the command generation. Inputs are validated with the strict contracts.
 */
export type DecisionsRead =
  { ok: true; data: TurnDecisions } | { ok: false; status: number; error: string };
export type DecisionWrite =
  | { ok: true; data: TurnDecisions }
  | { ok: false; status: number; code: string | null; error: string };

const base = (sessionId: string, turnId: string) =>
  `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}`;

export async function turnDecisionsAction(
  tenantId: string,
  sessionId: string,
  turnId: string,
): Promise<DecisionsRead> {
  try {
    const r = await api(TurnDecisions, `${base(sessionId, turnId)}/decisions`, { tenantId });
    if (r.ok) return { ok: true, data: r.data };
    return {
      ok: false,
      status: r.status,
      error:
        r.status === 404 || r.status === 403
          ? 'This turn is no longer available to you.'
          : (r.problem.detail ?? 'Questions and approvals could not be read.'),
    };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, status: 0, error: 'No answer came back.' };
  }
}

async function write(tenantId: string, path: string, body: unknown): Promise<DecisionWrite> {
  try {
    const r = await api(DecisionOutcome, path, { tenantId, method: 'POST', body });
    if (r.ok) return { ok: true, data: r.data.decisions };
    return {
      ok: false,
      status: r.status,
      code: r.problem.code ?? null,
      error: r.problem.detail ?? 'Nothing was recorded.',
    };
  } catch (e) {
    unstable_rethrow(e);
    return {
      ok: false,
      status: 0,
      code: null,
      error: 'No answer came back; retry to learn whether it was recorded.',
    };
  }
}

const invalid = (): DecisionWrite => ({
  ok: false,
  status: 400,
  code: 'validation_failed',
  error: 'That answer is not valid for this question.',
});

export async function answerQuestionAction(
  tenantId: string,
  sessionId: string,
  turnId: string,
  requestId: string,
  input: unknown,
): Promise<DecisionWrite> {
  const body = QuestionAnswer.safeParse(input);
  if (!body.success) return invalid();
  return write(
    tenantId,
    `${base(sessionId, turnId)}/questions/${encodeURIComponent(requestId)}/answer`,
    body.data,
  );
}

export async function declineQuestionAction(
  tenantId: string,
  sessionId: string,
  turnId: string,
  requestId: string,
  input: unknown,
): Promise<DecisionWrite> {
  const body = QuestionDecline.safeParse(input);
  if (!body.success) return invalid();
  return write(
    tenantId,
    `${base(sessionId, turnId)}/questions/${encodeURIComponent(requestId)}/decline`,
    body.data,
  );
}

export async function decideInvocationAction(
  tenantId: string,
  sessionId: string,
  turnId: string,
  requestId: string,
  input: unknown,
): Promise<DecisionWrite> {
  const body = InvocationDecision.safeParse(input);
  if (!body.success) return invalid();
  return write(
    tenantId,
    `${base(sessionId, turnId)}/invocations/${encodeURIComponent(requestId)}/decision`,
    body.data,
  );
}

export async function stopCommandAction(
  tenantId: string,
  sessionId: string,
  turnId: string,
  commandId: string,
  input: unknown,
): Promise<DecisionWrite> {
  const body = CommandStopRequest.safeParse(input);
  if (!body.success) return invalid();
  return write(
    tenantId,
    `${base(sessionId, turnId)}/commands/${encodeURIComponent(commandId)}/stop`,
    body.data,
  );
}
