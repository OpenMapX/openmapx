import { randomUUID } from "node:crypto";
import { DataPublicationUnknown, publishDataChange } from "../execution/worker-scope.js";
import {
  awaitMotisSlot,
  type MotisSlot,
  type MotisSlotLayout,
  requestMotisSlot,
} from "./slot-state.js";
import type { JobContext } from "./types.js";

/** What a transit step needs of its job: its signal and the execution that owns it. */
type TransitOwner = Pick<JobContext, "abortSignal" | "executionContext">;
type SlotOwner = TransitOwner & {
  slotLayout: Pick<MotisSlotLayout, "root" | "slots" | "liveAlias" | "stagingAlias">;
};
export async function assertTransitForward(ctx: TransitOwner): Promise<void> {
  ctx.abortSignal.throwIfAborted();
  if (!ctx.executionContext) throw Error("Durable transit ownership is required");
  await ctx.executionContext.assertForward();
}
export function preserveTransitPending(ctx: TransitOwner, error: unknown): void {
  if (error instanceof DataPublicationUnknown) throw error;
  ctx.abortSignal.throwIfAborted();
}

export async function publishTransitChange<T>(
  ctx: TransitOwner,
  run: () => T | Promise<T>,
): Promise<T> {
  await assertTransitForward(ctx);
  return publishDataChange(async () => {
    await assertTransitForward(ctx);
    return run();
  });
}

/** How long a MOTIS wrapper may take to stop its server and report it. */
const MOTIS_STOP_BUDGET_MS = 3 * 60_000;

/**
 * Points a MOTIS container at `slot` (null: stops it) under the execution's
 * lease and waits until its wrapper confirms, within `budgetMs`.
 */
export async function serveTransitSlot(
  ctx: SlotOwner,
  role: "live" | "staging",
  slot: MotisSlot | null | undefined,
  options: { until: "acted" | "serving"; budgetMs?: number },
) {
  const request = randomUUID().replaceAll("-", "");
  const deadline = Date.now() + (options.budgetMs ?? MOTIS_STOP_BUDGET_MS);
  await publishTransitChange(ctx, () => requestMotisSlot(ctx.slotLayout, role, slot, request));
  return awaitMotisSlot(ctx.slotLayout, role, slot, {
    request,
    until: options.until,
    deadline,
    signal: ctx.abortSignal,
  });
}

/** Stops the staging container and waits until its wrapper reports that nothing runs. */
export function stopTransitStaging(ctx: SlotOwner) {
  return serveTransitSlot(ctx, "staging", null, { until: "acted" });
}
