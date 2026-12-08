'use server';
import { BrowserSession } from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const enc = encodeURIComponent;
const runPath = (t: string, r: string) => `/t/${t}/run/${r}`;
const sessionPath = (t: string, r: string, s: string) => `${runPath(t, r)}/browser/${s}`;

/**
 * ADR-0227 addendum: open one recorded citation in an isolated browser session. Repeating it
 * while a session for the citation is open returns that session; nothing is opened twice.
 */
export async function openBrowserSessionAction(
  tenantId: string,
  runId: string,
  toolSeq: number,
  citationRef: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(BrowserSession, `/v1/agent-runs/${enc(runId)}/browser-sessions`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    body: { toolSeq, citationRef },
  });
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(runPath(tenantId, runId));
  redirect(sessionPath(tenantId, runId, r.data.id));
}

async function change(
  tenantId: string,
  runId: string,
  sessionId: string,
  version: number,
  verb: 'navigation' | 'control' | 'stop' | 'clear',
  body: Record<string, unknown>,
  values: Record<string, string>,
  done: string,
): Promise<FormState> {
  const r = await api(BrowserSession, `/v1/browser-sessions/${enc(sessionId)}/${verb}`, {
    method: 'POST',
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
    body,
  });
  revalidatePath(sessionPath(tenantId, runId, sessionId));
  if (!r.ok) return fromProblem(r.problem, values);
  return { done };
}

/** Ask the isolated worker to open an address within the session's approved destinations. */
export async function navigateBrowserSessionAction(
  tenantId: string,
  runId: string,
  sessionId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const url = text(fd, 'url').trim();
  return change(
    tenantId,
    runId,
    sessionId,
    version,
    'navigation',
    { url },
    { url },
    'Navigation sent to the isolated browser.',
  );
}

/** Give the run's employee control for a bounded time, or take it back. */
export async function controlBrowserSessionAction(
  tenantId: string,
  runId: string,
  sessionId: string,
  version: number,
  holder: 'agent' | 'person',
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const minutes = Number(text(fd, 'minutes') || '10');
  const body =
    holder === 'agent'
      ? { holder, durationSeconds: Math.round(minutes * 60) }
      : { holder: 'person' as const };
  return change(
    tenantId,
    runId,
    sessionId,
    version,
    'control',
    body,
    { minutes: String(minutes) },
    holder === 'agent' ? 'The employee now controls this session.' : 'You control this session.',
  );
}

export async function stopBrowserSessionAction(
  tenantId: string,
  runId: string,
  sessionId: string,
  version: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  return change(tenantId, runId, sessionId, version, 'stop', {}, {}, 'Stop requested.');
}

/** Destroy the session's isolated browser data (logins, local storage, cache). */
export async function clearBrowserSessionAction(
  tenantId: string,
  runId: string,
  sessionId: string,
  version: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  return change(
    tenantId,
    runId,
    sessionId,
    version,
    'clear',
    { confirm: 'clear' },
    {},
    'Clear requested. The result below is the worker’s own report.',
  );
}
