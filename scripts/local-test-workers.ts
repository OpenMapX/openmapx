import { availableParallelism, loadavg } from "node:os";

/**
 * How many test workers a local run starts. Vitest alone would take every core
 * but one. Several agents, editors and builds usually share a developer's
 * machine, and each of their test runs would claim all of it: tests then time
 * out and memory runs short. A run takes the share of the cores that the load
 * already on them leaves, so an idle machine still gives it nearly all.
 */
export function localTestWorkers(
  cores: number = availableParallelism(),
  // The one-minute load average, zero on Windows.
  load: number = loadavg()[0] ?? 0,
): number {
  const share = cores ** 2 / (cores + Math.max(0, load));
  return Math.max(1, Math.min(cores - 1, Math.max(2, Math.round(share))));
}
