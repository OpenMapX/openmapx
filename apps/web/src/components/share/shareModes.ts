import type { OwnerShare } from "@openmapx/core";

/** The names and explanations of the link types, in the `share` messages. */
export const SHARE_MODES = {
  live: { label: "modeLive", hint: "modeLiveHint" },
  snapshot: { label: "modeSnapshot", hint: "modeSnapshotHint" },
  invite: { label: "modeInvite", hint: "modeInviteHint" },
} as const satisfies Record<OwnerShare["mode"], { label: string; hint: string }>;
