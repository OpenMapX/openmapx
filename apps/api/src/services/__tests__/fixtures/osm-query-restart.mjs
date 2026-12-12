import { mock } from "node:test";
import { OpsClient, opsOperationSchema, parseReceivedOpsResult } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  getOsmQueryEngineState,
  resolvePlatformEndpoint,
} from "@openmapx/core/utils/platform-endpoints";
import { getServiceRegistry, initServiceRegistryAtBoot } from "../../service-registry.ts";

// Substitute only the agent transport. Read the actual committed generation,
// with no community inventory available and no state from the previous API.
mock.method(OpsClient.prototype, "execute", (raw) => {
  const operation = opsOperationSchema.parse(raw);
  if (
    operation.kind !== "configuration.inspect" ||
    !operation.includeServiceSelection ||
    !process.argv[2]
  )
    throw new Error("Agent unavailable");
  const value = services.inspectAppliedConfiguration(process.argv[2], operation);
  return {
    execution: "sync",
    kind: operation.kind,
    value: parseReceivedOpsResult(operation.kind, value),
  };
});
await initServiceRegistryAtBoot({ info() {}, warn: console.warn });
console.log(
  JSON.stringify({
    enabled: getServiceRegistry().get("overpass")?.enabled,
    endpoint: resolvePlatformEndpoint("overpass"),
    engines: getOsmQueryEngineState().engines,
  }),
);
