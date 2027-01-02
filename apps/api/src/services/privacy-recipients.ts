import { parsePrivacyNotice } from "@openmapx/core/legal";
import type { PublicLegalConfig } from "@openmapx/core/server-api";
import {
  getOsmQueryEngineState,
  resolvePlatformEndpoint,
} from "@openmapx/core/utils/platform-endpoints";
import { asksProvider, type IntegrationDataSource } from "@openmapx/integration-framework";
import {
  type EngineIntegration,
  endpointKeys,
  engineUrlError,
  resolveEngine,
} from "../utils/engine-endpoints";
import { hasEnteredAddress, hasOwnedService } from "../utils/integration-http-policy";
import { asksWithCurrentSettings } from "./integration-recipients";
import { onlineAllowed, providerActive, sourceAllowed } from "./provider-access";

interface Owner extends EngineIntegration {
  enabled: boolean;
  strings?: Record<string, Record<string, unknown>>;
  manifest: EngineIntegration["manifest"] & {
    dataSources?: readonly Pick<
      IntegrationDataSource,
      "sourceId" | "endUserExposure" | "requests" | "requiredConfigKeys"
    >[];
    runtimeDataSources?: boolean;
  };
  resolvedServices?: Record<string, { enabled: boolean; url: string }>;
  disclosures?: readonly { type: string; localActive?: boolean }[];
}

/** Local search can still leave this machine. Only publish the presence of
 * the separate model, never its address, credential or configuration. */
function hasSeparateLocalAi(owner: Owner): boolean {
  if (
    !owner.isBuiltIn ||
    owner.id !== "search-nlp" ||
    !owner.disclosures?.some((d) => d.type === "ai-search" && d.localActive)
  )
    return false;
  const { providers, compatibleApiKey } = owner.config;
  return (
    Array.isArray(providers) &&
    providers.some((p) => {
      if (typeof p?.baseURL !== "string" || !p.baseURL.trim()) return false;
      return (
        p.type === "ollama" ||
        (p.type === "openai-compatible" &&
          p.local === true &&
          (p.credential === "none" || !!compatibleApiKey))
      );
    })
  );
}

// Name software only. An operator-controlled base URL, path or hostname is private
// configuration and does not establish a recipient company or country.
const engineNames = new Map([
  ["photon", "Photon"],
  ["nominatim", "Nominatim"],
  ["pelias", "Pelias"],
  ["osrm", "OSRM"],
  ["valhalla", "Valhalla"],
  ["brouter", "BRouter"],
  ["otp", "OpenTripPlanner"],
]);

type Snapshot = NonNullable<PublicLegalConfig["runtime"]>;

export function privacyRecipients(
  owners: readonly Owner[],
  { externalElevation = false } = {},
): Pick<
  Snapshot,
  | "recipients"
  | "disabledNotices"
  | "controlledEngines"
  | "separateLocalAi"
  | "remoteQueryIntegrations"
> {
  const recipients: Snapshot["recipients"] = [];
  const disabledNotices: Snapshot["disabledNotices"] = [];
  const separateEngines = new Set<string>();
  const remoteQueryIntegrations: string[] = [];
  let separateLocalAi = false;
  // Elevation and OSM queries have their own endpoint selections, independent
  // of routing and place search integrations. Managed services take priority.
  if (externalElevation) separateEngines.add("Valhalla");
  const osm = getOsmQueryEngineState();
  if (osm.selectionVerified && osm.dispatch && !osm.engines.length) {
    const engine = resolvePlatformEndpoint("overpass");
    if (engine?.source === "operator" && !engineUrlError(engine.url))
      separateEngines.add("Overpass");
  }
  for (const owner of owners) {
    if (!owner.enabled) {
      // Disabled features can leave retained data. Only project validated
      // public copy, never the rest of a disabled extension's registry entry.
      const strings = Object.fromEntries(
        Object.entries(owner.strings ?? {}).flatMap(([lang, catalog]) => {
          const privacyNotice = parsePrivacyNotice(catalog.privacyNotice);
          return privacyNotice ? [[lang, { privacyNotice: { ...privacyNotice } }]] : [];
        }),
      );
      if (Object.keys(strings).length) disabledNotices.push({ id: owner.id, strings });
      continue;
    }
    if (hasSeparateLocalAi(owner)) separateLocalAi = true;
    if (owner.isBuiltIn) {
      for (const key of endpointKeys(owner).keys()) {
        const name = engineNames.get(key);
        if (!name) continue;
        const engine = resolveEngine(owner, key);
        if (
          engine &&
          (engine.source === "setting" || engine.source === "operator") &&
          !engineUrlError(engine.url)
        ) {
          separateEngines.add(name);
        }
      }
    }
    const ownService = !owner.isBuiltIn && hasOwnedService(owner);
    // The suppliers of a runtime catalogue are credits. The recipient of the
    // queries is the server the administrator entered for the extension.
    if (
      !owner.isBuiltIn &&
      owner.manifest.runtimeDataSources &&
      !ownService &&
      hasEnteredAddress(owner) &&
      onlineAllowed()
    )
      remoteQueryIntegrations.push(owner.id);
    const active = providerActive(owner.id);
    const sources = (owner.manifest.dataSources ?? [])
      .filter((source) => {
        const exposure = source.endUserExposure;
        if (exposure === "build-time") return false;
        // An installed extension runs in the browser too. Server transport
        // restrictions, including local-only mode, cannot rule out these requests.
        if (!owner.isBuiltIn && (exposure === "direct" || exposure === "mixed")) return true;
        if ((source.requests ?? "query") !== "query" || !asksProvider(source)) return false;
        // An extension can forward queries through its own service. Only
        // the first hop is subject to this host's settings.
        if (ownService) return exposure === "proxied";
        if (!owner.isBuiltIn && owner.manifest.runtimeDataSources) return false;
        return active && sourceAllowed(source.sourceId) && asksWithCurrentSettings(owner, source);
      })
      .map((s) => s.sourceId);
    if (sources.length) recipients.push({ id: owner.id, sources });
  }
  return {
    recipients,
    disabledNotices,
    ...(separateEngines.size ? { controlledEngines: [...separateEngines].sort() } : {}),
    ...(separateLocalAi ? { separateLocalAi } : {}),
    ...(remoteQueryIntegrations.length ? { remoteQueryIntegrations } : {}),
  };
}
