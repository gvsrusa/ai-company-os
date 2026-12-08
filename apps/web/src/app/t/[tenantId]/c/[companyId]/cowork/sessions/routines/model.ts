import type {
  ConversationRoutine,
  RoutineOccurrenceOrigin,
  RoutinePresetChoice,
} from '@aicos/contracts';
import { dollars, utc } from '../../../routines/model';

/** Cowork 19c: every occurrence says where it came from. */
export const ORIGIN_TEXT: Record<RoutineOccurrenceOrigin, string> = {
  scheduled: 'Scheduled',
  catch_up: 'Catch-up (late)',
  manual: 'Run now',
};

const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** The preset choice from the form, or the field that is wrong. */
export function presetChoice(
  v: Record<string, string>,
): { ok: true; choice: RoutinePresetChoice } | { ok: false; field: string; message: string } {
  const presetRevision = 1 as const;
  const time = (v.time ?? '').slice(0, 5);
  const needTime = { ok: false as const, field: 'time', message: 'Choose a time of day.' };
  switch (v.presetId) {
    case 'hourly': {
      const minute = Number(v.minute);
      if (v.minute === '' || !Number.isInteger(minute) || minute < 0 || minute > 59)
        return { ok: false, field: 'minute', message: 'Enter a minute from 0 to 59.' };
      return { ok: true, choice: { presetId: 'hourly', presetRevision, minute } };
    }
    case 'daily':
    case 'weekdays':
      if (!TIME.test(time)) return needTime;
      return { ok: true, choice: { presetId: v.presetId, presetRevision, time } };
    case 'weekly': {
      const weekday = Number(v.weekday);
      if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)
        return { ok: false, field: 'weekday', message: 'Choose a day of the week.' };
      if (!TIME.test(time)) return needTime;
      return { ok: true, choice: { presetId: 'weekly', presetRevision, weekday, time } };
    }
    case 'custom': {
      const expression = (v.expression ?? '').trim().replace(/\s+/g, ' ');
      if (expression.split(' ').length !== 5)
        return {
          ok: false,
          field: 'expression',
          message: 'Enter five fields: minute hour day-of-month month day-of-week.',
        };
      return { ok: true, choice: { presetId: 'custom', presetRevision, expression } };
    }
    default:
      return { ok: false, field: 'presetId', message: 'Choose how often it repeats.' };
  }
}

/** What the Run now confirmation states before anything starts. */
export function runNowText(r: ConversationRoutine): string {
  const { routine } = r;
  const sponsor = routine.sponsor ? `sponsored by its ${routine.sponsor.role}` : 'no sponsor';
  const next = routine.next ? utc(routine.next.dueAt) : 'none';
  const ctx = routine.terms.context;
  const context =
    ctx.kind === 'fresh'
      ? 'fresh context'
      : ctx.boundary === 'pinned'
        ? `this conversation pinned at revision ${ctx.pinnedRevision}`
        : 'this conversation at its latest revision';
  return (
    `“${routine.title}” revision ${routine.revision} (${sponsor}) starts one task now with ` +
    `${context}, at most ${dollars(r.occurrenceCapMicros)} paid, ` +
    `${dollars(r.remainingMicros)} left of its total bound. ` +
    `The next scheduled trigger (${next}) does not move.`
  );
}
