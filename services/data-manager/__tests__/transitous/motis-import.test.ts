vi.mock("../../src/jobs/transitous/slot-state.js", async () =>
  (await import("../helpers/owned-transit-unit.js")).simulatedSlotState(
    await vi.importActual("../../src/jobs/transitous/slot-state.js"),
  ),
);

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CANDIDATE_PROXY_DIRNAME,
  createCandidateManifest,
} from "../../src/jobs/transitous/candidate.js";
import { run as motisImportRun } from "../../src/jobs/transitous/motis-import.js";
import { buildJobContext } from "../../src/jobs/transitous/pipeline.js";
import { TRANSIT_SOURCE_MANIFEST_FILENAME } from "../../src/jobs/transitous/source-manifest.js";
import { StateStore } from "../../src/state.js";
import { owned, simulatedWrapper } from "../helpers/owned-transit-unit.js";

let tmp: string | undefined;
afterEach(() => {
  simulatedWrapper.reset();
  if (tmp) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

function primeCandidate(stagingDir: string): void {
  mkdirSync(join(stagingDir, CANDIDATE_PROXY_DIRNAME, "conf"), { mode: 0o700, recursive: true });
  writeFileSync(join(stagingDir, "config.yml"), "timetable:\n  datasets:\n    demo: {}\n", {
    mode: 0o600,
  });
  writeFileSync(join(stagingDir, "demo.gtfs.zip"), "gtfs", { mode: 0o600 });
  writeFileSync(join(stagingDir, "license.json"), "{}\n", { mode: 0o600 });
  writeFileSync(
    join(stagingDir, TRANSIT_SOURCE_MANIFEST_FILENAME),
    '{"version":1,"generatedAt":"2026-05-01T00:00:00Z","sources":[]}\n',
    { mode: 0o600 },
  );
  writeFileSync(join(stagingDir, CANDIDATE_PROXY_DIRNAME, "conf", "default.conf"), "server {}\n", {
    mode: 0o600,
  });
  writeFileSync(join(stagingDir, CANDIDATE_PROXY_DIRNAME, "feed-proxy-vars.json"), "{}\n", {
    mode: 0o600,
  });
  createCandidateManifest(stagingDir, "test-epoch", "2026-05-01T00:00:00.000Z");
}

function makeCtx(opts: {
  dataDir: string;
  runner: (command: string, args: string[]) => Promise<void>;
}) {
  return owned(
    buildJobContext({
      dataDir: opts.dataDir,
      store: new StateStore(opts.dataDir),
      runner: async (command, args) => {
        await opts.runner(command, args);
      },
      now: () => "2026-05-01T00:00:00.000Z",
    }),
  );
}

describe("motis-import stage", () => {
  it("skips when the staging config has not been generated", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-motis-import-noconfig-"));

    const ctx = makeCtx({
      dataDir: tmp,
      runner: async () => {
        throw new Error("runner should not be invoked when config is missing");
      },
    });
    const result = await motisImportRun(ctx);
    expect(result.status).toBe("skipped");
    expect(result.message).toMatch(/config not generated/);
    expect(simulatedWrapper.requests).toEqual([]);
  });

  it("points staging at the inactive slot to import it and drops the marker", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-motis-import-ok-"));
    const calls: Array<{ command: string; args: string[] }> = [];
    const ctx = makeCtx({
      dataDir: tmp,
      runner: async (command, args) => {
        calls.push({ command, args });
      },
    });
    const stagingDir = ctx.motisStagingDataDir;
    primeCandidate(stagingDir);
    const result = await motisImportRun(ctx);
    expect(result.status).toBe("succeeded");
    // One request: the staging wrapper stops whatever it ran and imports the
    // slot. No command runs in this process.
    expect(simulatedWrapper.requests).toEqual([{ role: "staging", slot: "B" }]);
    expect(ctx.state.stagingRequest).toMatch(/^[a-f0-9]{32}$/);
    expect(calls).toEqual([]);
    expect(result.artifacts).toMatchObject({
      action: "started",
      container: "openmapx-motis-staging",
      candidateEpoch: "test-epoch",
    });
    // The promote stage relies on this marker as its strong "import done"
    // signal — assert we drop it whenever the (re)start succeeds.
    const markerPath = join(stagingDir, ".data-manager-import.ok.json");
    expect(existsSync(markerPath)).toBe(true);
    const marker = JSON.parse(readFileSync(markerPath, "utf-8"));
    expect(marker).toMatchObject({
      container: "openmapx-motis-staging",
      action: "started",
      candidateEpoch: "test-epoch",
    });
  });

  it("fails when the staging wrapper reports a failed import", async () => {
    tmp = mkdtempSync(join(tmpdir(), "openmapx-motis-import-startfail-"));
    const ctx = makeCtx({ dataDir: tmp, runner: async () => undefined });
    primeCandidate(ctx.motisStagingDataDir);
    simulatedWrapper.failing.add("staging:B");
    const result = await motisImportRun(ctx);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/openmapx-motis-staging did not start the import/);
    // The pipeline's end-of-run cleanup still stops staging.
    expect(ctx.state.stagingStarted).toBe(true);
    expect(ctx.state.stagingRequest).toBeUndefined();
  });
});
