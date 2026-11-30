import type { z } from 'zod';
import type { RunFileStart, RunIntent } from '@aicos/contracts';
import type { FieldSpec } from '@/components/action-form';
import type { Choice } from '@/app/t/[tenantId]/task/[taskId]/start-run';

/**
 * ADR-0180: the start terms the web forms submit, as plain functions shared by the forms, their
 * server actions and the integration tests (no runtime imports beyond zod types, so the tests
 * exercise exactly what the form posts). The API re-checks every term.
 */

const str = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v : '';
};
const on = (fd: FormData, k: string) => fd.get(k) === 'true';

type Source = z.infer<typeof RunFileStart>['source'];
/** The earlier attempt a pending authorization starts from, as stored on it. */
export type StoredSource = NonNullable<z.infer<typeof RunIntent>['startFrom']>;
export type SourceAnswer = { ok: true; source: Source } | { ok: false; error: string };

/**
 * ADR-0180: the stored source of the authorization being changed or renewed, resolved again
 * from its records. Kept only when it is still exactly what was authorized: the same run,
 * terminal event, manifest digest and base commit, and still eligible. Otherwise it is refused
 * with the reason (the form then offers only explicit replacements: another attempt or a clean
 * start), never silently replaced.
 */
export function keptSource(stored: StoredSource, answer: SourceAnswer, tenantId: string): Choice {
  const refuse = (message: string): Choice => ({
    state: 'refused',
    runId: stored.runId,
    message: `${message} The current authorization is unchanged until you save another choice.`,
  });
  if (!answer.ok) return refuse(answer.error);
  const s = answer.source;
  if (!s.eligible || !s.terminal || !s.manifestDigest)
    return refuse(s.refusal?.message ?? 'This attempt cannot be started from any more.');
  if (
    s.terminal.seq !== stored.terminalSeq ||
    s.manifestDigest !== stored.manifestDigest ||
    s.baseSha !== stored.baseSha
  )
    return refuse('Its recorded files are no longer the ones this authorization was given.');
  return {
    state: 'chosen',
    from: { runId: stored.runId, href: `/t/${tenantId}/run/${stored.runId}`, source: s },
  };
}

/**
 * ADR-0170/0180: the hidden inputs the authorization form's source picker submits for a choice.
 * `kept`: the form opened with a stored source (Change or Renew), so its outcome is always
 * explicit: these files, or a deliberate clean start.
 */
export function intentSourceInputs(choice: Choice, kept: boolean): [string, string][] {
  const out: [string, string][] = kept ? [['sourceKept', '1']] : [];
  if (choice.state === 'chosen') {
    const s = choice.from.source;
    if (s.terminal && s.manifestDigest)
      return [
        ...out,
        ['startFromRunId', choice.from.runId],
        ['startFromSeq', String(s.terminal.seq)],
        ['startFromDigest', s.manifestDigest],
      ];
    return [...out, ['startFromUnresolved', '1']];
  }
  if (choice.state === 'none') return kept ? [...out, ['startClean', '1']] : out;
  return [...out, ['startFromUnresolved', '1']];
}

/** The run-intent PUT body from the authorization form, or the reason nothing is sent. */
export function runIntentRequest(
  fd: FormData,
  nowMs: number,
): { error: string } | { body: Record<string, unknown> } {
  // ADR-0170: an attempt was picked but is not resolved (still checking, or refused): never
  // authorize a clean start in its place.
  if (fd.has('startFromUnresolved'))
    return {
      error:
        'The attempt you chose cannot be used. Choose another attempt or select “Start clean instead”. Nothing was authorized.',
    };
  // ADR-0180: a form opened with a stored source submits it, or a deliberate clean start.
  if (fd.has('sourceKept') && !fd.has('startFromRunId') && !fd.has('startClean'))
    return {
      error:
        'The files this authorization starts from were not confirmed. Keep them, choose another attempt or select “Start clean instead”. Nothing was authorized.',
    };
  const expiresAt = expiryFrom(fd, nowMs);
  return {
    body: {
      agentId: str(fd, 'agentId'),
      expiresAt,
      // ADR-0128: the one-repair choice, pinned on the intent and the run it starts.
      ...(on(fd, 'testRepair') ? { testRepair: true } : {}),
      // ADR-0174: the publish gate, an immutable term of the intent and the run it starts.
      ...(on(fd, 'publishOnlyIfGreen') ? { publishOnlyIfGreen: true } : {}),
      // ADR-0179/0185: ticked, the run must change its repository. A form that offered the
      // choice (`repositoryChangeOffered`) while changing or renewing an authorization sends an
      // unticked box as an explicit `false`, so turning it off is deliberate; the API keeps the
      // replaced authorization's choice only when the value is omitted.
      ...(on(fd, 'repositoryChangeRequired')
        ? { repositoryChangeRequired: true }
        : fd.has('repositoryChangeOffered') && str(fd, 'replacesIntentId') !== ''
          ? { repositoryChangeRequired: false }
          : {}),
      // ADR-0174: the pending authorization the form replaced, as shown (empty: none).
      ...(fd.has('replacesIntentId')
        ? { replacesIntentId: str(fd, 'replacesIntentId') || null }
        : {}),
      // ADR-0170: the earlier attempt's files, exactly as shown.
      ...(fd.has('startFromRunId') && !fd.has('startClean')
        ? {
            startFrom: {
              runId: str(fd, 'startFromRunId'),
              terminalSeq: Number(str(fd, 'startFromSeq')),
              manifestDigest: str(fd, 'startFromDigest'),
            },
          }
        : {}),
    },
  };
}

/** The expiry the authorization forms offer, in days from now (RUN_INTENT_MAX_DAYS is 7). */
const expiryFrom = (fd: FormData, nowMs: number) => {
  const days = Number.parseInt(str(fd, 'expiresInDays'), 10);
  return new Date(nowMs + (Number.isFinite(days) ? days : 0) * 86_400_000).toISOString();
};

/**
 * ADR-0190: the renew command's body from the Renew form: the pending authorization as shown and
 * a new expiry, nothing else. The API copies the employee, the files and every term from the
 * stored authorization.
 */
export function renewIntentRequest(fd: FormData, nowMs: number) {
  return { intentId: str(fd, 'intentId'), expiresAt: expiryFrom(fd, nowMs) };
}

/** ADR-0190: what a renewal keeps, in the words the task page uses for the stored terms. */
export function renewalTerms(
  intent: Pick<
    z.infer<typeof RunIntent>,
    'agentName' | 'testRepair' | 'publishOnlyIfGreen' | 'repositoryChangeRequired' | 'startFrom'
  >,
  hasRepository: boolean,
): string[] {
  const out = [`${intent.agentName} runs it.`];
  if (intent.testRepair) out.push('It may repair one failing final test.');
  if (intent.publishOnlyIfGreen) out.push('It publishes only if the final tests pass.');
  if (intent.repositoryChangeRequired) out.push('It must change the repository.');
  if (intent.startFrom)
    out.push(
      `It starts from run ${intent.startFrom.runId.slice(0, 8)}’s files at base commit ${intent.startFrom.baseSha.slice(0, 12)}.`,
    );
  else if (hasRepository) out.push('It starts clean from the default branch.');
  return out;
}

/** ADR-0179/0185: the "Repository change required" choice, as every start path offers it. */
export const REPOSITORY_CHANGE_LABEL = 'Repository change required';
export const REPOSITORY_CHANGE_HELP =
  'For implementation work. If the agent finishes without changing any file (or only reverts its own edits), it gets one correction within the same limits. If it finishes empty again, the run fails with its explanation instead of going to review. Leave it off for investigations that answer in text. On a private worker pool it needs a worker that supports it. The choice is fixed once the run starts.';

/**
 * ADR-0185: the help of the authorization form's choice. Changing or renewing an authorization
 * shows its stored value, and says what keeping or clearing the box does to it.
 */
export function repositoryChangeIntentHelp(stored: boolean | null): string {
  if (stored === true)
    return `This authorization requires a repository change now. Leave it ticked to keep that; untick it to turn the requirement off for the run it starts. ${REPOSITORY_CHANGE_HELP}`;
  if (stored === false)
    return `This authorization does not require a repository change now. Tick it to require one. ${REPOSITORY_CHANGE_HELP}`;
  return REPOSITORY_CHANGE_HELP;
}

/**
 * ADR-0128/0174/0185: the term fields of the authorization form (task page), shared with the
 * integration tests so they submit exactly what the page renders. Offered for a task with a
 * repository. A change or renewal (`pending`) opens with the stored terms ticked as stored, and
 * the `repositoryChangeOffered` marker makes an unticked "Repository change required" an explicit
 * `false` (see runIntentRequest), never an omission that would keep the stored value.
 */
export function intentTermFields(
  pending: Pick<
    z.infer<typeof RunIntent>,
    'testRepair' | 'publishOnlyIfGreen' | 'repositoryChangeRequired'
  > | null,
  hasRepository: boolean,
): FieldSpec[] {
  if (!hasRepository) return [];
  return [
    {
      kind: 'checkbox',
      name: 'testRepair',
      label: 'Let the agent fix a failing final test once',
      help: 'If the tests before publishing fail with a readable assertion failure, the report goes back to that run for one repair attempt within the same limits. Needs an AI employee with workspace tools. The choice is fixed when you authorize.',
      defaultChecked: pending?.testRepair === true,
    },
    {
      kind: 'checkbox',
      name: 'publishOnlyIfGreen',
      label: 'Publish only if the final tests pass',
      help: 'If the final tests fail, time out or do not run, the run ends with their report and nothing is written to the repository: no branch, no pull request. Needs an AI employee with workspace tools and, on a private worker pool, a worker that supports it, both now and when the run starts.',
      defaultChecked: pending?.publishOnlyIfGreen === true,
    },
    { kind: 'hidden', name: 'repositoryChangeOffered', value: '1' },
    {
      kind: 'checkbox',
      name: 'repositoryChangeRequired',
      label: REPOSITORY_CHANGE_LABEL,
      help: repositoryChangeIntentHelp(pending ? pending.repositoryChangeRequired : null),
      defaultChecked: pending?.repositoryChangeRequired === true,
    },
  ];
}

/**
 * ADR-0180: the start terms beside a tested baseline: the one-repair choice (ADR-0122), the
 * publish gate (ADR-0169) and (ADR-0185) "Repository change required" (ADR-0179), exactly as
 * the direct start offers them.
 */
export const BASELINE_START_FIELDS: FieldSpec[] = [
  {
    kind: 'checkbox',
    name: 'testRepair',
    label: 'Let the agent fix a failing final test once',
    help: 'If the tests before publishing fail with a readable assertion failure, the report goes back to the run for one repair attempt within the same limits. Needs an AI employee with workspace tools. The choice is fixed once the run starts.',
  },
  {
    kind: 'checkbox',
    name: 'publishOnlyIfGreen',
    label: 'Publish only if final tests pass',
    help: 'If the final tests of the run’s last files fail, time out, find no tests or cannot be read, nothing is pushed: no branch and no pull request. On a private worker pool it needs a worker that supports it. The choice is fixed once the run starts.',
  },
  {
    kind: 'checkbox',
    name: 'repositoryChangeRequired',
    label: REPOSITORY_CHANGE_LABEL,
    help: REPOSITORY_CHANGE_HELP,
  },
];

/** The direct-start body of "Start from this tested baseline", with the chosen terms. */
export function baselineStartBody(
  fd: FormData,
  ids: { agentId: string; repositoryId: string; checkId: string },
) {
  return {
    agentId: ids.agentId,
    expectedRepositoryId: ids.repositoryId,
    baselineCheckId: ids.checkId,
    ...(on(fd, 'testRepair') ? { testRepair: true } : {}),
    ...(on(fd, 'publishOnlyIfGreen') ? { publishOnlyIfGreen: true } : {}),
    ...(on(fd, 'repositoryChangeRequired') ? { repositoryChangeRequired: true } : {}),
  };
}
