import { services } from "@openmapx/core/server";
import { expect } from "vitest";
import type { CrashHost } from "../driver";
export const recover = ["ext", "recover", "test-interruption"];

export async function publishDisable(host: CrashHost, consumer = false) {
  const staged = await host.extensionInterruption(consumer ? "consumer" : "disable");
  expect(staged.code, staged.stderr).toBe(0);
}
export async function recoverTwice(host: CrashHost) {
  for (let i = 0; i < 2; i++) {
    const r = await host.operator(recover);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(await host.extensionAuditCount()).toBe(1);
    const parent = services.readExtensionRecord(host.infraDir, "test-interruption");
    expect(parent?.pending).toBeNull();
    expect(parent?.next.state).toBe("disabled");
    expect(await host.extensionProjection()).toEqual([
      [parent?.next.transactionId, "2.0.0", "false"],
    ]);
    const { applied } = services.readServiceSelectionView(host.infraDir);
    expect(applied.revisionId).toBe(host.currentRevision());
    expect(applied.enabledServiceIds).toEqual(
      services.readAppliedComposeServiceIds(host.infraDir, applied.revisionId),
    );
    expect(applied.enabledServiceIds).not.toContain("test-provider");
    const live = await host.api("GET", "/api/admin/integrations");
    expect(live.status).toBe(200);
    expect(live.body).toContainEqual(
      expect.objectContaining({
        id: "test-interruption-client",
        enabled: false,
        loadState: "disabled",
      }),
    );
    expect(host.heldLeases().filter((l) => l.ownerKind.startsWith("extension."))).toEqual([]);
  }
}
export async function resolveKilledWriter(host: CrashHost) {
  const held = host.heldLeases().find((l) => l.ownerKind === "extension.recover");
  if (!held) throw Error("Killed operator lost its lease");
  const resolved = await host.cli([
    "control",
    "resolve",
    "--op",
    held.operationKey,
    "--as",
    "failed",
  ]);
  expect(resolved.code, resolved.stderr).toBe(0);
}
