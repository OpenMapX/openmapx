import { createManagedTimeout } from "@/lib/timers";

/**
 * Repeats a map-only refresh while the page is visible, and returns how to stop.
 *
 * A refresh that falls due while the page is hidden runs once, when the page is
 * shown again. Navigation and background work have separate lifetimes.
 */
export function repeatInForeground(refresh: () => void, intervalMs: number): () => void {
  const timer = createManagedTimeout();
  let dueAt = Date.now() + intervalMs;

  const schedule = () => {
    if (document.visibilityState === "hidden") timer.cancel();
    else timer.schedule(run, Math.max(0, dueAt - Date.now()));
  };
  const run = () => {
    dueAt = Date.now() + intervalMs;
    schedule();
    refresh();
  };

  schedule();
  document.addEventListener("visibilitychange", schedule);
  return () => {
    timer.cancel();
    document.removeEventListener("visibilitychange", schedule);
  };
}
