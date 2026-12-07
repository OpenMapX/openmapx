import type { StorageStatus, Unavailable } from "@openmapx/core/storage";
import { ApiOpsError, createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

export const STORAGE_STATUS_CACHE_MS = 60_000;
const STORAGE_INSPECT_TIMEOUT_MS = 15_000;

let cached: { value: StorageStatus; fetchedAtMs: number } | null = null;
let inFlight: Promise<StorageStatus | Unavailable> | null = null;
let cacheGeneration = 0;

export function resetStorageStatusCache(): void {
  cached = null;
  inFlight = null;
  cacheGeneration += 1;
}

async function fetchStorageStatus(generation: number): Promise<StorageStatus | Unavailable> {
  let client: ReturnType<typeof createApiOpsClient>;
  try {
    client = createApiOpsClient();
  } catch {
    return { unavailable: "not-configured" };
  }

  try {
    const value = await executeAndWait(
      client,
      { kind: "host.storage.inspect" },
      createDurableOpsKey("admin.storage.inspect", "current"),
      { signal: AbortSignal.timeout(STORAGE_INSPECT_TIMEOUT_MS) },
    );
    if (generation === cacheGeneration) {
      cached = { value, fetchedAtMs: Date.now() };
    }
    return value;
  } catch (error) {
    if (error instanceof ApiOpsError) {
      return { unavailable: error.errorClass };
    }
    return { unavailable: "unreachable" };
  }
}

export function readStorageStatus(): Promise<StorageStatus | Unavailable> {
  if (cached && Date.now() - cached.fetchedAtMs < STORAGE_STATUS_CACHE_MS) {
    return Promise.resolve(cached.value);
  }
  if (inFlight) {
    return inFlight;
  }
  const generation = cacheGeneration;
  const request = fetchStorageStatus(generation).finally(() => {
    if (inFlight === request) {
      inFlight = null;
    }
  });
  inFlight = request;
  return request;
}
