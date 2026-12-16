import type { Clock } from './types.ts';

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return { cancel: () => clearTimeout(t) };
  },
};

/** Deterministic clock for tests: timers fire only when advance() is called. */
export class MockClock implements Clock {
  private t: number;
  private seq = 0;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  constructor(start = Date.UTC(2026, 11, 12, 8, 0, 0)) { this.t = start; }
  now() { return this.t; }
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + Math.max(0, ms), fn });
    return { cancel: () => { this.timers = this.timers.filter(x => x.id !== id); } };
  }
  /** Advance time, firing due timers in order (timers scheduled while firing are honoured). */
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
  }
  pendingTimers() { return this.timers.length; }
}
