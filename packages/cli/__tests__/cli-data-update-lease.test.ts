import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDataManagerTransport } from "@openmapx/core/data-manager-sdk";
import { expect, it, vi } from "vitest";
import { ownedServiceHost } from "../../../packages/core/src/build-artifacts/__fixtures__/owned-service-host";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { previewCliDataUpdate, runCliDataUpdate } from "../src/lib/data-update-command";

const native = vi.hoisted(() => vi.fn());
vi.mock("execa", () => ({ execa: native }));

it.each([false, true].flatMap((race) => [0, 1, undefined].map((exitCode) => ({ race, exitCode }))))(
  "releases host targets on a consumer or inspection refusal (after lease: $race, exit: $exitCode)",
  async ({ race, exitCode }) => {
    const host = await ownedServiceHost({ withCoordinator: true, extraServiceIds: ["osrm"] });
    try {
      vi.stubEnv("OPENMAPX_ROOT_DIR", host.root);
      const manifest = join(host.root, "services/osrm/service.json");
      writeFileSync(
        manifest,
        JSON.stringify({
          ...JSON.parse(readFileSync(manifest, "utf8")),
          buildCommand: "openmapx services build osrm",
        }),
      );
      const held: string[][] = [];
      native.mockImplementation(async (command: string, args: string[]) => {
        if (command !== "docker" || !args.includes("ps")) throw Error("Unexpected command");
        held.push(heldTargets(host.infraDir));
        if (race && held.length === 1) return { exitCode: 0, stdout: "unrelated" };
        return { exitCode, stdout: exitCode === 0 ? "unrelated\nosrm" : "" };
      });
      const { receipts, transport } = worker(host.initial.revisionId);
      await expect(
        runCliDataUpdate({
          transport,
          region: "europe/germany",
          countries: ["DE"],
          allowTransitRestart: true,
          failFast: true,
        }),
      ).rejects.toMatchObject(
        race
          ? { cause: { message: expect.stringContaining("Refusing to build") } }
          : { message: expect.stringContaining("Refusing to build") },
      );
      if (!race) expect(receipts.size).toBe(0);
      for (const [, args] of native.mock.calls)
        expect(args.slice(-3)).toEqual(["ps", "--status=running", "--services"]);
      expect(held).toEqual(race ? [[], expect.arrayContaining(["osrm"])] : [[]]);
      expect(heldTargets(host.infraDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetAllMocks();
      rmSync(host.cleanupRoot, { force: true, recursive: true });
    }
  },
);

it("previews and executes an empty update without a coordinator, Docker or a host lease", async () => {
  const host = await ownedServiceHost({ selectedRoots: ["api"] });
  try {
    vi.stubEnv("OPENMAPX_ROOT_DIR", host.root);
    vi.stubEnv("TRANSITOUS_COUNTRIES", "DE");
    vi.stubEnv("OPENMAPX_REGION", "europe/germany");
    const fetch = vi.fn();
    const transport = createDataManagerTransport({ baseUrl: "https://synthetic-dm.test", fetch });
    expect(previewCliDataUpdate({})).toMatchObject({
      steps: [],
      builds: [],
      countries: [],
      region: null,
    });
    expect(await runCliDataUpdate({ transport, failFast: true })).toEqual({ phase: "empty" });
    expect(heldTargets(host.infraDir)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    rmSync(host.cleanupRoot, { force: true, recursive: true });
  }
});

it("refuses ambiguous Nominatim input before downloading a second PBF", async () => {
  const host = await ownedServiceHost({
    region: "europe/germany",
    withHardlinks: true,
    extraServiceIds: ["nominatim"],
  });
  try {
    vi.stubEnv("OPENMAPX_ROOT_DIR", host.root);
    mkdirSync(join(host.infraDir, "data/osm"), { recursive: true });
    writeFileSync(join(host.infraDir, "data/osm/other.pbf"), "other");
    expect(() => previewCliDataUpdate({ countries: ["DE"] })).toThrow(/one matching PBF/);
  } finally {
    vi.unstubAllEnvs();
    rmSync(host.cleanupRoot, { force: true, recursive: true });
  }
});
function worker(revisionId?: string) {
  const receipts = new Map();
  const transport = createDataManagerTransport({
    baseUrl: "https://synthetic-dm.test",
    fetch: async (url, init) => {
      if (String(url).endsWith("/datasets/update-facts"))
        return Response.json({
          applied: {
            revisionId,
            facts: {
              version: 1,
              enabled: ["motis", "osrm"],
              region: "europe/germany",
              countries: ["DE"],
              basemap: "build",
            },
          },
          existingExtracts: ["europe-germany.osm.pbf"],
          allowedRegions: [],
          allowedCountries: [],
          osmIdentity: "a".repeat(64),
        });
      if (init?.method === "POST") {
        const {
          input,
          delegation: { execution },
        } = JSON.parse(String(init.body));
        const status = {
          id: execution.executionId,
          operationKey: execution.operationKey,
          fingerprint: execution.fingerprint,
          deadlineAt: execution.deadlineAt,
          admittedAt: Date.now(),
          kind: input.kind,
          status: "succeeded",
          publication: "committed",
          progress: 1,
          cancellationRequestedAt: null,
          diagnostics: { tail: [], truncated: false },
          result:
            input.kind === "transit-sync"
              ? {
                  kind: input.kind,
                  countries: input.countries,
                  sourceRevision: "fixture",
                  finalStatus: "succeeded",
                }
              : input.kind === "download-osm"
                ? { ...input, sizeBytes: 1, sourceIdentity: "a".repeat(64) }
                : { ...input, completed: true },
        };
        receipts.set(status.id, status);
        receipts.set(status.operationKey, status);
        return Response.json(status, { status: 202 });
      }
      return Response.json(receipts.get(String(url).split("/").at(-1)));
    },
  });
  return { receipts, transport };
}

it("settles a single explicit source without rendering or starting a disabled engine", async () => {
  const host = await ownedServiceHost({ selectedRoots: ["data-manager"], withCoordinator: true });
  try {
    vi.stubEnv("OPENMAPX_ROOT_DIR", host.root);
    const { receipts, transport } = worker();
    const receipt = await runCliDataUpdate({ transport, region: "europe/monaco", failFast: false });
    expect(receipt).toMatchObject({
      phase: "complete",
      revisionId: host.initial.revisionId,
      children: [{ step: "osm" }],
      completedBuildIds: [],
    });
    expect(receipts.size).toBe(2);
    expect(heldTargets(host.infraDir)).toEqual([]);
    expect(native).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    rmSync(host.cleanupRoot, { force: true, recursive: true });
  }
});

it("requires explicit consent before any step that can restart transit", async () => {
  const host = await ownedServiceHost({ withCoordinator: true });
  try {
    vi.stubEnv("OPENMAPX_ROOT_DIR", host.root);
    const { receipts, transport } = worker();
    await expect(
      runCliDataUpdate({ transport, region: "europe/monaco", countries: ["DE"], failFast: true }),
    ).rejects.toThrow(/--allow-transit-restart/);
    expect(receipts.size).toBe(0);
    expect(heldTargets(host.infraDir)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(host.cleanupRoot, { force: true, recursive: true });
  }
});
