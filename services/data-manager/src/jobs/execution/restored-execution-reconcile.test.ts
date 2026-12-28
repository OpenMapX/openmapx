import { describe, expect, it, vi } from "vitest";
import { createDataExecutionRuntime } from "./runtime.js";
import type { DataExecutionStore } from "./store.js";

/** The shape a restore leaves behind for an execution that was in progress. */
function closedByRestore(status: "failed" | "succeeded") {
  const id = "00000000-0000-4000-8000-000000000008";
  return {
    trigger: "cron",
    triggeredByUserId: null,
    execution: { executionId: id, operationKey: `opk1_${"b".repeat(20)}` },
    status: {
      id,
      status,
      publication: "not_started",
      cancellationRequestedAt: null,
      deadlineAt: 100,
    },
    input: {},
    operationFingerprint: "b".repeat(64),
    requestedDeadlineAt: null,
    parent: null,
    version: 4,
    finishedAt: 1,
  };
}

describe("reconciling an execution closed by a restore", () => {
  it.each(["failed", "succeeded"] as const)(
    "never moves a terminal %s execution back to interrupted or unknown",
    async (status) => {
      const checkpoint = vi.fn();
      const finalize = vi.fn();
      const dispatch = vi.fn();
      // Nothing restores the control records of such an execution.
      const inspect = vi.fn(async () => closedByRestore(status));
      const store = {
        controlJournal: {},
        listUnsettled: async () => [closedByRestore(status)],
        inspect,
        checkpoint,
        finalize,
      } as unknown as DataExecutionStore;
      const runtime = createDataExecutionRuntime({ store, dispatch });
      await runtime.reconcile();
      await vi.waitFor(() => expect(inspect).toHaveBeenCalled());
      await runtime.close();
      expect(checkpoint).not.toHaveBeenCalled();
      expect(finalize).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
});
