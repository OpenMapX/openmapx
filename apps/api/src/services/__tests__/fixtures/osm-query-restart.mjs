import {
  getOsmQueryEngineState,
  resolvePlatformEndpoint,
} from "@openmapx/core/utils/platform-endpoints";
import { getServiceRegistry, initServiceRegistryAtBoot } from "../../service-registry.ts";

await initServiceRegistryAtBoot({ info() {}, warn: console.warn });
console.log(
  JSON.stringify({
    enabled: getServiceRegistry().get("overpass")?.enabled,
    endpoint: resolvePlatformEndpoint("overpass"),
    engines: getOsmQueryEngineState().engines,
  }),
);
