import { cancelControlExecution, retainControlEffectReceipt } from "@openmapx/core/build-artifacts";
import type { TerminalSettlement } from "./job-table";

/** Only release resolution still records a control effect. The agent has no container writers. */
export function createTerminalSettlement(): TerminalSettlement<void> {
  return {
    async observe() {},
    async cancel({ authority }) {
      if (authority) await cancelControlExecution(authority);
    },
    async settle({ state, updates, handles }) {
      const { authority } = handles;
      if (!authority) throw Error("Original execution authority missing");
      if (state === "succeeded" || state === "failed" || state === "timed_out") {
        const committed = state === "succeeded" && updates.result !== undefined;
        await retainControlEffectReceipt(authority, {
          outcome: committed ? "committed" : "unknown",
          publication: committed ? "committed" : "unknown",
          receipt: committed
            ? { kind: "ops-result", result: updates.result }
            : { kind: "unresolved" },
        });
      }
      return { state, updates };
    },
  };
}
