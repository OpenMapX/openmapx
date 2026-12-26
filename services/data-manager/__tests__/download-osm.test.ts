import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHardlinkPlan } from "@openmapx/hardlinks";
import { describe, expect, it, vi } from "vitest";
import { curlAtomicWithResult } from "../src/jobs/atomic-download.js";
import {
  type DownloadOsmOptions,
  downloadOsm,
  fetchExpectedMd5,
  resolveOsmMd5Url,
  resolveOsmPolyUrl,
  resolveOsmUrl,
} from "../src/jobs/download-osm.js";
import { inspectOsmInventory } from "../src/osm-inventory.js";
import { StateStore } from "../src/state.js";
import { withLoopbackServer } from "./helpers/loopback-server.js";

/** No Geofabrik request from tests: the region has no boundary. */
const noBoundary = async () => {
  throw new Error("no boundary in tests");
};

describe("resolveOsmUrl", () => {
  it("returns Planet URL for 'planet'", () => {
    expect(resolveOsmUrl("planet")).toBe(
      "https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf",
    );
  });

  it("returns Geofabrik URL for 1-, 2-, 3- and 4-segment regions", () => {
    expect(resolveOsmUrl("europe")).toBe(
      "https://download.geofabrik.de/europe/europe-latest.osm.pbf",
    );
    expect(resolveOsmUrl("europe/germany")).toBe(
      "https://download.geofabrik.de/europe/germany/germany-latest.osm.pbf",
    );
    expect(resolveOsmUrl("north-america/us/california")).toBe(
      "https://download.geofabrik.de/north-america/us/california/california-latest.osm.pbf",
    );
    expect(resolveOsmUrl("europe/germany/nordrhein-westfalen/koeln-regbez")).toBe(
      "https://download.geofabrik.de/europe/germany/nordrhein-westfalen/koeln-regbez/koeln-regbez-latest.osm.pbf",
    );
  });

  it("rejects empty region", () => {
    expect(() => resolveOsmUrl("")).toThrow();
  });
});

describe("resolveOsmPolyUrl", () => {
  it("returns the canonical Geofabrik .poly boundary URL for 1- to 4-segment region paths", () => {
    expect(resolveOsmPolyUrl("europe")).toBe("https://download.geofabrik.de/europe/europe.poly");
    expect(resolveOsmPolyUrl("europe/germany")).toBe(
      "https://download.geofabrik.de/europe/germany/germany.poly",
    );
    expect(resolveOsmPolyUrl("europe/germany/berlin")).toBe(
      "https://download.geofabrik.de/europe/germany/berlin/berlin.poly",
    );
    expect(resolveOsmPolyUrl("europe/germany/nordrhein-westfalen/koeln-regbez")).toBe(
      "https://download.geofabrik.de/europe/germany/nordrhein-westfalen/koeln-regbez/koeln-regbez.poly",
    );
  });

  it("rejects empty region", () => {
    expect(() => resolveOsmPolyUrl("")).toThrow();
  });

  it("rejects planet (no Geofabrik .poly)", () => {
    expect(() => resolveOsmPolyUrl("planet")).toThrow(/planet/);
  });
});

describe("resolveOsmMd5Url", () => {
  it("appends .md5 to the PBF URL for checksum verification", () => {
    expect(resolveOsmMd5Url(resolveOsmUrl("europe/germany"))).toBe(
      "https://download.geofabrik.de/europe/germany/germany-latest.osm.pbf.md5",
    );
    expect(resolveOsmMd5Url(resolveOsmUrl("planet"))).toBe(
      "https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf.md5",
    );
  });
});

const STAMPED_PBF = join(
  import.meta.dirname,
  "../src/__tests__/fixtures/osm-pbf-header/replication-zlib.osm.pbf",
);

describe("downloadOsm extract time", () => {
  it("links only the downloaded PBF to Regol and Valhalla and keeps inventory readable", async ({
    onTestFinished,
  }) => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-link-osm-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    const name = "europe-monaco.osm.pbf";
    const source = join(dataDir, "osm", name);
    await downloadOsm({
      boundaryImpl: noBoundary,
      region: "europe/monaco",
      dataDir,
      store: new StateStore(dataDir),
      verifyChecksum: false,
      downloadImpl: (_url, target, options) =>
        withLoopbackServer(
          (_request, response) => response.end(readFileSync(STAMPED_PBF)),
          (url) => curlAtomicWithResult(url, target, { ...options, reserveBytes: 0 }),
        ),
    });
    expect(statSync(source).mode & 0o022).toBe(0);
    expect(existsSync(source + ".openmapx.json")).toBe(true);
    const plan = [
      {
        source: "data/osm",
        target: "data/.inputs/regol-server/osm-pbf",
        dataType: "osm-pbf",
        consumerService: "regol-server",
        targetFilename: "data.osm.pbf",
      },
      {
        source: "data/osm",
        target: "data/valhalla/osm-pbf",
        dataType: "osm-pbf",
        consumerService: "valhalla",
      },
    ];
    expect(applyHardlinkPlan(plan, { rootDir: dataDir }).linked).toBe(2);
    expect(statSync(join(dataDir, ".inputs/regol-server/osm-pbf/data.osm.pbf")).ino).toBe(
      statSync(source).ino,
    );
    expect(statSync(join(dataDir, "valhalla/osm-pbf", name)).ino).toBe(statSync(source).ino);
    expect(statSync(source + ".openmapx.json").nlink).toBe(1);
    expect(inspectOsmInventory(dataDir)).toMatchObject({ unavailable: false, total: 1 });
    copyFileSync(STAMPED_PBF, join(dataDir, "osm", "fr.osm.pbf"));
    expect(() => applyHardlinkPlan(plan, { rootDir: dataDir })).toThrow(
      /expected exactly one source file/,
    );
  });

  it("records the time the extract is current to and its diff feed", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-header-"));
    const store = new StateStore(dataDir);
    try {
      await downloadOsm({
        boundaryImpl: noBoundary,
        region: "europe/monaco",
        dataDir,
        store,
        verifyChecksum: false,
        downloadImpl: async (_url, targetPath) => {
          copyFileSync(STAMPED_PBF, targetPath);
          return { published: true };
        },
      });

      expect(store.getAll()[0]).toMatchObject({
        type: "osm-pbf",
        id: "europe/monaco",
        osmTimestamp: "2026-10-31T20:21:42.000Z",
        osmReplicationUrl: "https://download.geofabrik.de/europe/monaco-updates",
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("records the header of an extract that is already current and not downloaded again", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-header-"));
    const store = new StateStore(dataDir);
    try {
      mkdirSync(join(dataDir, "osm"), { mode: 0o755 });
      copyFileSync(STAMPED_PBF, join(dataDir, "osm", "europe-monaco.osm.pbf"));

      await downloadOsm({
        boundaryImpl: noBoundary,
        region: "europe/monaco",
        dataDir,
        store,
        verifyChecksum: false,
        downloadImpl: async () => ({ published: false }),
      });

      expect(store.getAll()[0]).toMatchObject({
        type: "osm-pbf",
        id: "europe/monaco",
        osmTimestamp: "2026-10-31T20:21:42.000Z",
        osmReplicationUrl: "https://download.geofabrik.de/europe/monaco-updates",
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("records none for a file whose header carries no replication state", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-header-"));
    const store = new StateStore(dataDir);
    try {
      await downloadOsm({
        boundaryImpl: noBoundary,
        region: "europe/monaco",
        dataDir,
        store,
        verifyChecksum: false,
        downloadImpl: async (_url, targetPath) => {
          writeFileSync(targetPath, "not a pbf");
          return { published: true };
        },
      });

      expect(store.getAll()[0]?.osmTimestamp).toBeUndefined();
      expect(store.getAll()[0]?.osmReplicationUrl).toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("downloadOsm disk space", () => {
  it("keeps 5 GiB free and removes what killed downloads left behind", async ({
    onTestFinished,
  }) => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-space-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    const osmDir = join(dataDir, "osm");
    mkdirSync(osmDir, { mode: 0o755 });
    for (const name of [
      "europe-germany.osm.pbf",
      "europe-germany.osm.pbf.tmp.x1y2z3a4",
      "europe-monaco.osm.pbf.tmp.k9p2m4q7",
      "europe-monaco.osm.pbf.tmp.bak",
      "manual.2026.osm.pbf.tmp.x1y2z3a4",
    ])
      writeFileSync(join(osmDir, name), "data");
    let reserveBytes: number | undefined;
    await downloadOsm({
      boundaryImpl: noBoundary,
      region: "europe/monaco",
      dataDir,
      store: new StateStore(dataDir),
      verifyChecksum: false,
      downloadImpl: async (_url, targetPath, options) => {
        reserveBytes = options.reserveBytes;
        writeFileSync(targetPath, "not a pbf");
        return { published: true };
      },
    });
    expect(reserveBytes).toBe(5 * 1024 ** 3);
    expect(readdirSync(osmDir).sort()).toEqual([
      "europe-germany.osm.pbf",
      "europe-monaco.osm.pbf",
      // Not named as a download names its partial file, so somebody put them there.
      "europe-monaco.osm.pbf.tmp.bak",
      "manual.2026.osm.pbf.tmp.x1y2z3a4",
    ]);
  });
});

describe("downloadOsm region boundary", () => {
  const ring = [
    [7.4, 43.72],
    [7.44, 43.72],
    [7.44, 43.76],
    [7.4, 43.72],
  ] as const;

  it("records the region's .poly boundary, also for an extract that is already current", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-boundary-"));
    const store = new StateStore(dataDir);
    const boundaryImpl = vi.fn(async () => ({
      outer: [ring.map(([lon, lat]): [number, number] => [lon, lat])],
      exclusions: [],
    }));
    try {
      mkdirSync(join(dataDir, "osm"), { mode: 0o755 });
      copyFileSync(STAMPED_PBF, join(dataDir, "osm", "europe-monaco.osm.pbf"));
      await downloadOsm({
        region: "europe/monaco",
        dataDir,
        store,
        verifyChecksum: false,
        boundaryImpl,
        downloadImpl: async () => ({ published: false }),
      });
      expect(boundaryImpl).toHaveBeenCalledWith("europe/monaco");
      expect(store.getAll()[0]?.osmBoundary).toEqual({ outer: [ring], exclusions: [] });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("records none, and still records the download, when the boundary cannot be fetched", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-boundary-"));
    const store = new StateStore(dataDir);
    try {
      await downloadOsm({
        region: "europe/monaco",
        dataDir,
        store,
        verifyChecksum: false,
        boundaryImpl: noBoundary,
        downloadImpl: async (_url, targetPath) => {
          copyFileSync(STAMPED_PBF, targetPath);
          return { published: true };
        },
      });
      expect(store.getAll()[0]).toMatchObject({ type: "osm-pbf", id: "europe/monaco" });
      expect(store.getAll()[0]?.osmBoundary).toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

const VALID_SIDECAR = "D41D8CD98F00B204E9800998ECF8427E  x.osm.pbf\n";
const VALID_MD5 = "d41d8cd98f00b204e9800998ecf8427e";
const NO_DELAY = { retryDelaysMs: [0, 0] } as const;

describe("fetchExpectedMd5", () => {
  async function serve(handler: (res: ServerResponse, request: number) => void) {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      handler(res, requests);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing loopback server");
    return {
      url: `http://127.0.0.1:${address.port}/x.osm.pbf.md5`,
      requests: () => requests,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it("returns the lowercase hash of a published checksum", async () => {
    const server = await serve((res) => res.writeHead(200).end(VALID_SIDECAR));
    try {
      await expect(fetchExpectedMd5(server.url, NO_DELAY)).resolves.toBe(VALID_MD5);
    } finally {
      await server.close();
    }
  });

  // Object storage answers 403 for a missing key; 410 is an explicit "gone".
  it.each([404, 403, 410])(
    "returns null without retrying when the mirror publishes no checksum (%i)",
    async (status) => {
      const server = await serve((res) => res.writeHead(status).end("missing"));
      try {
        await expect(fetchExpectedMd5(server.url, NO_DELAY)).resolves.toBeNull();
        expect(server.requests()).toBe(1);
      } finally {
        await server.close();
      }
    },
  );

  it("treats a persistent server error as a failure, not as a missing checksum", async () => {
    const server = await serve((res) => res.writeHead(503).end("unavailable"));
    try {
      await expect(fetchExpectedMd5(server.url, NO_DELAY)).rejects.toThrow(
        /Could not fetch the OSM PBF checksum.*HTTP 503/,
      );
      expect(server.requests()).toBe(3);
    } finally {
      await server.close();
    }
  });

  it("recovers from a transient server error", async () => {
    const server = await serve((res, request) =>
      request === 1 ? res.writeHead(503).end("unavailable") : res.writeHead(200).end(VALID_SIDECAR),
    );
    try {
      await expect(fetchExpectedMd5(server.url, NO_DELAY)).resolves.toBe(VALID_MD5);
      expect(server.requests()).toBe(2);
    } finally {
      await server.close();
    }
  });

  it("treats a network failure as a failure, not as a missing checksum", async () => {
    const server = await serve((res) => res.writeHead(200).end(VALID_SIDECAR));
    await server.close();
    await expect(fetchExpectedMd5(server.url, NO_DELAY)).rejects.toThrow(
      /Could not fetch the OSM PBF checksum/,
    );
  });

  it("rejects an unparseable 2xx body without retrying", async () => {
    const server = await serve((res) => res.writeHead(200).end("<html>captive portal</html>"));
    try {
      await expect(fetchExpectedMd5(server.url, NO_DELAY)).rejects.toThrow(
        /not a valid MD5 sidecar/,
      );
      expect(server.requests()).toBe(1);
    } finally {
      await server.close();
    }
  });
});

describe("downloadOsm checksum verification", () => {
  it("fails before downloading when the checksum cannot be fetched", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-md5-"));
    const store = new StateStore(dataDir);
    const downloadImpl = vi.fn();
    try {
      await expect(
        downloadOsm({
          boundaryImpl: noBoundary,
          region: "europe/monaco",
          dataDir,
          store,
          checksumImpl: async () => {
            throw new Error("Could not fetch the OSM PBF checksum (synthetic)");
          },
          downloadImpl,
        }),
      ).rejects.toThrow(/Could not fetch the OSM PBF checksum/);
      expect(downloadImpl).not.toHaveBeenCalled();
      expect(store.getAll()).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("downloads without verification when the mirror publishes no checksum", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-md5-"));
    const store = new StateStore(dataDir);
    try {
      const result = await downloadOsm({
        boundaryImpl: noBoundary,
        region: "europe/monaco",
        dataDir,
        store,
        checksumImpl: async () => null,
        downloadImpl: async (_url, targetPath) => {
          copyFileSync(STAMPED_PBF, targetPath);
          return { published: true };
        },
      });
      expect(result.md5).toBeUndefined();
      expect(store.getAll()[0]?.md5).toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  /** A server that calls the copy at hand current, and sends `body` when asked regardless. */
  function serverHolding(body: Buffer | string) {
    const requests: Array<boolean | undefined> = [];
    const downloadImpl: NonNullable<DownloadOsmOptions["downloadImpl"]> = async (
      _url,
      targetPath,
      options,
    ) => {
      requests.push(options.onlyIfNewer);
      if (options.onlyIfNewer !== false) return { published: false };
      const tmp = `${targetPath}.tmp`;
      writeFileSync(tmp, body);
      await options.beforePublish?.(tmp);
      await options.withPublishLock?.(() => renameSync(tmp, targetPath));
      return { published: true };
    };
    return { requests, downloadImpl };
  }

  it("fetches the whole file when the current copy does not match the checksum", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-md5-"));
    const store = new StateStore(dataDir);
    try {
      mkdirSync(join(dataDir, "osm"), { mode: 0o755 });
      const target = join(dataDir, "osm", "europe-monaco.osm.pbf");
      writeFileSync(target, "an extract that was replaced while it was downloaded");
      const pbf = readFileSync(STAMPED_PBF);
      const md5 = createHash("md5").update(pbf).digest("hex");
      const { requests, downloadImpl } = serverHolding(pbf);

      const result = await downloadOsm({
        boundaryImpl: noBoundary,
        region: "europe/monaco",
        dataDir,
        store,
        checksumImpl: async () => md5,
        downloadImpl,
      });

      expect(requests).toEqual([undefined, false]);
      expect(result.md5).toBe(md5);
      expect(readFileSync(target).equals(pbf)).toBe(true);
      expect(store.getAll()[0]?.md5).toBe(md5);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("gives up when the whole file does not match either", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-md5-"));
    try {
      mkdirSync(join(dataDir, "osm"), { mode: 0o755 });
      writeFileSync(join(dataDir, "osm", "europe-monaco.osm.pbf"), "old");
      const { requests, downloadImpl } = serverHolding("corrupt");
      await expect(
        downloadOsm({
          boundaryImpl: noBoundary,
          region: "europe/monaco",
          dataDir,
          store: new StateStore(dataDir),
          checksumImpl: async () => "0".repeat(32),
          downloadImpl,
        }),
      ).rejects.toThrow(/checksum mismatch/);
      expect(requests).toEqual([undefined, false]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces a published checksum", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "openmapx-osm-md5-"));
    const store = new StateStore(dataDir);
    try {
      await expect(
        downloadOsm({
          boundaryImpl: noBoundary,
          region: "europe/monaco",
          dataDir,
          store,
          checksumImpl: async () => "0".repeat(32),
          downloadImpl: async (_url, targetPath, options) => {
            const tmp = `${targetPath}.tmp`;
            writeFileSync(tmp, "bytes");
            await options.beforePublish?.(tmp);
            renameSync(tmp, targetPath);
            return { published: true };
          },
        }),
      ).rejects.toThrow(/checksum mismatch/);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
