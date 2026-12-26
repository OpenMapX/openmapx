import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHardlinkPlan } from "@openmapx/hardlinks";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CANDIDATE_PROXY_DIRNAME,
  createCandidateManifest,
} from "../../src/jobs/transitous/candidate.js";
import { buildJobContext } from "../../src/jobs/transitous/pipeline.js";
import {
  commitProxyTransaction,
  rollbackProxyTransaction,
  run,
  settleFeedProxy,
} from "../../src/jobs/transitous/proxy-transaction.js";
import { TRANSIT_SOURCE_MANIFEST_FILENAME } from "../../src/jobs/transitous/source-manifest.js";
import { StateStore } from "../../src/state.js";
import { owned, startSimulatedFeedProxy } from "../helpers/owned-transit-unit.js";

let tmp: string | undefined;
let proxy: ReturnType<typeof startSimulatedFeedProxy> | undefined;
afterEach(() => {
  proxy?.stop();
  proxy = undefined;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function setup(candidateVars: Record<string, unknown>, currentVars: Record<string, unknown>) {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-proxy-transaction-"));
  // The inactive slot of a fresh layout.
  const staging = join(tmp, "motis", "slots", "B");
  mkdirSync(join(staging, CANDIDATE_PROXY_DIRNAME, "conf"), { mode: 0o700, recursive: true });
  writeFileSync(join(staging, "config.yml"), "timetable:\n  datasets:\n    demo: {}\n", {
    mode: 0o600,
  });
  writeFileSync(join(staging, "license.json"), "{}\n", { mode: 0o600 });
  writeFileSync(join(staging, "demo.gtfs.zip"), "gtfs", { mode: 0o600 });
  writeFileSync(
    join(staging, TRANSIT_SOURCE_MANIFEST_FILENAME),
    '{"version":1,"generatedAt":"2026-01-01T00:00:00Z","sources":[]}\n',
    { mode: 0o600 },
  );
  writeFileSync(join(staging, CANDIDATE_PROXY_DIRNAME, "conf", "default.conf"), "candidate\n", {
    mode: 0o600,
  });
  writeFileSync(
    join(staging, CANDIDATE_PROXY_DIRNAME, "feed-proxy-vars.json"),
    `${JSON.stringify(candidateVars)}\n`,
    { mode: 0o600 },
  );
  createCandidateManifest(staging, "epoch-1", "2026-01-01T00:00:00Z");
  const active = join(tmp, "motis-feed-proxy");
  mkdirSync(join(active, "conf"), { mode: 0o700, recursive: true });
  writeFileSync(join(active, "conf", "default.conf"), "old bytes\n", { mode: 0o600 });
  writeFileSync(join(active, "feed-proxy-vars.json"), `${JSON.stringify(currentVars)}\n`, {
    mode: 0o600,
  });
  return { staging, active };
}

/** A context whose feed proxy accepts every configuration, or only `valid` ones. */
function ctx(dataDir: string, valid?: (config: string) => boolean) {
  proxy = startSimulatedFeedProxy(dataDir, valid);
  return owned(
    buildJobContext({
      dataDir,
      store: new StateStore(dataDir),
      runner: async () => undefined,
      now: () => "2026-01-01T00:00:00Z",
    }),
  );
}

function dataDir(): string {
  if (!tmp) throw new Error("fixture not initialized");
  return tmp;
}

describe("feed proxy transaction", () => {
  it("serves an old+candidate union and restores previous bytes on rollback", async () => {
    const old = { old: { url: "https://old.example/feed" } };
    const candidate = { next: { url: "https://next.example/feed" } };
    const fx = setup(candidate, old);
    const context = ctx(dataDir());
    expect((await run(context)).status).toBe("succeeded");
    expect(readFileSync(join(fx.active, "feed-proxy-vars.json"), "utf-8")).toContain('"old"');
    expect(readFileSync(join(fx.active, "feed-proxy-vars.json"), "utf-8")).toContain('"next"');
    for (const file of ["feed-proxy-vars.json", join("conf", "default.conf")])
      expect(statSync(join(fx.active, file)).mode & 0o777, file).toBe(0o600);
    await rollbackProxyTransaction(context);
    expect(readFileSync(join(fx.active, "conf", "default.conf"), "utf-8")).toBe("old bytes\n");
    expect(JSON.parse(readFileSync(join(fx.active, "feed-proxy-vars.json"), "utf-8"))).toEqual(old);
  });

  it("re-links the written config into the container-mounted copy so nginx sees it", async () => {
    const fx = setup({ "de-x": { url: "https://x.example/gbfs.json", gbfs: true } }, {});
    if (!tmp) throw new Error("fixture not initialized");
    // `openmapx data link` applied a plan like the compose renderer emits:
    // producer `conf/` → consumer `motis-feed-proxy-config/` (the dir the
    // container mounts). Data-manager cannot read that plan; the data root
    // records the applied entries.
    applyHardlinkPlan(
      [
        {
          source: "data/motis-feed-proxy/conf",
          target: "data/motis-feed-proxy/motis-feed-proxy-config",
          consumerService: "motis-feed-proxy",
          dataType: "motis-feed-proxy-config",
        },
      ],
      { rootDir: tmp },
    );
    const mountedPath = join(tmp, "motis-feed-proxy", "motis-feed-proxy-config", "default.conf");
    expect(readFileSync(mountedPath, "utf-8")).toBe("old bytes\n");
    const context = ctx(tmp);
    expect((await run(context)).status).toBe("succeeded");
    expect(proxy?.handled.map((entry) => entry.outcome)).toEqual(["reloaded"]);

    const producerPath = join(fx.active, "conf", "default.conf");
    // The container-mounted copy matches the freshly written producer config…
    expect(readFileSync(mountedPath, "utf-8")).toBe(readFileSync(producerPath, "utf-8"));
    // …and is a hardlink to it (same inode), so future in-place writes propagate.
    expect(statSync(mountedPath).ino).toBe(statSync(producerPath).ino);
  });

  it("restores exact previous files when nginx validation fails", async () => {
    const fx = setup({ next: { url: "https://next.example/feed" } }, {});
    // nginx -t accepts only the previous configuration.
    const result = await run(ctx(dataDir(), (config) => config === "old bytes\n"));
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/did not reload: invalid/);
    expect(readFileSync(join(fx.active, "conf", "default.conf"), "utf-8")).toBe("old bytes\n");
    expect(proxy?.handled.map((entry) => entry.outcome)).toEqual(["invalid", "reloaded"]);
  });

  it("takes the candidate value when a route's upstream changed (rotated key/URL)", async () => {
    // The primary keeps the same /feed/<id> location, now pointing at the
    // refreshed upstream for the same logical feed — mirroring upstream
    // Transitous. Rollback still restores the old bytes if the candidate is bad.
    const fx = setup(
      { same: { url: "https://new.example/feed" } },
      { same: { url: "https://old.example/feed" } },
    );
    const context = ctx(dataDir());
    expect((await run(context)).status).toBe("succeeded");
    const vars = JSON.parse(readFileSync(join(fx.active, "feed-proxy-vars.json"), "utf-8"));
    expect(vars.same.url).toBe("https://new.example/feed");
    await rollbackProxyTransaction(context);
    expect(JSON.parse(readFileSync(join(fx.active, "feed-proxy-vars.json"), "utf-8"))).toEqual({
      same: { url: "https://old.example/feed" },
    });
  });

  it.each(["validates the candidate", "has committed the candidate routes"])(
    "returns to the routes of the recorded slot when the job dies while it %s",
    async (moment) => {
      const old = { old: { url: "https://old.example/feed" } },
        fx = setup({ next: { url: "https://next.example/feed" } }, old),
        active = join(fx.active, "conf", "default.conf"),
        request = join(fx.active, "control", "reload.request");
      const context = ctx(dataDir());
      expect((await run(context)).status).toBe("succeeded");
      if (moment !== "validates the candidate") await commitProxyTransaction(context);
      const left = readFileSync(active, "utf-8");
      expect(left).not.toBe("old bytes\n");

      // A slot without files of its own changes nothing.
      settleFeedProxy(dataDir());
      expect(readFileSync(active, "utf-8")).toBe(left);

      // The recorded slot is still the previous one.
      const recorded = join(dataDir(), "motis", "slots", "A", CANDIDATE_PROXY_DIRNAME);
      cpSync(join(fx.staging, CANDIDATE_PROXY_DIRNAME), recorded, { recursive: true });
      writeFileSync(join(recorded, "conf", "default.conf"), "old bytes\n");
      writeFileSync(join(recorded, "feed-proxy-vars.json"), `${JSON.stringify(old)}\n`);
      settleFeedProxy(dataDir());
      expect(readFileSync(active, "utf-8")).toBe("old bytes\n");
      expect(JSON.parse(readFileSync(join(fx.active, "feed-proxy-vars.json"), "utf-8"))).toEqual(
        old,
      );
      await vi.waitFor(() =>
        expect(proxy?.handled.at(-1)).toMatchObject({
          outcome: "reloaded",
          config: "old bytes\n",
        }),
      );

      // A repeated attempt asks for no further reload.
      const requested = readFileSync(request, "utf-8");
      settleFeedProxy(dataDir());
      expect(readFileSync(request, "utf-8")).toBe(requested);
    },
  );
});
