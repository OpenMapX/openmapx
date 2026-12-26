/** Why a request brought no answer of its own. */
export type RequestGivenUp = "aborted" | "timeout";

/** The requests of one service: each has a time limit, and all can be given up together. */
export class RemoteRequests {
  private readonly inFlight = new Set<AbortController>();

  constructor(private readonly timeoutMs: number) {}

  abortAll(): void {
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
  }

  /**
   * Runs `work` with a signal that ends it. What it resolves to after that is
   * dropped, and `null` stands for a failure: an error is never inspected,
   * because its message can carry a URL with the user's coordinates.
   */
  async run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T | RequestGivenUp | null> {
    const controller = new AbortController();
    this.inFlight.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const givenUp = () => (timedOut ? "timeout" : "aborted");
    try {
      const answer = await work(controller.signal);
      return controller.signal.aborted ? givenUp() : answer;
    } catch {
      return controller.signal.aborted ? givenUp() : null;
    } finally {
      clearTimeout(timer);
      this.inFlight.delete(controller);
    }
  }
}
