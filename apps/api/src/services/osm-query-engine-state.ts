import { services } from "@openmapx/core/server";
import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import { resolveSettingValues } from "./settings";

let readRegistry:
  | (() =>
      | {
          services: services.LoadedService[];
          appliedIds: ReadonlySet<string>;
          selectionVerified: boolean;
          engineSeed?: Array<{ serviceId: string; port: number }>;
        }
      | undefined)
  | undefined;
/** The registry installs its live reader without an import cycle. */
export function setOsmQueryRegistryReader(reader: NonNullable<typeof readRegistry>): void {
  readRegistry = reader;
}
let settings = { primaryEngine: "auto", publicFallback: false };

let refreshVersion = 0;
let pendingOptOuts = 0;

/** SQL can commit long before a migration's host apply returns. Hold the
 * opt-out across any concurrent refreshes until we can reread committed rows. */
export function suspendOsmQueryPublicFallback(): () => void {
  pendingOptOuts++;
  recomputeOsmQueryEngineState();
  return () => {
    pendingOptOuts--;
  };
}

/** Close the public leg immediately. Only the newest successful snapshot can reopen it. */
export async function loadOsmQuerySettings(): Promise<void> {
  const version = ++refreshVersion;
  settings.publicFallback = false;
  recomputeOsmQueryEngineState();
  const values = await resolveSettingValues(["osmQuery.primaryEngine", "osmQuery.publicFallback"]);
  if (version !== refreshVersion) return;
  settings = {
    primaryEngine: values["osmQuery.primaryEngine"] as string,
    publicFallback: values["osmQuery.publicFallback"] === true,
  };
  recomputeOsmQueryEngineState();
}

export function recomputeOsmQueryEngineState(): void {
  const registry = readRegistry?.();
  if (!registry) return;
  setOsmQueryEngineState(
    services.osmQueryEngineStateFor(
      registry.services,
      registry.appliedIds,
      {
        ...settings,
        selectionVerified: registry.selectionVerified,
        publicFallback: settings.publicFallback && pendingOptOuts === 0,
      },
      registry.engineSeed,
    ),
  );
}
