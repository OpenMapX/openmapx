/** Any moment does; the fixtures of a trip lie just before it. */
export const FAKE_CLOCK_START_MS = 1_700_000_100_000;

/** Time that moves only when a test moves it, with the timers waiting on it. */
export class FakeClock {
  private timers: Array<{ dueAtMs: number; callback: () => void }> = [];
  /**
   * Whether JavaScript timers fire as time passes. Android pauses them while
   * the app is in the background, even with a foreground service running.
   */
  timersPaused = false;

  constructor(private value: number = FAKE_CLOCK_START_MS) {}

  readonly now = (): number => this.value;

  readonly schedule = (callback: () => void, delayMs: number): (() => void) => {
    const timer = { dueAtMs: this.value + Math.max(0, delayMs), callback };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((entry) => entry !== timer);
    };
  };

  /** The user or the network corrects the clock; a running timer still takes as long as before. */
  setBack(ms: number): void {
    this.value -= ms;
    for (const timer of this.timers) timer.dueAtMs -= ms;
  }

  /** A killed process takes its timers with it; the clock itself carries on. */
  dropTimers(): void {
    this.timers = [];
  }

  /** Timers that have not fired or been cancelled. */
  get pendingTimers(): number {
    return this.timers.length;
  }

  /**
   * Moves time forward, firing each timer that falls due at its own instant and
   * in due order. Work a timer queues still has to be awaited, as with a real one.
   */
  advance(ms: number): void {
    const target = this.value + ms;
    for (;;) {
      if (this.timersPaused) break;
      const next = this.timers
        .filter((timer) => timer.dueAtMs <= target)
        .sort((a, b) => a.dueAtMs - b.dueAtMs)[0];
      if (!next) break;
      this.timers = this.timers.filter((timer) => timer !== next);
      this.value = Math.max(this.value, next.dueAtMs);
      next.callback();
    }
    this.value = target;
  }
}
