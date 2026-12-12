import { services } from "@openmapx/core/server";
import {
  parseOsmQueryEngineSeed,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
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
let settings = { primaryEngine: "auto", allowPublicOverpass: false };

let refreshVersion = 0;
let readFailed = false;

export function didOsmQuerySettingsReadFail(): boolean {
  return readFailed;
}

/** A migration can commit settings even if applying them on the host fails. */
export async function withOsmQuerySettingsWrite<T>(
  keys: string[],
  save: () => Promise<T>,
  warn: (error: unknown) => void,
): Promise<T> {
  try {
    return await save();
  } finally {
    if (keys.some((key) => key.startsWith("osmQuery."))) await loadOsmQuerySettings().catch(warn);
  }
}

/** Close the public leg immediately. Only the newest successful snapshot can reopen it. */
export async function loadOsmQuerySettings(): Promise<void> {
  const version = ++refreshVersion;
  settings.allowPublicOverpass = false;
  recomputeOsmQueryEngineState();
  const values = await resolveSettingValues([
    "osmQuery.primaryEngine",
    "osmQuery.allowPublicOverpass",
  ]).catch((error: unknown) => {
    if (version === refreshVersion) readFailed = true;
    throw error;
  });
  if (version !== refreshVersion) return;
  readFailed = false;
  settings = {
    primaryEngine: values["osmQuery.primaryEngine"] as string,
    allowPublicOverpass: values["osmQuery.allowPublicOverpass"] === true,
  };
  recomputeOsmQueryEngineState();
}

export function recomputeOsmQueryEngineState(): void {
  const registry = readRegistry?.();
  const seed = registry ? registry.engineSeed : parseOsmQueryEngineSeed(process.env);
  setOsmQueryEngineState(
    services.osmQueryEngineStateFor(
      registry?.services ?? [],
      registry?.appliedIds ?? new Set(seed?.map(({ serviceId }) => serviceId)),
      {
        ...settings,
        selectionVerified: registry?.selectionVerified ?? false,
      },
      seed,
    ),
  );
}
