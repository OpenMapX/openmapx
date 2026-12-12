import { services } from "@openmapx/core/server";
import {
  enablePublicOverpassPolicy,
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

let pendingOptOuts = 0;
let uncertainOptOut: symbol | undefined;

export function isPublicOverpassSuspended(): boolean {
  return pendingOptOuts > 0 || uncertainOptOut !== undefined;
}

/**
 * An ordinary SELECT can still see the previous row after a lost COMMIT
 * acknowledgement. Only a later successful upsert of the same key serializes
 * with that transaction. Never let an overlapping save clear a newer hold.
 */
export async function withOsmQuerySettingsWrite<T>(
  changes: Readonly<Record<string, unknown>>,
  save: () => Promise<T>,
  outcome: (result: T) => "committed" | "conflict" | "unknown",
  warn: (error: unknown) => void,
  failureOutcome?: () => "committed" | "conflict" | "unknown",
): Promise<T> {
  if (!Object.keys(changes).some((key) => key.startsWith("osmQuery."))) return save();
  const permission = changes["osmQuery.allowPublicOverpass"];
  const previousHold = uncertainOptOut;
  if (permission === false) {
    pendingOptOuts++;
    recomputeOsmQueryEngineState();
  }
  let saved: ReturnType<typeof outcome> = "unknown";
  try {
    const result = await save();
    saved = outcome(result);
    return result;
  } catch (error) {
    saved = failureOutcome?.() ?? "unknown";
    throw error;
  } finally {
    if (permission === false) {
      pendingOptOuts--;
      if (saved === "unknown") uncertainOptOut = Symbol();
    }
    if (
      typeof permission === "boolean" &&
      saved === "committed" &&
      previousHold === uncertainOptOut
    )
      uncertainOptOut = undefined;
    // Reload even on a host failure after SQL commit. A failed read closes
    // public access without masking the original write outcome.
    try {
      await loadOsmQuerySettings();
    } catch (error) {
      warn(error);
    }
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
  enablePublicOverpassPolicy();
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
        allowPublicOverpass: settings.allowPublicOverpass && !isPublicOverpassSuspended(),
      },
      seed,
    ),
  );
}
