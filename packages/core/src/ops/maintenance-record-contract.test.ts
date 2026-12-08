import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  maintenanceRecordSchema,
  persistedMaintenanceRecordSchema,
  toMaintenanceResult,
  transitionMaintenance,
} from "./configuration-maintenance-record";

const dir = new URL("./__fixtures__/maintenance-record-v1/", import.meta.url);
const raw = (name: string) => readFileSync(new URL(name, dir), "utf8");
const fixture = (name: string) => JSON.parse(raw(name));

function sha256SumsOf(directory: URL): string {
  return readdirSync(fileURLToPath(directory))
    .filter((name) => name !== "SHA256SUMS")
    .sort()
    .map(
      (name) =>
        `${createHash("sha256")
          .update(readFileSync(new URL(name, directory)))
          .digest("hex")}  ${name}\n`,
    )
    .join("");
}

describe("maintenance record version 1", () => {
  it("parses the version-1 fixtures byte for byte, and a record a later release wrote", () => {
    // Frozen once released: an agent of either release reads the other's record.
    expect(sha256SumsOf(dir)).toBe(raw("SHA256SUMS"));
    expect(maintenanceRecordSchema.parse(fixture("release-settled.json"))).toMatchObject({
      state: "settled",
      generation: "committed",
      release: { outcome: "committed", hardlinks: "applied" },
    });
    expect(
      persistedMaintenanceRecordSchema.parse(fixture("release-later.json")).release?.outcome,
    ).toBe("partial");
  });

  it("reads an in-flight release record and a configuration record with both schemas", () => {
    const applying = fixture("release-applying.json");
    const configuration = fixture("configuration-settled.json");
    for (const schema of [maintenanceRecordSchema, persistedMaintenanceRecordSchema]) {
      expect(schema.parse(applying)).toMatchObject({
        state: "applying",
        generation: "not_started",
        steps: [{ phase: "release-handoff", state: "attempted" }],
        fence: { state: "prepared" },
        release: { outcome: null, hardlinks: null, resolveAttempts: 0 },
      });
      expect(schema.parse(configuration)).toMatchObject({
        state: "settled",
        generation: "committed",
        release: null,
        settlementRefusedAt: null,
        steps: [{ phase: "configuration-commit" }, { phase: "maintenance-recreate" }],
      });
    }
    expect(toMaintenanceResult(applying)).toEqual(applying);
    expect(toMaintenanceResult(configuration)).toEqual(configuration);
  });

  it("keeps a later release's fields when it reads and drops them from results", () => {
    const later = fixture("release-later.json");
    expect(maintenanceRecordSchema.safeParse(later).success).toBe(false);
    const persisted = persistedMaintenanceRecordSchema.parse(later);
    expect(persisted).toMatchObject({
      observedBy: "ops-agent",
      release: { engineHolds: ["postgis"] },
    });
    const result = toMaintenanceResult(persisted);
    expect(result).not.toHaveProperty("observedBy");
    expect(result.release).not.toHaveProperty("engineHolds");
    expect(result.release).toMatchObject({ outcome: "partial", failedService: "api" });
    expect(maintenanceRecordSchema.parse(result)).toEqual(result);
  });

  it("keeps a later release's fields when this release changes the record", () => {
    const applying = fixture("release-applying.json");
    const later = {
      ...applying,
      observedBy: "ops-agent",
      release: { ...applying.release, engineHolds: ["postgis"] },
      steps: [{ ...applying.steps[0], later: 1 }],
    };
    const next = transitionMaintenance(
      later,
      {
        type: "release_exited",
        outcome: "rolled_back",
        committedRevisionId: null,
        failedService: "api",
        message: null,
        currentRevisionId: null,
      },
      new Date(),
    );
    expect(next.record).toMatchObject({
      observedBy: "ops-agent",
      state: "settling",
      release: { engineHolds: ["postgis"], outcome: "rolled_back", failedService: "api" },
      steps: [{ later: 1, state: "terminal", outcome: "contained" }],
    });
    expect(persistedMaintenanceRecordSchema.parse(next.record)).toEqual(next.record);
    const result = toMaintenanceResult(next.record);
    expect(result).not.toHaveProperty("observedBy");
    expect(result.steps[0]).not.toHaveProperty("later");
  });

  it("keeps unknown fields at every depth and still refuses an unknown value", () => {
    const settled = fixture("release-settled.json");
    const nested = {
      ...settled,
      prepare: { ...settled.prepare, later: 1 },
      binding: { ...settled.binding, later: 1 },
      fence: {
        ...settled.fence,
        later: 1,
        ownerPrepare: { ...settled.fence.ownerPrepare, later: 1 },
      },
      steps: [
        {
          ...settled.steps[0],
          later: 1,
          operation: { ...settled.steps[0].operation, later: 1 },
        },
      ],
    };
    const persisted = persistedMaintenanceRecordSchema.parse(nested);
    expect(persisted.steps[0]?.operation).toHaveProperty("later", 1);
    expect(persisted.fence?.ownerPrepare).toHaveProperty("later", 1);
    expect(toMaintenanceResult(nested)).toEqual(maintenanceRecordSchema.parse(settled));
    expect(
      persistedMaintenanceRecordSchema.safeParse({
        ...settled,
        release: { ...settled.release, outcome: "superseded" },
      }).success,
    ).toBe(false);
  });

  it("applies the plan rule to a persisted record", () => {
    const settled = fixture("release-settled.json");
    expect(
      persistedMaintenanceRecordSchema.safeParse({
        ...settled,
        steps: [settled.steps[0], { ...settled.steps[0], ordinal: 1 }],
      }).success,
    ).toBe(false);
  });
});
