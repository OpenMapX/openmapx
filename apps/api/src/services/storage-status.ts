import type { StorageStatus, Unavailable } from "@openmapx/core/storage";
import { hostStatus } from "./admin-ops";
export async function readStorageStatus(): Promise<StorageStatus | Unavailable> {
  return hostStatus()?.storage ?? { unavailable: "unreachable" };
}
