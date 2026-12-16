import { createDataManagerTransport } from "@openmapx/core/data-manager-sdk";
import { envString } from "@openmapx/core/server-env";
import { readDataManagerToken } from "@openmapx/core/service-secret-files";
export function dataManagerOptions(signal?: AbortSignal) {
  return {
    signal,
    transport: createDataManagerTransport({
      baseUrl: envString("DATA_MANAGER_URL", "http://localhost:4000"),
      authToken: readDataManagerToken(),
      requestTimeoutMs: 15_000,
      maxJsonBytes: 4 * 1024 * 1024,
    }),
  };
}
