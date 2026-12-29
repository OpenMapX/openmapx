import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import {
  catalogPinsDirectory,
  createCatalogPinSet,
  decodeLegacyPin,
  gbfsPinSchema,
  initializeCatalogPins,
  transitousPinSchema,
} from "@openmapx/core/catalog-pins";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCatalogReviewService } from "../../src/jobs/transitous/catalog-review";
import { resolveOperationsProfile } from "../../src/jobs/transitous/operations-profile";

const csv =
  "Country Code,Name,Location,System ID,URL,Auto-Discovery URL,Supported Versions,Authentication Info URL\nDE,Bike,Berlin,bike,https://operator.test,https://old.test/gbfs.json,2.3,\n";

const gitHandler = vi.hoisted(() => ({
  fn: null as unknown as (
    cmd: string,
    args: string[],
    opts?: { cancelSignal?: AbortSignal },
  ) => Promise<{ stdout: string }>,
}));

vi.mock("execa", () => ({
  execa: (cmd: string, args: string[], opts?: { cancelSignal?: AbortSignal }) =>
    gitHandler.fn(cmd, args, opts),
}));

vi.mock("../../src/jobs/execution/local.js", () => ({
  runLocalDataExecution: async <T>(_job: unknown, fn: () => Promise<T>) => fn(),
}));

vi.mock("@openmapx/core/http/safe-download", async (original) => ({
  ...(await original<typeof import("@openmapx/core/http/safe-download")>()),
  safeFetchTextResponse: async (url: string) => {
    const text = url.includes("api.github.com") ? JSON.stringify({ sha: "4".repeat(40) }) : csv;
    return { text, status: 200, headers: new Headers(), finalUrl: url };
  },
}));

const prevTransitousSha = "1".repeat(40);
const nextTransitousSha = "2".repeat(40);
const prevAtlasSha = "3".repeat(40);
const nextAtlasSha = "5".repeat(40);
const prevGbfsSha = "6".repeat(40);

describe("catalog review snapshot concurrency and failure draining", () => {
  const roots: string[] = [];
  const installations: ReturnType<typeof openControlInstallation>[] = [];

  afterEach(() => {
    delete process.env.CATALOG_PINS_DIR;
    for (const inst of installations.splice(0)) closeControlInstallation(inst);
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function setupService() {
    const root = mkdtempSync(join(tmpdir(), "omx-catalog-review-conc-"));
    roots.push(root);
    const infra = join(root, "infra/docker");
    const dataDir = join(infra, "data");
    const catalogDir = join(dataDir, ".transitous-catalog");
    mkdirSync(join(catalogDir, ".git"), { mode: 0o700, recursive: true });
    mkdirSync(join(catalogDir, "transitland-atlas", ".git"), { mode: 0o700, recursive: true });
    await provisionControlDirectories(infra);
    const installation = openControlInstallation({
      infraDir: infra,
      role: "data-manager",
      serviceIds: ["data-manager", "motis", "motis-staging", "motis-feed-proxy"],
    });
    installations.push(installation);
    process.env.CATALOG_PINS_DIR = catalogPinsDirectory(infra);
    const transitousLock = Buffer.from(
      JSON.stringify({
        ref: `main@${prevTransitousSha}`,
        submodules: { "transitland-atlas": prevAtlasSha },
        lockedAt: "2026-10-23T00:00:00.000Z",
        lockedBy: "fixture",
      }),
    );
    const gbfsLock = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        source: "mobilitydata-gbfs",
        commit: prevGbfsSha,
        url: `https://raw.githubusercontent.com/MobilityData/gbfs/${prevGbfsSha}/systems.csv`,
        sha256: createHash("sha256").update(csv).digest("hex"),
        lockedAt: "2026-10-23T00:00:00.000Z",
        lockedBy: "fixture",
      }),
    );
    await initializeCatalogPins(
      catalogPinsDirectory(infra),
      createCatalogPinSet(
        decodeLegacyPin(transitousLock, transitousPinSchema),
        decodeLegacyPin(gbfsLock, gbfsPinSchema),
      ),
    );
    return createCatalogReviewService({
      dataDir,
      installation,
      executions: { lookup: async () => null },
      operationsPolicy: resolveOperationsProfile({
        profile: "regional-assisted",
        countries: ["de"],
      }),
    });
  }

  it("shares one 16-way concurrency cap across all four snapshot readers", async () => {
    const reviewer = await setupService();
    const feedNames = Array.from({ length: 24 }, (_, i) => `r${String(i).padStart(2, "0")}.json`);
    const atlasNames = Array.from(
      { length: 24 },
      (_, i) => `feeds/op-${String(i).padStart(2, "0")}.dmfr.json`,
    );
    let inFlight = 0;
    let peakInFlight = 0;
    let showCalls = 0;

    gitHandler.fn = async (_cmd, args) => {
      if (args.includes("fetch")) return { stdout: "" };
      if (args.includes("rev-parse")) return { stdout: `${nextTransitousSha}\n` };
      if (args.includes("cat-file")) return { stdout: "" };
      if (args.includes("ls-tree") && args.includes("transitland-atlas")) {
        return { stdout: `160000 commit ${nextAtlasSha}\ttransitland-atlas\n` };
      }
      if (args.includes("ls-tree")) {
        const isAtlas = args.includes("-r");
        return { stdout: `${(isAtlas ? atlasNames : feedNames).join("\0")}\0` };
      }
      if (args.includes("show")) {
        showCalls += 1;
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 3));
        inFlight -= 1;
        const spec = args.at(-1) ?? "";
        if (spec.endsWith(".dmfr.json")) {
          const match = /op-(\d+)\.dmfr\.json$/.exec(spec);
          return { stdout: JSON.stringify({ feeds: [{ id: `f-op-${match?.[1] ?? "0"}` }] }) };
        }
        const match = /r(\d+)\.json$/.exec(spec);
        return {
          stdout: JSON.stringify({
            sources: [{ name: `src-${match?.[1] ?? "0"}`, url: "https://feed.test" }],
          }),
        };
      }
      throw new Error(`Unexpected git args: ${args.join(" ")}`);
    };

    const proposal = await reviewer.resolveCatalogProposal({
      branch: "main",
      proposalId: "00000000-0000-4000-8000-000000000011",
      actor: { trigger: "cli" },
    });
    expect(proposal.proposalId).toBe("00000000-0000-4000-8000-000000000011");
    expect(showCalls).toBe(96);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(16);
    expect(inFlight).toBe(0);
  });

  it("aborts sibling readers, drains in-flight git work, and starts no further git calls on failure", async () => {
    const reviewer = await setupService();
    const feedNames = Array.from({ length: 32 }, (_, i) => `r${String(i).padStart(2, "0")}.json`);
    const atlasNames = Array.from(
      { length: 32 },
      (_, i) => `feeds/op-${String(i).padStart(2, "0")}.dmfr.json`,
    );
    let inFlight = 0;
    let peakInFlight = 0;
    let showCalls = 0;
    let terminated = false;
    let callsAfterTermination = 0;
    let unblockSlowShow: (() => void) | undefined;
    let slowShowStarted = false;
    let sawCancelSignalAbort = false;

    gitHandler.fn = async (_cmd, args, opts) => {
      if (terminated) callsAfterTermination += 1;
      if (args.includes("fetch")) return { stdout: "" };
      if (args.includes("rev-parse")) return { stdout: `${nextTransitousSha}\n` };
      if (args.includes("cat-file")) return { stdout: "" };
      if (args.includes("ls-tree") && args.includes("transitland-atlas")) {
        return { stdout: `160000 commit ${nextAtlasSha}\ttransitland-atlas\n` };
      }
      if (args.includes("ls-tree")) {
        const isAtlas = args.includes("-r");
        return { stdout: `${(isAtlas ? atlasNames : feedNames).join("\0")}\0` };
      }
      if (args.includes("show")) {
        showCalls += 1;
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        const spec = args.at(-1) ?? "";
        try {
          if (spec === `${nextTransitousSha}:feeds/r00.json`) {
            slowShowStarted = true;
            opts?.cancelSignal?.addEventListener("abort", () => {
              sawCancelSignalAbort = true;
            });
            await new Promise<void>((resolve) => {
              unblockSlowShow = resolve;
            });
          } else if (spec === `${prevTransitousSha}:feeds/r02.json`) {
            await new Promise((r) => setTimeout(r, 5));
            throw new Error("Simulated catalog git show failure");
          } else {
            await new Promise((r) => setTimeout(r, 2));
          }
          if (spec.endsWith(".dmfr.json")) {
            const match = /op-(\d+)\.dmfr\.json$/.exec(spec);
            return { stdout: JSON.stringify({ feeds: [{ id: `f-op-${match?.[1] ?? "0"}` }] }) };
          }
          const match = /r(\d+)\.json$/.exec(spec);
          return {
            stdout: JSON.stringify({
              sources: [{ name: `src-${match?.[1] ?? "0"}`, url: "https://feed.test" }],
            }),
          };
        } finally {
          inFlight -= 1;
        }
      }
      throw new Error(`Unexpected git args: ${args.join(" ")}`);
    };

    let settled = false;
    const promise = reviewer
      .resolveCatalogProposal({
        branch: "main",
        proposalId: "00000000-0000-4000-8000-000000000012",
        actor: { trigger: "cli" },
      })
      .then(
        (res) => {
          settled = true;
          return res;
        },
        (err) => {
          settled = true;
          throw err;
        },
      );

    // Wait until the slow sibling show is running and the failing reader has aborted.
    await vi.waitFor(() => expect(slowShowStarted && sawCancelSignalAbort).toBe(true), {
      timeout: 5000,
    });
    // Must NOT reject while the sibling git show is still draining.
    expect(settled).toBe(false);
    expect(inFlight).toBeGreaterThanOrEqual(1);

    unblockSlowShow?.();
    await expect(promise).rejects.toThrow("Simulated catalog git show failure");
    terminated = true;
    expect(inFlight).toBe(0);
    expect(peakInFlight).toBeLessThanOrEqual(16);
    expect(showCalls).toBeLessThan(128);

    // Confirm no stray sibling timers/batches start after rejection.
    await new Promise((r) => setTimeout(r, 25));
    expect(callsAfterTermination).toBe(0);
    expect(inFlight).toBe(0);
  });
});
