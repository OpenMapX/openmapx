/**
 * For tests without a database: the operator's catalogue sources in memory and
 * the extension settings from a map, around the real default source and
 * sources key.
 */
import type * as CatalogSources from "../../extension-catalog-sources";
import type * as ExtensionPolicy from "../../extension-policy";

export const operatorSources: Array<{ url: string; label: string }> = [];
export const extensionSettings = new Map<string, unknown>();
/** When set, every read or change of the operator's sources fails with it, as the database would. */
export const sourceStorage = { failure: null as Error | null };

function storage(): void {
  if (sourceStorage.failure) throw sourceStorage.failure;
}

export function resetCatalogSources(mode: "latest" | "pinned" = "latest"): void {
  operatorSources.length = 0;
  sourceStorage.failure = null;
  extensionSettings.clear();
  extensionSettings.set("extensions.catalogSource", mode);
  extensionSettings.set("extensions.revocationCheck", true);
  extensionSettings.set("extensions.remoteDisable", true);
  extensionSettings.set("extensions.prereleaseOptIn", []);
}
resetCatalogSources();

/** `vi.mock` factory body for `extension-catalog-sources`. */
export function withInMemorySources(actual: typeof CatalogSources): typeof CatalogSources {
  return {
    ...actual,
    listOperatorSources: async () => {
      storage();
      return operatorSources.map((source) => ({ ...source, isDefault: false }));
    },
    addOperatorSource: async (url: string, label: string) => {
      storage();
      if (!operatorSources.some((source) => source.url === url))
        operatorSources.push({ url, label });
    },
    removeOperatorSource: async (url: string) => {
      storage();
      const index = operatorSources.findIndex((source) => source.url === url);
      if (index >= 0) operatorSources.splice(index, 1);
    },
  };
}

/** `vi.mock` factory body for `extension-policy`, read from `extensionSettings`. */
export function inMemoryExtensionPolicy(): typeof ExtensionPolicy {
  return {
    EXTENSION_CATALOG_SOURCE_MODES: ["latest", "pinned"],
    readExtensionPolicy: async () => ({
      catalogSource: extensionSettings.get(
        "extensions.catalogSource",
      ) as ExtensionPolicy.ExtensionCatalogSourceMode,
      revocationCheck: extensionSettings.get("extensions.revocationCheck") as boolean,
      remoteDisable: extensionSettings.get("extensions.remoteDisable") as boolean,
      prereleaseOptIn: extensionSettings.get("extensions.prereleaseOptIn") as string[],
    }),
  };
}
