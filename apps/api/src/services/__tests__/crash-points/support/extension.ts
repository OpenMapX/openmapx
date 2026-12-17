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
