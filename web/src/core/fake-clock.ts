import type { Cancellable, Clock } from './platform.ts';

/** A clock that only moves when told to. Tasks due at the same time run in the order scheduled. */
export class FakeClock implements Clock {
  time: number;
  private tasks: { at: number; id: number; run: () => void }[] = [];
  private nextId = 0;

  constructor(time = 1_766_188_800_000) {
    this.time = time;
  }

  now() {
    return this.time;
  }

  schedule(delayMs: number, run: () => void): Cancellable {
    const t = { at: this.time + Math.max(0, delayMs), id: this.nextId++, run };
    this.tasks.push(t);
    return { cancel: () => (this.tasks = this.tasks.filter((x) => x !== t)) };
  }

  /** Moves time forward, running every task that falls due on the way (including ones they schedule). */
  advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      let next: (typeof this.tasks)[number] | undefined;
      for (const t of this.tasks) if (t.at <= end && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
      if (!next) break;
      this.tasks = this.tasks.filter((x) => x !== next);
      this.time = next.at;
      next.run();
    }
    this.time = end;
  }

  /** Runs everything due now. */
  runDue() {
    this.advance(0);
  }

  get pending() {
    return this.tasks.length;
  }
}
