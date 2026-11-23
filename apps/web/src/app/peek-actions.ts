'use server';

import { AgentRun, SignalDetail, TaskDetail } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { api } from '@/server/api';

export interface PeekData {
  title: string;
  status: string;
  facts: { label: string; value: string }[];
  /** Longer text shown as is (escaped by React), with a heading. */
  body?: { label: string; text: string; untrusted?: boolean };
  list?: { label: string; items: string[] };
  href: string;
}

export type PeekKind = 'task' | 'run' | 'signal';

/**
 * A summary of one record for a row's preview drawer, read from the same API as its full page.
 * Returns null when the record cannot be read (gone, or not visible to this person).
 */
export async function peek(tenantId: string, kind: PeekKind, id: string): Promise<PeekData | null> {
  const t = { tenantId };
  const base = `/t/${tenantId}`;
  const e = encodeURIComponent(id);
  if (kind === 'task') {
    const r = await api(TaskDetail, `/v1/tasks/${e}`, t);
    if (!r.ok) return null;
    const { task, runs, outcome } = r.data;
    const last = runs.at(-1);
    return {
      title: task.title,
      status: task.state,
      facts: [
        { label: 'Changed', value: when(task.updatedAt) },
        { label: 'Runs', value: String(runs.length) },
        ...(last
          ? [{ label: 'Latest run', value: `${last.agentName}, ${label(last.state)}` }]
          : []),
        { label: 'Evidence', value: `${outcome.evidenceCount} record(s)` },
      ],
      ...(task.description ? { body: { label: 'What needs doing', text: task.description } } : {}),
      ...(task.acceptanceCriteria.length
        ? { list: { label: 'Acceptance criteria', items: task.acceptanceCriteria } }
        : {}),
      href: `${base}/task/${task.id}`,
    };
  }
  if (kind === 'run') {
    const r = await api(AgentRun, `/v1/agent-runs/${e}`, t);
    if (!r.ok) return null;
    const run = r.data;
    return {
      title: `${run.agentName}: ${run.taskTitle}`,
      status: run.state,
      facts: [
        { label: 'Started', value: run.startedAt ? when(run.startedAt) : 'Not started' },
        ...(run.endedAt ? [{ label: 'Ended', value: when(run.endedAt) }] : []),
        { label: 'Model', value: `${run.modelProvider}:${run.modelId}` },
        ...(run.outcome
          ? [{ label: 'Outcome', value: label(run.outcome.replace(/_/g, ' ')) }]
          : []),
      ],
      ...(run.failureReason
        ? { body: { label: 'Why it failed', text: run.failureReason } }
        : run.output
          ? { body: { label: 'Agent output (unverified)', text: run.output, untrusted: true } }
          : {}),
      href: `${base}/run/${run.id}`,
    };
  }
  const r = await api(SignalDetail, `/v1/signals/${e}`, t);
  if (!r.ok) return null;
  const s = r.data.signal;
  return {
    title: s.title,
    status: s.status,
    facts: [
      { label: 'Severity', value: label(s.severity) },
      { label: 'Kind', value: label(s.kind.replace(/_/g, ' ')) },
      { label: 'Received', value: when(s.receivedAt) },
      { label: 'Change records', value: String(r.data.changeRecords.length) },
    ],
    ...(s.details
      ? { body: { label: 'Reported details (untrusted)', text: s.details, untrusted: true } }
      : {}),
    href: `${base}/s/${s.id}`,
  };
}
