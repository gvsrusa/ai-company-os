/** Relative durations for status lines (plain module: usable from tests and server code). */
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];
/** "2 hours" — how long something has been waiting (largest whole unit, at least 1 minute). */
export function elapsed(iso: string, now = Date.now()): string {
  const ms = Math.max(0, now - new Date(iso).getTime());
  for (const [unit, size] of UNITS) {
    const v = Math.floor(ms / size);
    if (v >= 1 || unit === 'minute') {
      const n = Math.max(1, v);
      return `${n} ${unit}${n === 1 ? '' : 's'}`;
    }
  }
  return '1 minute';
}
/** "2 hours ago". */
export const ago = (iso: string, now = Date.now()) => `${elapsed(iso, now)} ago`;
