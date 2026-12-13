type BulkServiceAction = "start" | "stop" | "restart" | "build";

/** The persisted job and its producers must accept the same actions as the route. */
export function isBulkServiceAction(action: unknown): action is BulkServiceAction {
  return action === "start" || action === "stop" || action === "restart" || action === "build";
}

export function requireBulkServiceAction(action: unknown) {
  if (!action) throw new Error("Missing bulk service action");
  if (!isBulkServiceAction(action)) throw new Error("Unsupported bulk service action");
  return action;
}
