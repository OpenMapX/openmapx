const localLocks = new Set<string>();

/**
 * Downloads may wait for another tab. A removal must fail promptly if busy
 * so it cannot run after the user has left the confirmation dialog. So must
 * storing an area's names, which can be read from its archive again.
 */
export async function withOfflinePackageLock<T>(
  packageId: string,
  operation: "download" | "remove" | "store-names",
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks) {
    const options: LockOptions = { mode: "exclusive" };
    if (operation !== "download") options.ifAvailable = true;
    else if (signal) options.signal = signal;
    return await locks.request(`openmapx-offline-package:${packageId}`, options, async (lock) => {
      if (!lock) throw new Error("Offline package is busy");
      return await task();
    });
  }

  // Without Web Locks we can still exclude conflicting work in this tab.
  if (localLocks.has(packageId)) throw new Error("Offline package is busy");
  localLocks.add(packageId);
  try {
    return await task();
  } finally {
    localLocks.delete(packageId);
  }
}
