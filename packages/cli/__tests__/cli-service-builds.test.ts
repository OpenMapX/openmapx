import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBuildRecord } from "../src/lib/build-artifacts";
import {
  buildServices,
  planServiceBuilds,
  type ServiceBuildHandler,
} from "../src/lib/service-builds";

vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  runningComposeServices: async () => [],
}));

let tmp: string;

function writeManifest(slug: string, body: Record<string, unknown>) {
  const dir = join(tmp, "services", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "service.json"), JSON.stringify(body), "utf-8");
}

const baseManifest = {
  name: "Test",
  version: "1.0.0",
  quality: "built-in",
  container: { image: "t/x", tag: "latest", expose: [80] },
};

beforeEach(() => {
  delete process.env.OPENMAPX_REGION;
  delete process.env.MOTIS_REGION;
  delete process.env.OSRM_REGION;
  delete process.env.OTP_REGION;
  delete process.env.OVERPASS_REGION;
  delete process.env.PELIAS_REGION;
  delete process.env.TILESERVER_REGION;
  tmp = mkdtempSync(join(tmpdir(), "openmapx-service-builds-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  const osm = join(tmp, "infra/docker/data/osm");
  mkdirSync(osm, { recursive: true });
  for (const name of ["planet", "europe-germany", "europe-france"])
    writeFileSync(join(osm, `${name}.osm.pbf`), "PBF");
  mkdirSync(join(tmp, "services"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("planServiceBuilds", () => {
  it("orders build-all plans by the canonical service build sequence", async () => {
    writeManifest("tileserver", {
      ...baseManifest,
      id: "tileserver",
      buildCommand: "openmapx services build tileserver",
    });
    writeManifest("otp", {
      ...baseManifest,
      id: "otp",
      buildCommand: "openmapx services build otp",
    });
    writeManifest("osrm", {
      ...baseManifest,
      id: "osrm",
      buildCommand: "openmapx services build osrm",
    });

    const plan = await planServiceBuilds({ rootDir: tmp, mode: "all" });

    expect(plan.map((item) => item.id)).toEqual(["osrm", "otp", "tileserver"]);
    vi.stubEnv("TILESERVER_BASEMAP", "openfreemap");
    try {
      expect(
        (await planServiceBuilds({ rootDir: tmp, mode: "all" })).map((item) => item.id),
      ).toEqual(["osrm", "otp"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves explicit build order while deduplicating repeated ids", async () => {
    writeManifest("tileserver", {
      ...baseManifest,
      id: "tileserver",
      buildCommand: "openmapx services build tileserver",
    });
    writeManifest("osrm", {
      ...baseManifest,
      id: "osrm",
      buildCommand: "openmapx services build osrm",
    });

    const plan = await planServiceBuilds({
      rootDir: tmp,
      mode: "explicit",
      serviceIds: ["tileserver", "osrm", "tileserver"],
    });

    expect(plan.map((item) => item.id)).toEqual(["tileserver", "osrm"]);
  });

  it("rejects manifests without a matching buildCommand", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });

    await expect(
      planServiceBuilds({ rootDir: tmp, mode: "explicit", serviceIds: ["alpha"] }),
    ).rejects.toThrow(/does not declare a buildCommand/);

    writeManifest("beta", {
      ...baseManifest,
      id: "beta",
      buildCommand: "openmapx data build beta",
    });

    await expect(
      planServiceBuilds({ rootDir: tmp, mode: "explicit", serviceIds: ["beta"] }),
    ).rejects.toThrow(/unsupported buildCommand/);
  });
});

describe("buildServices", () => {
  it("runs explicit build handlers and can continue past failures", async () => {
    const calls: string[] = [];
    const handlers: Record<string, ServiceBuildHandler> = {
      async alpha() {
        calls.push("alpha");
        return { summary: "Built alpha" };
      },
      async beta() {
        calls.push("beta");
        throw new Error("beta broke");
      },
      async gamma() {
        calls.push("gamma");
        return { summary: "Built gamma" };
      },
    };

    for (const id of Object.keys(handlers)) {
      writeManifest(id, {
        ...baseManifest,
        id,
        buildCommand: `openmapx services build ${id}`,
      });
    }

    const result = await buildServices({
      rootDir: tmp,
      mode: "explicit",
      serviceIds: ["alpha", "beta", "gamma"],
      continueOnError: true,
      handlers,
    });

    expect(calls).toEqual(["alpha", "beta", "gamma"]);
    expect(result.plannedIds).toEqual(["alpha", "beta", "gamma"]);
    expect(result.completedIds).toEqual(["alpha", "gamma"]);
    expect(result.failures).toEqual([{ id: "beta", message: "beta broke" }]);
  });

  it.each(["all", "explicit", "empty", "cancel"] as const)(
    "retains batch outcomes with the existing CLI contract: %s",
    async (mode) => {
      const calls: string[] = [];
      const handlers: Record<string, ServiceBuildHandler> = Object.fromEntries(
        ["alpha", "beta", "gamma"].map((id) => [
          id,
          async () => {
            calls.push(id);
            if (id === "beta") {
              if (mode === "cancel") throw new DOMException("Aborted", "AbortError");
              throw Error("beta broke");
            }
            return { summary: `Built ${id}` };
          },
        ]),
      );
      if (mode !== "empty")
        for (const id of Object.keys(handlers))
          writeManifest(id, { ...baseManifest, id, buildCommand: `openmapx services build ${id}` });
      const result = await buildServices({
        rootDir: tmp,
        mode: mode === "explicit" ? "explicit" : "all",
        serviceIds: ["alpha", "beta", "gamma"],
        handlers,
      }).catch((error) => error);
      const batch = mode === "all" ? result.serviceBatch : result.result?.serviceBatch;
      expect(batch).toEqual({
        outcome: mode === "empty" ? "failed" : "partial",
        completedServiceIds:
          mode === "empty" ? [] : mode === "all" ? ["alpha", "gamma"] : ["alpha"],
        failedServiceIds: mode === "empty" || mode === "cancel" ? [] : ["beta"],
        skippedServiceIds: mode === "cancel" ? ["gamma"] : mode === "explicit" ? ["gamma"] : [],
      });
      expect(calls).toEqual(
        mode === "empty" ? [] : mode === "all" ? ["alpha", "beta", "gamma"] : ["alpha", "beta"],
      );
    },
  );

  it("uses service-specific region env defaults when no --region is passed", async () => {
    process.env.OSRM_REGION = "europe/germany";
    process.env.OTP_REGION = "europe/france";

    const seen: Array<{ id: string; region?: string }> = [];
    const handlers: Record<string, ServiceBuildHandler> = {
      async osrm({ region }) {
        seen.push({ id: "osrm", region });
        return { summary: "Built osrm" };
      },
      async otp({ region }) {
        seen.push({ id: "otp", region });
        return { summary: "Built otp" };
      },
    };

    for (const id of Object.keys(handlers)) {
      writeManifest(id, {
        ...baseManifest,
        id,
        buildCommand: `openmapx services build ${id}`,
      });
    }

    await buildServices({
      rootDir: tmp,
      mode: "explicit",
      serviceIds: ["osrm", "otp"],
      handlers,
    });

    expect(seen).toEqual([
      { id: "osrm", region: "europe/germany" },
      { id: "otp", region: "europe/france" },
    ]);
  });

  it("prefers the explicit --region value over env defaults", async () => {
    process.env.OSRM_REGION = "europe/germany";

    let seenRegion: string | undefined;
    writeManifest("osrm", {
      ...baseManifest,
      id: "osrm",
      buildCommand: "openmapx services build osrm",
    });

    await buildServices({
      rootDir: tmp,
      mode: "explicit",
      serviceIds: ["osrm"],
      region: "planet",
      handlers: {
        async osrm({ region }) {
          seenRegion = region;
          return { summary: "Built osrm" };
        },
      },
    });

    expect(seenRegion).toBe("planet");
  });
});

describe("build records", () => {
  it("records provenance for handlers that report an artifact", async () => {
    const pbf = join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf");
    mkdirSync(join(tmp, "infra", "docker", "data", "osm"), { recursive: true });
    const graph = join(tmp, "infra/docker/data/osrm-graph");
    mkdirSync(graph);
    writeFileSync(join(graph, "region.osrm"), "graph");
    writeManifest("osrm", {
      ...baseManifest,
      id: "osrm",
      buildCommand: "openmapx services build osrm",
    });

    await buildServices({
      rootDir: tmp,
      mode: "explicit",
      serviceIds: ["osrm"],
      region: "europe/germany",
      handlers: {
        async osrm() {
          return {
            summary: "Built osrm",
            artifact: {
              sourcePbf: pbf,
              runtimeImages: { osrm: "t/x:latest@sha256:1" },
              toolImages: {},
            },
          };
        },
      },
    });

    expect(readBuildRecord("osrm", tmp)).toMatchObject({
      schemaVersion: 2,
      sourceFingerprints: [{ sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }],
      artifactFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      service: "osrm",
      region: "europe/germany",
      sourcePbf: { name: "europe-germany.osm.pbf", sizeBytes: 3 },
      runtimeImages: { osrm: "t/x:latest@sha256:1" },
    });
  });

  it("writes no record for handlers without an artifact", async () => {
    writeManifest("alpha", {
      ...baseManifest,
      id: "alpha",
      buildCommand: "openmapx services build alpha",
    });
    await buildServices({
      rootDir: tmp,
      mode: "explicit",
      serviceIds: ["alpha"],
      handlers: { alpha: async () => ({ summary: "Built alpha" }) },
    });
    expect(readBuildRecord("alpha", tmp)).toBeUndefined();
  });
});
