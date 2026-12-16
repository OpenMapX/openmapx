import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildJobContext } from "../../src/jobs/transitous/pipeline.js";
import { run as prepareRun } from "../../src/jobs/transitous/prepare.js";
import { StateStore } from "../../src/state.js";
import {
  FIXTURE_TRANSITOUS_LOCK,
  fixtureCatalogPins,
  useCatalogPins,
} from "../helpers/catalog-pins.js";

// Preparation fails closed without a pinned catalog commit; the store holds one.
const PINNED_LOCK = FIXTURE_TRANSITOUS_LOCK;
let pinStore: Awaited<ReturnType<typeof useCatalogPins>> | undefined;
beforeEach(async () => {
  pinStore = await useCatalogPins();
});
afterEach(() => {
  pinStore?.release();
  pinStore = undefined;
});

let tmp: string | undefined;

afterEach(() => {
  if (tmp) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

describe("prepare stage", () => {
  it("clones the catalog on a clean data directory and returns an ok result", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-prepare-clone-"));
    const dataDir = join(tmp, "fresh-data");
    const catalogDir = join(dataDir, ".transitous-catalog");

    const calls: string[] = [];
    const runner = async (command: string, args: string[]) => {
      calls.push(`${command} ${args.join(" ")}`);
      if (command === "git" && args.includes("clone")) {
        mkdirSync(join(catalogDir, ".git"), { recursive: true });
        mkdirSync(join(catalogDir, "feeds"), { recursive: true });
      }
    };

    const ctx = buildJobContext({
      dataDir,
      store: new StateStore(dataDir),
      transitousRepoUrl: "/tmp/fake-transitous.git",
      runner,
      now: () => "2026-05-01T00:00:00.000Z",
    });

    const result = await prepareRun(ctx);

    expect(result.stage).toBe("prepare");
    expect(result.status).toBe("succeeded");
    expect(ctx.state.transitousLock).toEqual(PINNED_LOCK);
    expect(calls.some((c) => c.includes("clone"))).toBe(true);
    expect(ctx.state.catalogDir).toBe(catalogDir);
    expect(ctx.state.gtfsDir).toBe(join(dataDir, "gtfs"));
    expect(ctx.state.downloadsDir).toBe(join(dataDir, ".transitous-downloads"));
    expect(result.artifacts).toMatchObject({
      // The synthetic catalog is not a real git repository.
      ref: null,
      transitlandAtlasSha: null,
    });
  });

  it("refreshes the existing catalog with git pull + submodule update", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-prepare-existing-"));
    const dataDir = tmp;
    const catalogDir = join(dataDir, ".transitous-catalog");
    mkdirSync(join(catalogDir, ".git"), { recursive: true });
    mkdirSync(join(catalogDir, "feeds"), { recursive: true });

    const calls: string[] = [];
    const runner = async (command: string, args: string[]) => {
      calls.push(`${command} ${args.join(" ")}`);
    };

    const ctx = buildJobContext({
      dataDir,
      store: new StateStore(dataDir),
      runner,
      now: () => "2026-05-01T00:00:00.000Z",
    });
    const result = await prepareRun(ctx);

    expect(result.status).toBe("succeeded");
    expect(calls.some((c) => c.includes("reset --hard HEAD"))).toBe(true);
    expect(calls.some((c) => c.includes("pull --ff-only"))).toBe(true);
    expect(calls.some((c) => c.includes("submodule update --init --checkout --depth 1"))).toBe(
      true,
    );
  });

  it.each([
    ["the store selects no pins", "empty" as const],
    ["the store cannot be read", "unsafe" as const],
    ["the selected pins are malformed", "malformed" as const],
  ])("aborts preparation before upstream execution when %s", async (_name, scenario) => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-prepare-failclosed-"));
    const dataDir = tmp;
    const catalogDir = join(dataDir, ".transitous-catalog");
    mkdirSync(join(catalogDir, ".git"), { recursive: true });
    mkdirSync(join(catalogDir, "feeds"), { recursive: true });

    const pinsDir = join(tmp, "pins");
    mkdirSync(join(pinsDir, "generations"), { recursive: true, mode: 0o700 });
    if (scenario === "unsafe") chmodSync(pinsDir, 0o755);
    if (scenario === "malformed") {
      const generationId = "e".repeat(64);
      writeFileSync(
        join(pinsDir, "generations", `${generationId}.json`),
        JSON.stringify({ ...fixtureCatalogPins(), generationId, transitous: { ref: "main" } }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(pinsDir, "current.json"),
        JSON.stringify({
          version: 1,
          generationId,
          commitId: "00000000-0000-4000-8000-000000000001",
          committedAt: "2026-05-01T00:00:00.000Z",
        }),
        { mode: 0o600 },
      );
    }
    process.env.CATALOG_PINS_DIR = pinsDir;

    const ran: string[] = [];
    const ctx = buildJobContext({
      dataDir,
      store: new StateStore(dataDir),
      runner: async (command) => {
        ran.push(command);
      },
      now: () => "2026-05-01T00:00:00.000Z",
    });

    const result = await prepareRun(ctx);

    // Fail closed: an unpinned or unverifiable catalog must never reach the
    // upstream execution step.
    expect(result.status).toBe("failed");
    expect(ran).not.toContain("python3");
  });

  it("refuses a ref-only proposal before upstream execution", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-proposed-closed-"));
    const runner = vi.fn(async () => {});
    const ctx = buildJobContext({
      dataDir: tmp,
      store: new StateStore(tmp),
      useProposedLock: true,
      runner,
    });
    expect(await prepareRun(ctx)).toMatchObject({
      status: "failed",
      message: expect.stringContaining("Paired proposal"),
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("resets to the ACTIVE lock by default (no proposal enforcement)", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-prepare-active-"));
    const dataDir = join(tmp, "data");
    const catalogDir = join(dataDir, ".transitous-catalog");
    mkdirSync(join(catalogDir, ".git"), { recursive: true });
    mkdirSync(join(catalogDir, "feeds"), { recursive: true });

    const ACTIVE = "a".repeat(40);

    const calls: string[] = [];
    const runner = async (command: string, args: string[]) => {
      calls.push(`${command} ${args.join(" ")}`);
    };

    const ctx = buildJobContext({
      dataDir,
      store: new StateStore(dataDir),
      runner,
      now: () => "2026-05-01T00:00:00.000Z",
    });

    const result = await prepareRun(ctx);
    expect(result.status).toBe("succeeded");
    expect(calls.some((c) => c.includes(`checkout --force ${ACTIVE}`))).toBe(true);
  });

  it("returns an error result when the catalog clone fails", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-prepare-clone-fail-"));
    const dataDir = join(tmp, "fresh-data");

    const runner = async (command: string, args: string[]) => {
      if (command === "git" && args.includes("clone")) {
        throw new Error("network down");
      }
    };

    const ctx = buildJobContext({
      dataDir,
      store: new StateStore(dataDir),
      transitousRepoUrl: "/tmp/fake-transitous.git",
      runner,
      now: () => "2026-05-01T00:00:00.000Z",
    });

    const result = await prepareRun(ctx);
    expect(result.status).toBe("failed");
    expect(result.message).toContain("network down");
  });

  it("prunes orphaned GTFS dataset rows whose archives no longer exist on disk", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-prepare-orphan-"));
    const dataDir = tmp;
    const catalogDir = join(dataDir, ".transitous-catalog");
    mkdirSync(join(catalogDir, ".git"), { recursive: true });
    mkdirSync(join(catalogDir, "feeds"), { recursive: true });

    const store = new StateStore(dataDir);
    const livePath = join(dataDir, "gtfs", "de_bvg.gtfs.zip");
    mkdirSync(join(dataDir, "gtfs"), { recursive: true });
    writeFileSync(livePath, "BVG");
    store.upsert({
      type: "gtfs",
      id: "de_bvg",
      sizeBytes: 3,
      downloadedAt: "2026-01-01T00:00:00.000Z",
      path: livePath,
    });
    store.upsert({
      type: "gtfs",
      id: "de_orphan",
      sizeBytes: 0,
      downloadedAt: "2026-01-01T00:00:00.000Z",
      path: join(dataDir, "gtfs", "de_orphan.gtfs.zip"),
    });

    const ctx = buildJobContext({
      dataDir,
      store,
      runner: async () => {},
      now: () => "2026-05-01T00:00:00.000Z",
    });
    const result = await prepareRun(ctx);
    expect(result.status).toBe("succeeded");

    const remaining = store.getAll().map((d) => d.id);
    expect(remaining).toEqual(["de_bvg"]);
  });
});
