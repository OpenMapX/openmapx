import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { services } from "@openmapx/core/server";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..", "..");

function manifest(id: "api" | "ops-agent") {
  const directory = join(root, "services", id);
  return {
    directory,
    isBuiltIn: true,
    enabled: true,
    manifest: JSON.parse(readFileSync(join(directory, "service.json"), "utf8")),
  } as services.LoadedService;
}

describe("trusted configuration deployment handoff", () => {
  it("runs both ends as the deployment's user and shares no configuration directory", () => {
    const api = manifest("api");
    const agent = manifest("ops-agent");
    // Both run as UID:GID from .env, with no fallback uid: every render writes them.
    const user = `\${UID:?UID must be set, run openmapx compose render}:\${GID:?GID must be set, run openmapx compose render}`;
    expect(api.manifest.container.user).toBe(user);
    expect(agent.manifest.container.user).toBe(user);
    // The API can read installed files and verify them against their records.
    // Limit state mounts to the verified stores, public status and selection.
    const apiState = (api.manifest.bindMounts ?? [])
      .filter(({ source }) => source.startsWith("@infra:state"))
      .map(({ source, readOnly }) => ({ source, readOnly }));
    expect(apiState).toEqual([
      { source: "@infra:state/ops-agent/custom-integrations", readOnly: true },
      { source: "@infra:state/ops-agent/integrations", readOnly: true },
      { source: "@infra:state/ops-agent/community", readOnly: true },
      { source: "@infra:state/ops-agent/extensions", readOnly: true },
      { source: "@infra:state/host-status", readOnly: true },
      { source: "@infra:state/ops-agent/release-updates", readOnly: true },
      { source: "@infra:state/ops-agent/backup-status", readOnly: true },
      { source: "@infra:state/api/selection", readOnly: true },
    ]);
    expect(
      Object.keys(api.manifest.container.environment ?? {}).filter((key) =>
        key.startsWith("OPS_TRUSTED_CONFIG"),
      ),
    ).toEqual([]);
  });
});
