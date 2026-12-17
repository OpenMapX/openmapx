import { describe, expect, it } from "vitest";
import { createRegistryResourceClaimer } from "./policy";

describe("operation-specific authority policy", () => {
  it("deselected owned service retains logs", async () => {
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["worker", "ops-agent", "api", "traefik"],
      enabledServiceIds: () => new Set(),
      ownedServices: {
        inspectOwnedServices: async () =>
          ["worker", "ops-agent"].map((serviceId) => ({
            serviceId,
            containerId: "a".repeat(64),
            state: "running",
            configHash: null,
            provenance: {
              project: "openmapx",
              composeWorkingDirectory: "/trusted",
              composeConfigFiles: ["/trusted/docker-compose.generated.yml"],
              imageId: `sha256:${"b".repeat(64)}`,
            },
          })),
      },
    });
    const signal = new AbortController().signal;
    for (const kind of ["service.logs", "service.logs.follow"] as const) {
      const operation = { kind, serviceId: "worker", tail: 20, maxDurationSeconds: 1 };
      await expect(claimer.claim(operation, "a".repeat(64), signal)).resolves.not.toBeNull();
    }
    await expect(
      claimer.claim(
        { kind: "service.logs", serviceId: "ops-agent", tail: 20 },
        "c".repeat(64),
        signal,
      ),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim(
        { kind: "service.logs", serviceId: "unknown", tail: 20 },
        "e".repeat(64),
        signal,
      ),
    ).resolves.toBeNull();
  });

  it("uses agent-owned backup authority without consulting caller-published trusted data", async () => {
    const backupClaims: string[] = [];
    const claimer = createRegistryResourceClaimer({
      serviceIds: ["postgis"],
      resourceAuthority: {
        allowBackup: async (kind, backupId) => {
          backupClaims.push(`${kind}:${backupId}`);
          return backupId === "present";
        },
      },
    });
    const signal = new AbortController().signal;
    await expect(
      claimer.claim({ kind: "backup.export.open", backupId: "present" }, "b".repeat(64), signal),
    ).resolves.not.toBeNull();
    await expect(
      claimer.claim({ kind: "backup.export.open", backupId: "fresh" }, "c".repeat(64), signal),
    ).resolves.toBeNull();
    expect(backupClaims).toEqual(["backup.export.open:present", "backup.export.open:fresh"]);
  });
});
