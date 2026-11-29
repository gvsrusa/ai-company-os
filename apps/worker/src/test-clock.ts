import type { LeaseClock } from './lease-deadline.js';

/**
 * TEST-ONLY controlled monotonic clock (ADR-0155): time moves only when the test advances it,
 * running due timers in order. Never used by a running worker.
 */
export function manualClock(start = 0) {
  let t = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: LeaseClock & { advance(ms: number): void; pending(): number } = {
    now: () => t,
    setTimer(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, ms), fn });
      return () => timers.delete(id);
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const e of timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        timers.delete(next[0]);
        t = Math.max(t, next[1].at);
        next[1].fn();
      }
      t = end;
    },
    pending: () => timers.size,
  };
  return clock;
}
