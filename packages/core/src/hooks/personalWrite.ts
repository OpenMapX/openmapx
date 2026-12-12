import { onlineManager } from "@tanstack/react-query";
// Fail through the caller's error handler or the application mutation notice.
// A reconnect may carry different session cookies.
export const personalWrite = {
  networkMode: "always",
  retry: false,
  onMutate: () => {
    if (!onlineManager.isOnline()) throw new Error("Saving account data requires a connection");
  },
} as const;
