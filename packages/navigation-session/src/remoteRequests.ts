import { isUpdateRequired } from "./apiErrors";

/** Why a request brought no answer. */
export type RequestFailure = "aborted" | "timeout" | "network" | "update-required";

/** The requests of one service: each has a time limit, and all can be given up together. */
export class RemoteRequests {
  private readonly inFlight = new Set<AbortController>();

  constructor(private readonly timeoutMs: number) {}

  abortAll(): void {
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
  }

  /**
   * Runs `work` with a signal that ends it. Work that still answers when its
   * time is up is heard; work that was given up is not. An error is never
   * inspected beyond its status, because its message can carry a URL with the
   * user's coordinates.
   */
  async run<T extends object>(
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | RequestFailure> {
    const controller = new AbortController();
    this.inFlight.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const givenUp = () => controller.signal.aborted && !timedOut;
    try {
      const answer = await work(controller.signal);
      return givenUp() ? "aborted" : answer;
    } catch (error) {
      if (givenUp()) return "aborted";
      if (timedOut) return "timeout";
      return isUpdateRequired(error) ? "update-required" : "network";
    } finally {
      clearTimeout(timer);
      this.inFlight.delete(controller);
    }
  }
}
