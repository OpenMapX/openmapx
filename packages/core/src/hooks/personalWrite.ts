import { onlineManager } from "@tanstack/react-query";

/** Bind each request to the account that supplied its data or cache key. */
export function expectedOwner(owner: string | false | null | undefined) {
  if (!owner) throw new Error("Account data requires a known session");
  return { headers: { "x-openmapx-expected-user": owner } };
}

// Fail through the caller's error handler or the application mutation notice.
// A reconnect may carry different session cookies.
export const personalWrite = {
  networkMode: "always",
  retry: false,
  onMutate: () => {
    if (!onlineManager.isOnline()) throw new Error("Saving account data requires a connection");
  },
} as const;
