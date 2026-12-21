import { createHash } from "node:crypto";
import { imageryDatasetSchema, type MapConfig } from "@openmapx/core/map-config";
import { envString } from "@openmapx/core/server-env";
import { processLogger } from "../process-logger";
import { approvalCode } from "../services/provider-policy";
import {
  resolveSetting,
  resolveSettingValues,
  SecretSettingUnreadableError,
} from "../services/settings";

type MapSettings = Pick<
  MapConfig,
  "hostedBasemapProvider" | "localQueriesOnly" | "onlineVectors" | "imagery"
> & {
  maptilerApiKey: string;
  hostedFallback: boolean;
};

const closed: MapSettings = {
  hostedBasemapProvider: "auto",
  localQueriesOnly: true,
  onlineVectors: false,
  hostedFallback: false,
  imagery: { available: false, reason: "policy-unavailable" },
  maptilerApiKey: "",
};

// No reviewed permission yet for either proxy transport. UI and legacy byte
// routes must stay closed together, independent of any other product's grant.
export const terrainPolicy = { available: false, reason: "unqualified" } as const;
export const cyclingPolicy = { available: false, reason: "unqualified" } as const;
let generation = 0;
let warnedUnreadableKey = false;

export function invalidateMapSettings(): void {
  generation++;
}

function operatorDataset() {
  try {
    return imageryDatasetSchema.safeParse(JSON.parse(envString("OPERATOR_IMAGERY", ""))).data;
  } catch {
    return undefined;
  }
}

async function resolveMapSettings(): Promise<MapSettings> {
  const values = await resolveSettingValues([
    "dataUse.localQueriesOnly",
    "dataUse.approvedSources",
    "basemap.provider",
    "basemap.onlineApproved",
    "basemap.hostedFallback",
    "basemap.imagery",
    "maptiler.satelliteProxyApproved",
  ]);
  const localOnly = values["dataUse.localQueriesOnly"] !== false;
  const onlineVectors =
    !localOnly &&
    values["basemap.provider"] === "openfreemap" &&
    values["basemap.onlineApproved"] === true;
  const result: MapSettings = {
    hostedBasemapProvider: onlineVectors ? "openfreemap" : "auto",
    localQueriesOnly: localOnly,
    onlineVectors,
    hostedFallback: onlineVectors && values["basemap.hostedFallback"] === true,
    imagery: { available: false, reason: "unconfigured" },
    maptilerApiKey: "",
  };

  const endpoint = values["basemap.imagery"];
  if (endpoint !== "operator" && endpoint !== "maptiler") return result;
  if (endpoint === "maptiler") {
    if (localOnly || values["maptiler.satelliteProxyApproved"] !== true) {
      result.imagery = { available: false, reason: localOnly ? "local-only" : "unqualified" };
      return result;
    }
    try {
      const key = await resolveSetting("maptiler.apiKey");
      if (typeof key === "string") result.maptilerApiKey = key.trim();
    } catch (err) {
      if (!(err instanceof SecretSettingUnreadableError)) throw err;
      if (!warnedUnreadableKey) {
        warnedUnreadableKey = true;
        processLogger.warn({ component: "map-settings" }, "The stored MapTiler key is unusable");
      }
    }
    if (!result.maptilerApiKey) return result;
    const code = approvalCode("maptiler-satellite", result.maptilerApiKey);
    if (
      !String(values["dataUse.approvedSources"] ?? "")
        .split(",")
        .some((entry) => entry.trim() === code)
    ) {
      result.maptilerApiKey = "";
      result.imagery = { available: false, reason: "unqualified" };
      return result;
    }
  }

  const dataset =
    endpoint === "operator"
      ? operatorDataset()
      : imageryDatasetSchema.parse({
          id: "satellite-v2",
          credit: "© MapTiler",
          bounds: [-180, -85.051129, 180, 85.051129],
          tileSize: 256,
          maxZoom: 20,
        });
  if (dataset) {
    // A public revision of the immutable data identifier and notices only.
    // Bind hosted requests to an opaque, domain-separated account generation.
    const revision = createHash("sha256")
      .update(
        JSON.stringify([
          1,
          endpoint,
          dataset,
          endpoint === "maptiler" ? approvalCode("tiles", result.maptilerApiKey) : null,
        ]),
      )
      .digest("hex")
      .slice(0, 24);
    result.imagery = { ...dataset, available: true, endpoint, revision };
  }
  return result;
}

/** One authoritative read per decision. Never reuse a previous grant on failure. */
export async function loadMapSettings(): Promise<MapSettings> {
  const version = generation;
  const result = await resolveMapSettings().catch(() => closed);
  return version === generation ? result : closed;
}

export async function resolveSatelliteTileKey(path: string, revision: unknown): Promise<string> {
  const match = /^tiles\/satellite-v2\/(\d{1,2})\/\d+\/\d+\.jpg$/.exec(path);
  if (!match || typeof revision !== "string") return "";
  const { imagery, maptilerApiKey } = await loadMapSettings();
  return imagery.available &&
    imagery.endpoint === "maptiler" &&
    revision === imagery.revision &&
    Number(match[1]) <= imagery.maxZoom
    ? maptilerApiKey
    : "";
}
