import { type BridgeClient, PREPARE_TIMEOUT_MS } from "./bridgeClient";

interface PendingBridge {
  promise: Promise<BridgeClient>;
  resolve: (client: BridgeClient) => void;
  reject: (error: Error) => void;
  settled: boolean;
}

let activeClient: BridgeClient | null = null;
let failure: Error | null = null;
let pending: PendingBridge | null = null;

function ensurePending(): PendingBridge {
  if (!pending) {
    let resolve!: (client: BridgeClient) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<BridgeClient>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Prevent unhandled rejections if no consumer awaits during a failed boot.
    promise.catch(() => {});
    pending = { promise, resolve, reject, settled: false };
  }
  return pending;
}

/** Called by `MobileRuntimeProvider` when a shell document begins its handshake. */
export function beginShellArchiveBridge(): void {
  activeClient = null;
  failure = null;
  // Child effects may already be waiting before the provider starts.
  if (pending?.settled) pending = null;
}

/** Publishes the negotiated bridge once the shell advertises `nativeArchiveStore`. */
export function resolveShellArchiveBridge(client: BridgeClient): void {
  activeClient = client;
  failure = null;
  if (pending && !pending.settled) {
    pending.settled = true;
    pending.resolve(client);
  }
}

/** Fails waiters when the shell handshake fails, is incompatible, or lacks archive storage. */
export function rejectShellArchiveBridge(error: Error): void {
  activeClient = null;
  failure = error;
  if (pending && !pending.settled) {
    pending.settled = true;
    pending.reject(error);
  }
}

/** Clears the document's bridge registration on unmount or test teardown. */
export function clearShellArchiveBridge(): void {
  if (pending && !pending.settled) {
    pending.settled = true;
    pending.reject(new Error("native archive bridge closed"));
  }
  activeClient = null;
  failure = null;
  pending = null;
}

/**
 * Waits for the mounted shell's negotiated bridge client.
 *
 * Non-React storage callers (map startup, settings) may run before the shell
 * handshake finishes; waiting here avoids racing `web.hello` while bounding
 * how long a broken shell can stall storage calls.
 */
export async function waitForShellArchiveBridge(
  timeoutMs = PREPARE_TIMEOUT_MS,
): Promise<BridgeClient> {
  if (activeClient) return activeClient;
  if (failure) throw failure;
  const waiter = ensurePending();
  return await new Promise<BridgeClient>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new Error("native archive bridge handshake timed out"));
    }, timeoutMs);
    waiter.promise.then(
      (client) => {
        globalThis.clearTimeout(timer);
        resolve(client);
      },
      (error) => {
        globalThis.clearTimeout(timer);
        reject(error);
      },
    );
  });
}
