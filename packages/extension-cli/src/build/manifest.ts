import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKEND_ENTRY_PATH, WEB_ENTRY_PATH } from "@openmapx/extension-contracts/archive";
import { validateIntegrationDirectory } from "@openmapx/integration-framework/installer";

export interface BuildManifest {
  id: string;
  backendEntry: boolean;
  webEntry: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readRawManifest(source: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(readFileSync(join(source, "manifest.json"), "utf8")));
  } catch {
    return null;
  }
}

export function readBuildManifest(source: string): BuildManifest {
  const raw = readRawManifest(source);
  const rawBackend = asRecord(raw?.backend);
  if (rawBackend && rawBackend.entry !== undefined && rawBackend.entry !== BACKEND_ENTRY_PATH) {
    throw new Error(
      `manifest.json declares backend.entry as ${JSON.stringify(rawBackend.entry)}; the only accepted value is "${BACKEND_ENTRY_PATH}".`,
    );
  }
  const rawFrontend = asRecord(raw?.frontend);
  if (rawFrontend && rawFrontend.entry !== undefined && rawFrontend.entry !== WEB_ENTRY_PATH) {
    throw new Error(
      `manifest.json declares frontend.entry as ${JSON.stringify(rawFrontend.entry)}; the only accepted value is "${WEB_ENTRY_PATH}".`,
    );
  }

  const validation = validateIntegrationDirectory(source);
  if (!validation.valid) {
    throw new Error(`manifest.json is invalid: ${validation.errors.join("; ")}`);
  }

  return {
    id: validation.id,
    backendEntry: rawBackend?.entry === BACKEND_ENTRY_PATH,
    webEntry: rawFrontend?.entry === WEB_ENTRY_PATH,
  };
}
