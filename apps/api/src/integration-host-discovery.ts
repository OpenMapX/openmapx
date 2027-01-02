import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type IntegrationManifest,
  type IntegrationStrings,
  type LoadedIntegration,
  validateManifest,
} from "@openmapx/integration-framework";
import { parseLicensing } from "@openmapx/mobility-core/licensing";
import type { FastifyInstance } from "fastify";
import { readIntegrationFile, setVerifiedIntegrationFiles } from "./integration-files";
import { processLogger } from "./process-logger";
import type { ManifestDataSource } from "./services/attribution/types";
import { isAddressField } from "./utils/integration-http-policy";
import { getSecretFields } from "./utils/validate-config-body";

export type IntegrationDirectoryInput = string | { directory: string; isBuiltIn: boolean };

export type NormalizedIntegrationDirectory = { directory: string; isBuiltIn: boolean };

export function normalizeIntegrationDirs(
  dirs: IntegrationDirectoryInput[],
): NormalizedIntegrationDirectory[] {
  return dirs.map((entry) =>
    typeof entry === "string"
      ? { directory: entry, isBuiltIn: !entry.includes("custom_integrations") }
      : entry,
  );
}

/** An installed integration recorded as intact, with the digests of its files. */
export interface AgentInstalledIntegration {
  integrationId: string;
  /** Trusted owner recorded by the agent, never read from the integration manifest. */
  extensionId?: string | null;
  files: ReadonlyArray<{ path: string; sha256: string }>;
}

/**
 * app.ts supplies installed integrations from verified records. Only an
 * explicitly trusted development checkout scans directories without them.
 */
let installedIntegrationResolver:
  | (() => Promise<readonly AgentInstalledIntegration[] | null>)
  | null = null;

let loadExtension: ((id: string, integrationId: string) => Promise<boolean>) | undefined;

export function setInstalledIntegrationResolver(
  fn: (() => Promise<readonly AgentInstalledIntegration[] | null>) | null,
  gate?: typeof loadExtension,
): void {
  loadExtension = gate;
  installedIntegrationResolver = fn;
}

export function getExtensionLoadGate(): typeof loadExtension {
  return loadExtension;
}

async function resolveInstalledIntegrations(
  log?: FastifyInstance["log"],
): Promise<readonly AgentInstalledIntegration[] | null> {
  if (!installedIntegrationResolver) return null;
  try {
    return await installedIntegrationResolver();
  } catch (error) {
    // Unknown is not "scan the directory": load none of them.
    log?.warn(error, "Installed integrations are unavailable; none are loaded");
    return [];
  }
}

function parseManifest(bytes: Buffer | null): Record<string, unknown> | null {
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString("utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * An installed integration with one address setting gets the credential field
 * the built-in engines have, so an administrator can protect that server with
 * a token without the extension having to support it. The host alone sends
 * the value, and only to the address entered.
 */
function withEndpointAuthorization(manifest: Record<string, unknown>): Record<string, unknown> {
  const configSchema = manifest.configSchema as
    | { properties?: Record<string, Record<string, unknown> | undefined> }
    | undefined;
  const properties = configSchema?.properties;
  if (!properties || typeof properties !== "object" || "endpointAuthorization" in properties)
    return manifest;
  const addresses = Object.values(properties).filter((field) => isAddressField(field));
  if (addresses.length !== 1) return manifest;
  return {
    ...manifest,
    configSchema: {
      ...configSchema,
      properties: {
        ...properties,
        endpointAuthorization: {
          type: "string",
          title: "Endpoint authorization",
          description: `Optional. The complete Authorization header value, for example Bearer followed by the token. Sent only to the address in ${typeof addresses[0]?.title === "string" ? addresses[0].title : "the address setting"}.`,
          "x-openmapx-secret": true,
        },
      },
    },
  };
}

export type DiscoveredManifest = {
  manifest: Record<string, unknown>;
  directory: string;
  isBuiltIn: boolean;
  extensionId?: string | null;
};

export async function discoverManifests(
  dirs: NormalizedIntegrationDirectory[],
  log?: FastifyInstance["log"],
): Promise<DiscoveredManifest[]> {
  const results: DiscoveredManifest[] = [];

  // Verify every installed file against its recorded digest before loading it.
  const installed = dirs.some((dir) => !dir.isBuiltIn)
    ? await resolveInstalledIntegrations(log)
    : null;
  const verifiedRoots = installed
    ? dirs.filter((dir) => !dir.isBuiltIn).map((dir) => dir.directory)
    : [];
  const verified = new Map<string, AgentInstalledIntegration["files"]>();
  for (const root of verifiedRoots) {
    for (const entry of installed ?? [])
      verified.set(resolve(root, entry.integrationId), entry.files);
  }
  setVerifiedIntegrationFiles(verifiedRoots, verified);

  for (const { directory: baseDir, isBuiltIn } of dirs) {
    if (!isBuiltIn && installed) {
      for (const { integrationId, extensionId } of installed) {
        const directory = resolve(baseDir, integrationId);
        const manifest = parseManifest(readIntegrationFile(directory, "manifest.json"));
        if (!manifest) {
          log?.warn(
            { integrationId },
            `Skipping installed integration ${integrationId}: its manifest.json is not the one the operations agent installed`,
          );
          continue;
        }
        results.push({
          manifest: withEndpointAuthorization(manifest),
          directory,
          isBuiltIn,
          extensionId,
        });
      }
      continue;
    }
    if (!existsSync(baseDir)) continue;

    const entries = readdirSync(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith("_")) continue;
      const manifestPath = join(baseDir, entry.name, "manifest.json");
      if (!existsSync(manifestPath)) continue;

      try {
        const raw = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
        results.push({
          manifest: isBuiltIn ? raw : withEndpointAuthorization(raw),
          directory: resolve(baseDir, entry.name),
          isBuiltIn,
        });
      } catch {
        // skip invalid JSON
      }
    }
  }

  return results;
}

export function loadStrings(directory: string): IntegrationStrings {
  const stringsDir = join(directory, "strings");
  const strings: IntegrationStrings = {};
  if (!existsSync(stringsDir)) return strings;
  try {
    for (const file of readdirSync(stringsDir)) {
      if (!file.endsWith(".json")) continue;
      const locale = file.replace(".json", "");
      const bytes = readIntegrationFile(directory, join("strings", file));
      if (!bytes) continue;
      const content = JSON.parse(bytes.toString("utf-8"));
      if (content && typeof content === "object") {
        strings[locale] = content;
      }
    }
  } catch {
    // skip unreadable strings
  }
  return strings;
}

export function topologicalSort(entries: DiscoveredManifest[]): DiscoveredManifest[] {
  const byId = new Map<string, DiscoveredManifest>();
  for (const entry of entries) {
    const id = entry.manifest.id as string;
    if (!id) continue;

    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, entry);
      continue;
    }

    if (!existing.isBuiltIn && entry.isBuiltIn) {
      byId.set(id, entry);
      processLogger.warn(
        { component: "integration-host", integrationId: id },
        "Ignoring a duplicate integration id: the community integration was replaced by the built-in integration",
      );
      continue;
    }

    const reason =
      existing.isBuiltIn && !entry.isBuiltIn
        ? "community integration was ignored in favor of the built-in integration"
        : "the later integration was ignored";
    processLogger.warn(
      { component: "integration-host", integrationId: id },
      `Ignoring a duplicate integration id: ${reason}`,
    );
  }

  const visited = new Set<string>();
  const inStack = new Set<string>();
  const skipped = new Set<string>();
  const result: DiscoveredManifest[] = [];

  function visit(id: string) {
    if (visited.has(id) || skipped.has(id)) return;
    if (inStack.has(id)) {
      processLogger.warn(
        { component: "integration-host", integrationId: id },
        "Skipping an integration in a dependency cycle",
      );
      skipped.add(id);
      return;
    }
    inStack.add(id);
    const entry = byId.get(id);
    if (!entry) {
      inStack.delete(id);
      return;
    }
    const deps = (entry.manifest.dependencies ?? []) as string[];
    for (const dep of deps) {
      if (!byId.has(dep)) {
        processLogger.warn(
          { component: "integration-host", integrationId: id, dependency: dep },
          "Skipping an integration whose required integration is not installed",
        );
        skipped.add(id);
        inStack.delete(id);
        return;
      }
      visit(dep);
      if (skipped.has(dep)) {
        processLogger.warn(
          { component: "integration-host", integrationId: id, dependency: dep },
          "Skipping an integration because its dependency was skipped",
        );
        skipped.add(id);
        inStack.delete(id);
        return;
      }
    }
    inStack.delete(id);
    visited.add(id);
    result.push(entry);
  }

  for (const entry of entries) visit(entry.manifest.id as string);
  return result;
}

export function collectManifestDataSources(
  entries: Array<{ manifest: Record<string, unknown> }>,
): ManifestDataSource[] {
  const out: ManifestDataSource[] = [];
  for (const { manifest } of entries) {
    const dataSources = manifest.dataSources;
    if (!Array.isArray(dataSources)) continue;
    for (const ds of dataSources) {
      if (!ds || typeof ds !== "object") continue;
      const row = ds as Record<string, unknown>;
      if (typeof row.sourceId !== "string" || typeof row.name !== "string") continue;
      out.push({
        sourceId: row.sourceId,
        name: row.name,
        url: typeof row.url === "string" ? row.url : undefined,
        licensing: parseLicensing(row.licensing),
        attribution: typeof row.attribution === "string" ? row.attribution : undefined,
        commercialUse:
          typeof row.commercialUse === "string"
            ? (row.commercialUse as ManifestDataSource["commercialUse"])
            : undefined,
        providerCountry: typeof row.providerCountry === "string" ? row.providerCountry : undefined,
        providerPrivacyUrl:
          typeof row.providerPrivacyUrl === "string" ? row.providerPrivacyUrl : undefined,
        endUserExposure:
          typeof row.endUserExposure === "string"
            ? (row.endUserExposure as ManifestDataSource["endUserExposure"])
            : undefined,
        personalData: typeof row.personalData === "boolean" ? row.personalData : undefined,
        cookies: typeof row.cookies === "boolean" ? row.cookies : undefined,
        dpaAvailable: typeof row.dpaAvailable === "boolean" ? row.dpaAvailable : undefined,
      });
    }
  }
  return out;
}

export function manifestDeclaresSecretFields(manifest: IntegrationManifest): boolean {
  return getSecretFields(manifest.configSchema).length > 0;
}

export function incomingManifests(
  sorted: DiscoveredManifest[],
  log: FastifyInstance["log"],
  previousIntegrations: readonly LoadedIntegration[] = [],
) {
  // Reserve static sources before any setup. Runtime declarations update these same manifests.
  const incoming = new Map<
    string,
    Omit<DiscoveredManifest, "manifest"> & { manifest: IntegrationManifest }
  >();
  for (const item of sorted) {
    const { manifest: raw, directory, isBuiltIn } = item;
    const validation = validateManifest(raw, { firstParty: isBuiltIn });
    if (!validation.valid) {
      const replacesActiveIntegration = previousIntegrations.some(
        (integration) => integration.directory === directory,
      );
      log[replacesActiveIntegration ? "error" : "warn"](
        { id: raw.id, errors: validation.errors },
        `${replacesActiveIntegration ? "Cannot stage" : "Skipping"} integration ${raw.id}: manifest validation failed`,
      );
      if (replacesActiveIntegration) {
        throw new Error(
          `Integration ${raw.id} manifest validation failed: ${validation.errors.join("; ")}`,
        );
      }
      continue;
    }

    const manifest = raw as unknown as IntegrationManifest;
    const id = manifest.id;

    if (incoming.has(id)) {
      log.warn(`Skipping duplicate integration: ${id}`);
      continue;
    }

    incoming.set(id, { ...item, manifest });
  }

  return incoming;
}
