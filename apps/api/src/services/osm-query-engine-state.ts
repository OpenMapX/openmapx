import { services } from "@openmapx/core/server";
import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import { resolveSetting } from "./settings";

let readRegistry:
  | (() => { services: services.LoadedService[]; appliedIds: ReadonlySet<string> } | undefined)
  | undefined;
/** The registry installs its live reader without an import cycle. */
export function setOsmQueryRegistryReader(reader: NonNullable<typeof readRegistry>): void {
  readRegistry = reader;
}
let settings = { primaryEngine: "auto", publicFallback: false };

/** Resolve outside registry apply: both registry mutation methods stay synchronous. */
export async function loadOsmQuerySettings(): Promise<void> {
  const [primaryEngine, publicFallback] = await Promise.all([
    resolveSetting("osmQuery.primaryEngine"),
    resolveSetting("osmQuery.publicFallback"),
  ]);
  settings = { primaryEngine: primaryEngine as string, publicFallback: publicFallback as boolean };
}

export function recomputeOsmQueryEngineState(): void {
  const registry = readRegistry?.();
  if (!registry) return;
  setOsmQueryEngineState(
    services.osmQueryEngineStateFor(registry.services, registry.appliedIds, settings),
  );
}
