import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { PROBE_IMAGE, probeRunningServices } from "../src/lib/check-facts";
import { dockerRun } from "../src/lib/docker";
import { shard } from "./helpers/tachyon";

vi.mock("../src/lib/docker", () => ({ dockerCompose: vi.fn(), dockerRun: vi.fn() }));

const order: string[] = [];
beforeEach(() => {
  order.length = 0;
  vi.mocked(dockerRun)
    .mockReset()
    .mockImplementation(async (args) => {
      order.push(`run ${args[args.indexOf(PROBE_IMAGE) + 4]}`);
      return { exitCode: 0, stdout: "ok", stderr: "" };
    });
});

const rows = [
  { Service: "api", State: "running", Health: "healthy" },
  { Service: "postgis", State: "running", Health: "healthy" },
  { Service: "valhalla", State: "running", Health: "" },
  { Service: "web", State: "exited" },
];

it("makes the probe image present once, before the first probe runs", async () => {
  const ensure = vi.fn(async () => {
    order.push("ensure");
  });
  const probes = await probeRunningServices(rows, "openmapx_openmapx", ensure);
  expect(ensure).toHaveBeenCalledOnce();
  expect(order[0]).toBe("ensure");
  expect(order.filter((step) => step.startsWith("run"))).toHaveLength(2);
  expect([...probes.keys()].sort()).toEqual(["api", "valhalla"]);
  expect(vi.mocked(dockerRun).mock.calls.every(([args]) => args.includes(PROBE_IMAGE))).toBe(true);
});

it("fails every probe with the pull's reason and runs none when the image cannot be pulled", async () => {
  const ensure = vi.fn(async () => {
    throw new Error(`The image ${PROBE_IMAGE} could not be pulled: manifest unknown`);
  });
  const probes = await probeRunningServices(rows, "openmapx_openmapx", ensure);
  expect(dockerRun).not.toHaveBeenCalled();
  expect(ensure).toHaveBeenCalledOnce();
  const detail = `probe image unavailable: The image ${PROBE_IMAGE} could not be pulled: manifest unknown`;
  expect(Object.fromEntries(probes)).toEqual({
    api: { status: "fail", detail },
    valhalla: { status: "fail", detail },
  });
});

it("pulls nothing when no running service has a probe", async () => {
  const ensure = vi.fn(async () => {});
  const probes = await probeRunningServices(
    [{ Service: "postgis", State: "running", Health: "healthy" }],
    "openmapx_openmapx",
    ensure,
  );
  expect(ensure).not.toHaveBeenCalled();
  expect(probes.size).toBe(0);
});

it.each(["changed", "unknown", "current"])(
  "reports Valhalla %s street input independently of HTTP readiness",
  async (state) => {
    vi.mocked(dockerRun).mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        tileset_last_modified: 1234,
        openmapx_osm: { state, files: ["de.osm.pbf"] },
      }),
      stderr: "",
    });
    const probes = await probeRunningServices(
      [{ Service: "valhalla", State: "running" }],
      "network",
      async () => {},
    );
    expect(probes.get("valhalla")?.status).toBe(state === "current" ? "ok" : "warn");
    expect(probes.get("valhalla")?.detail).toContain(
      state === "current" ? "de.osm.pbf" : "openmapx data activate-valhalla",
    );
  },
);

it("detects an OSM download that has not been linked to Valhalla yet", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "valhalla-check-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const osm = join(root, "data/osm");
  const graph = join(root, "data/valhalla/osm-pbf");
  mkdirSync(osm, { recursive: true });
  mkdirSync(graph, { recursive: true });
  const file = "de.osm.pbf";
  writeFileSync(join(osm, file), "old");
  linkSync(join(osm, file), join(graph, file));
  const probe = async () => {
    vi.mocked(dockerRun).mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        tileset_last_modified: 1234,
        openmapx_osm: { state: "current", files: [file] },
      }),
      stderr: "",
    });
    return (
      await probeRunningServices(
        [{ Service: "valhalla", State: "running" }],
        "network",
        async () => {},
        root,
      )
    ).get("valhalla");
  };
  expect((await probe())?.status).toBe("ok");
  writeFileSync(join(osm, "next"), "new");
  renameSync(join(osm, "next"), join(osm, file));
  expect(await probe()).toMatchObject({
    status: "warn",
    detail: expect.stringContaining("openmapx data link"),
  });
  rmSync(join(graph, file));
  linkSync(join(osm, file), join(graph, file));
  writeFileSync(join(osm, "nl.osm.pbf"), "nl");
  expect((await probe())?.status).toBe("warn");
});

it("checks MOTIS serving state against the committed epoch and regional file", async () => {
  const infra = mkdtempSync(join(tmpdir(), "motis-check-"));
  const dir = join(infra, "data/motis");
  try {
    mkdirSync(join(dir, "slots/A"), { recursive: true });
    mkdirSync(join(infra, "data/osm"));
    const osm = join(infra, "data/osm/de.osm.pbf");
    writeFileSync(osm, "old");
    linkSync(osm, join(dir, "slots/A/de.osm.pbf"));
    writeFileSync(
      join(dir, "slot-state.json"),
      JSON.stringify({ activeSlot: "A", datasetEpoch: "epoch1" }),
    );
    writeFileSync(
      join(dir, "serving-live.json"),
      JSON.stringify({ role: "live", slot: "A", phase: "serving" }),
    );
    writeFileSync(
      join(dir, "slots/A/motis-candidate-manifest.json"),
      JSON.stringify({ epoch: "epoch1", operationsPolicy: { osmInput: "de.osm.pbf" } }),
    );
    const probe = async () => {
      vi.mocked(dockerRun).mockResolvedValueOnce({
        exitCode: 0,
        stdout: '{"name":"stop"}',
        stderr: "",
      });
      return (
        await probeRunningServices(
          [{ Service: "motis", State: "running" }],
          "network",
          async () => {},
          infra,
        )
      ).get("motis");
    };
    expect(await probe()).toMatchObject({
      status: "ok",
      detail: expect.stringContaining("epoch1"),
    });
    const extraLink = join(dir, "extra-link");
    linkSync(join(dir, "serving-live.json"), extraLink);
    expect((await probe())?.status).toBe("warn");
    rmSync(extraLink);
    writeFileSync(osm + ".next", "new");
    renameSync(osm + ".next", osm);
    expect(await probe()).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("sync"),
    });
    writeFileSync(
      join(dir, "serving-live.json"),
      JSON.stringify({ role: "live", slot: "B", phase: "serving" }),
    );
    expect((await probe())?.status).toBe("warn");
  } finally {
    rmSync(infra, { recursive: true, force: true });
  }
});

it("reports loaded Tachyon data and cumulative reloads without treating past failures as outages", async () => {
  const shards = [
    { cc: "de", data: "2026-12-13" },
    { cc: "at", data: "2026-12-10" },
    { cc: "world", data: "" },
  ];
  vi.mocked(dockerRun).mockResolvedValueOnce({
    exitCode: 0,
    stdout: JSON.stringify({ ready: true, index: { shards }, reloads: 2, reloadFailed: 1 }),
    stderr: "",
  });
  const probes = await probeRunningServices(
    [{ Service: "tachyon", State: "running" }],
    "openmapx_openmapx",
    async () => {},
  );
  expect(probes.get("tachyon")).toEqual({
    status: "ok",
    detail:
      "Coverage unverified (2026-12-10 to 2026-12-13, 1 undated). Reloads since start: 2 succeeded, 1 failed.",
  });
});

it("reports an unlinked replacement even while Regol serves a healthy index", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "regol-check-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const osm = join(root, "data/osm"),
    linked = join(root, "data/.inputs/regol-server/osm-pbf");
  mkdirSync(osm, { recursive: true });
  mkdirSync(linked, { recursive: true });
  const source = join(osm, "de.osm.pbf");
  writeFileSync(source, "old");
  linkSync(source, join(linked, "data.osm.pbf"));
  const probe = async () => {
    vi.mocked(dockerRun).mockResolvedValueOnce({
      exitCode: 0,
      stderr: "",
      stdout:
        "2 slots available now.\nregol: data 2026-12-10T12:00:00Z\nregol: gol osm-20261210T132000Z.gol\nregol: build idle",
    });
    return (
      await probeRunningServices(
        [{ Service: "regol-server", State: "running" }],
        "network",
        async () => {},
        root,
      )
    ).get("regol-server");
  };
  expect((await probe())?.status).toBe("warn");
  const folder = join(root, "data/regol-server");
  mkdirSync(folder);
  const st = lstatSync(source, { bigint: true });
  const published = `{"source":{"dev":${st.dev},"ino":${st.ino},"size":${st.size},"mtimeNs":${st.mtimeNs}},"gol":"osm-20261210T132000Z.gol"}`;
  writeFileSync(join(folder, "state.json"), published);
  expect((await probe())?.status).toBe("ok");
  writeFileSync(
    join(folder, "state.json"),
    published.replace(String(st.mtimeNs), String(st.mtimeNs + 1n)),
  );
  expect((await probe())?.status).toBe("warn");
  writeFileSync(join(folder, "state.json"), published);
  const state = join(root, "data/geors/state");
  mkdirSync(join(state, "pair-00aAbB"), { recursive: true });
  const generation = join(state, "pair-00aAbB", "generation.json");
  const pair = async (pointer: string, record: string, gol = "osm-20261210T132000Z.gol") => {
    writeFileSync(join(state, "current"), pointer);
    writeFileSync(generation, `{"published":${record}}`);
    vi.mocked(dockerRun)
      .mockResolvedValueOnce({
        exitCode: 0,
        stderr: "",
        stdout:
          "2 slots available now.\nregol: data 2026-12-10T12:00:00Z\nregol: gol osm-20261210T132000Z.gol\nregol: build idle",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({ gol, stale: false }),
      });
    return (
      await probeRunningServices(
        ["regol-server", "geors"].map((Service) => ({ Service, State: "running" })),
        "network",
        async () => {},
        root,
      )
    ).get("geors")?.status;
  };
  expect(await pair("pair-00aAbB", published)).toBe("ok");
  expect(
    await pair("pair-00aAbB", published.replace(String(st.mtimeNs), String(st.mtimeNs + 1n))),
  ).toBe("warn");
  expect(await pair("pair-00aAbB", published, "osm-20261209T132000Z.gol")).toBe("warn");
  expect(await pair("../pair-00aAbB", published)).toBe("warn");
  writeFileSync(source + ".new", "new");
  renameSync(source + ".new", source);
  expect(await probe()).toMatchObject({
    status: "warn",
    detail: expect.stringContaining("openmapx data link"),
  });
});

it("warns when regol still serves its last index after a failed rebuild", async () => {
  vi.mocked(dockerRun).mockResolvedValueOnce({
    exitCode: 0,
    stdout: [
      "2 slots available now.",
      "regol: data 2026-12-10T12:00:00Z (the PBF's mtime)",
      "regol: gol osm-20261210T132000Z.gol",
      "regol: build failed: error reading /private/path",
    ].join("\n"),
    stderr: "",
  });
  const probes = await probeRunningServices(
    [{ Service: "regol-server", State: "running" }],
    "openmapx_openmapx",
    async () => {},
  );
  expect(probes.get("regol-server")).toEqual({
    status: "warn",
    detail:
      "Serving osm-20261210T132000Z.gol, data 2026-12-10T12:00:00Z (the PBF's mtime). Build failed.",
  });
});

it.each([
  ["false", "ok"],
  ["true", "warn"],
  ["null", "fail"],
])("checks geors generation freshness %s", async (stale, status) => {
  vi.mocked(dockerRun).mockResolvedValueOnce({
    exitCode: 0,
    stdout: JSON.stringify({ gol: "osm-20261210T132000Z.gol", stale: JSON.parse(stale) }),
    stderr: "",
  });
  const result = await probeRunningServices(
    [{ Service: "geors", State: "running" }],
    "openmapx_openmapx",
    async () => {},
  );
  expect(result.get("geors")?.status).toBe(status);
});

it("fails when Tachyon serves only a subset of its indexes or the wrong data date", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "tachyon-check-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const live = join(root, "data/tachyon");
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, "de.idx"), shard("de"));
  writeFileSync(join(live, "nl.idx.previous"), "ignored");
  async function check(shards: { cc: string; data: string }[]) {
    vi.mocked(dockerRun).mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({ ready: true, index: { shards }, reloads: 2, reloadFailed: 0 }),
      stderr: "",
    });
    const probes = await probeRunningServices(
      [{ Service: "tachyon", State: "running" }],
      "openmapx_openmapx",
      async () => {},
      root,
    );
    return probes.get("tachyon");
  }
  expect(await check([{ cc: "world", data: "" }])).toMatchObject({
    status: "fail",
    detail: expect.stringMatching(/missing.*de/i),
  });
  expect(await check([{ cc: "de", data: "2026-12-10" }])).toMatchObject({
    status: "fail",
    detail: expect.stringMatching(/date.*de/i),
  });
  const de = { cc: "de", data: "2026-12-13" };
  expect(await check([de, de])).toMatchObject({ status: "fail" });
  expect(await check([de])).toMatchObject({
    status: "ok",
    detail: expect.stringContaining("Address indexes for DE. Worldwide towns absent"),
  });
  writeFileSync(join(live, "world.idx"), shard("world"));
  expect(await check([de, { cc: "world", data: de.data }])).toMatchObject({
    status: "ok",
    detail: expect.stringContaining("Address indexes for DE. Worldwide towns loaded"),
  });
  writeFileSync(join(live, "nl.idx.sha256"), "ab".repeat(32));
  expect(await check([de])).toMatchObject({
    status: "fail",
    detail: expect.stringMatching(/missing.*nl/i),
  });
});
