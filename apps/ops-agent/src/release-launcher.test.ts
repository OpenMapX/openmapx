import { expect, it, vi } from "vitest";
import { scheduleReadyTasks } from "./release-launcher";

it.each(["done", "busy"] as const)(
  "observes release status once per tick with %s retention",
  async (outcome) => {
    vi.useFakeTimers();
    try {
      const prune = vi.fn(async () => outcome);
      const observe = vi.fn(async () => {});
      scheduleReadyTasks(prune, observe);
      expect(observe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(7205000);
      expect(prune).toHaveBeenCalledTimes(outcome === "busy" ? 3 : 1);
      expect(observe).toHaveBeenCalledTimes(1442);
    } finally {
      vi.useRealTimers();
    }
  },
);
