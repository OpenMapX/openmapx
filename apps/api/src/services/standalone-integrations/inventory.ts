import type { StandaloneInventoryEntry } from "@openmapx/core/ops";
import type { InstalledIntegrationsSnapshot } from "../agent-integrations";

interface Input {
  snapshot: InstalledIntegrationsSnapshot;
  integrations: Array<{ id: string; installedVersion: string }>;
  parents: Array<{ id: string }>;
  components: Array<{ componentId: string; extensionId: string }>;
}

/** The agent records both host and package installs in the store the API loads.
 * A database row alone cannot establish that an integration exists on disk. */
export function mergeStandaloneInventory(input: Input): StandaloneInventoryEntry[] {
  const records = new Map(
    input.snapshot.integrations.map((record) => [record.integrationId, record]),
  );
  const versions = new Map(input.integrations.map((row) => [row.id, row.installedVersion]));
  const parents = new Set(input.parents.map((row) => row.id));
  const ids = new Set([
    ...records.keys(),
    ...input.snapshot.unrecorded,
    ...versions.keys(),
    ...input.components.map((row) => row.componentId),
  ]);
  return [...ids].sort().map((integrationId): StandaloneInventoryEntry => {
    const record = records.get(integrationId);
    const components = input.components.filter((row) => row.componentId === integrationId);
    const extensionId =
      record?.extensionId ??
      (!record && components.length === 1 ? (components[0]?.extensionId ?? null) : null);
    const ownership =
      record && extensionId
        ? components.length === 1 &&
          components[0]?.extensionId === extensionId &&
          parents.has(extensionId) &&
          versions.has(integrationId)
          ? "extension"
          : "conflict"
        : components.length || versions.has(integrationId)
          ? "conflict"
          : record
            ? "standalone"
            : "unmanaged";

    let denialReason: string | null = null;
    if (record?.pending)
      denialReason = "An installation is unfinished. Check the original operation on the host.";
    else if (ownership === "conflict")
      denialReason =
        "The installation records and package ownership disagree. Check the host before making changes.";
    else if (!record)
      denialReason = "No readable installation record. The API skips this directory.";
    else if (record.status !== "ok")
      denialReason = "The installation needs to be reinstalled on the host.";
    const source = ownership === "standalone" ? record?.source : null;
    return {
      integrationId,
      ownership,
      extensionId,
      version: ownership === "extension" ? (versions.get(integrationId) ?? null) : null,
      // The record holds the archive hash and individual file hashes, not
      // the digest of the installed tree expected by this field.
      contentDigest: null,
      provenance: source ? (source.kind === "upload" ? "uploaded-artifact" : "artifact") : null,
      removable: false,
      denialReason,
    };
  });
}
