import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capturePreparedBuildEvidence, osmBuildSource } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { applyHardlinkPlan } from "@openmapx/hardlinks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../core/src/services/__fixtures__/release-provenance";
import {
  BUNDLE_MANIFEST_PATH,
  type BuildRecord,
  buildProvenance,
  exportBuildBundle,
  importBuildBundle,
  readBuildRecord,
  rollbackBuild,
  writeBuildRecord,
} from "../src/lib/build-artifacts";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, statfsSync: vi.fn(actual.statfsSync) };
});

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const OSRM_IMAGE = `ghcr.io/project-osrm/osrm-backend:latest@${DIGEST_A}`;
const MOTIS_IMAGE = `ghcr.io/motis-project/motis:latest@${DIGEST_A}`;

function motisRecord(): BuildRecord {
  return { ...osrmRecord(), service: "motis", runtimeImages: { motis: MOTIS_IMAGE } };
}
const BUNDLE_MANIFEST_DIR = BUNDLE_MANIFEST_PATH.split("/")[0] ?? "";

let tmp: string;
let buildHost: string;
let serveHost: string;

function writeServiceManifest(root: string, id: string, image: string, digest: string): void {
  mkdirSync(join(root, "services", id), { recursive: true });
  writeFileSync(
    join(root, "services", id, "service.json"),
    JSON.stringify({
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image, tag: "latest", digest, expose: [5000] },
      // OSRM consumes its own graph through the generation's hardlink plan.
      ...(id === "osrm"
        ? {
            produces: [{ type: "osrm-graph", sourceDir: "data/osrm-graph" }],
            consumes: [{ type: "osrm-graph", mountAt: "/data", readOnly: true, required: true }],
          }
        : {}),
    }),
  );
}

function makeHost(name: string, osrmDigest = DIGEST_A): string {
  const root = join(tmp, name);
  mkdirSync(join(root, "infra", "docker", "data"), { recursive: true });
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  writeServiceManifest(root, "osrm", "ghcr.io/project-osrm/osrm-backend", osrmDigest);
  writeServiceManifest(root, "motis", "ghcr.io/motis-project/motis", DIGEST_A);
  return root;
}

function dataDir(root: string): string {
  return join(root, "infra", "docker", "data");
}

function osrmRecord(): BuildRecord {
  return {
    schemaVersion: 1,
    service: "osrm",
    region: "europe/germany",
    sourcePbf: { name: "europe-germany.osm.pbf", sizeBytes: 3 },
    builtAt: "2026-10-03T00:00:00.000Z",
    runtimeImages: { osrm: OSRM_IMAGE },
    toolImages: {},
  };
}

async function applyOsrmPin(root: string) {
  const registry = new services.ServiceRegistry({ rootDir: root });
  await registry.load();
  // Only the image is relevant here. linkOsrmBuild exercises the real consumer plan.
  const selected = registry
    .list()
    .map((entry) => ({ ...entry, manifest: { ...entry.manifest, consumes: [] } }));
  await services.commitConfigurationGeneration({
    infraDir: join(root, "infra/docker"),
    services: selected,
    input: {
      domain: "maps.example.test",
      selectedRoots: ["osrm"],
      serviceConfigs: [],
      serviceSecrets: [],
    },
    allowMissingSelected: true,
  });
}

async function recordGraph(root: string, builtAt = osrmRecord().builtAt) {
  const record = await capturePreparedBuildEvidence({
    dataRoot: dataDir(root),
    record: {
      ...osrmRecord(),
      builtAt,
      schemaVersion: 2,
      sourceFingerprints: [{ id: "a".repeat(64), sha256: "b".repeat(64), sizeBytes: 3 }],
      artifactFingerprint: "0".repeat(64),
      bbox: [5, 47, 15, 55],
      sources: [osmBuildSource("2026-10-01T00:00:00.000Z")],
      formatVersion: OSRM_IMAGE,
      publisher: {
        instance: services.ensureInstanceId(join(root, "infra/docker")),
        release: "local",
      },
    },
  });
  writeBuildRecord(record, root);
}

async function seedOsrmBuild(root: string) {
  const graph = join(dataDir(root), "osrm-graph");
  mkdirSync(join(graph, "region.osrm.cells.d"), { recursive: true });
  writeFileSync(join(graph, "region.osrm"), "GRAPH");
  for (const name of ["region.osrm.partition", "region.osrm.cells", "region.osrm.mldgr"])
    writeFileSync(join(graph, name), name);
  writeFileSync(join(graph, "region.osrm.cells.d", "part"), "CELLS");
  writeFileSync(join(graph, "segment-speeds.csv"), "");
  writeFileSync(join(graph, "region.osm.pbf"), "PBF");
  await Promise.all([applyOsrmPin(root), applyOsrmPin(serveHost)]);
  await recordGraph(root);
}

const noneRunning = async () => [];

/** As `services build osrm` leaves it: the graph built from a linked source
 * extract, then linked into its consumer by the rendered generation's plan. */
async function linkOsrmBuild(root: string): Promise<void> {
  const data = dataDir(root);
  mkdirSync(join(data, "osm"), { recursive: true });
  rmSync(join(data, "osrm-graph/region.osm.pbf"));
  writeFileSync(join(data, "osm/europe-germany.osm.pbf"), "PBF");
  linkSync(join(data, "osm/europe-germany.osm.pbf"), join(data, "osrm-graph/region.osm.pbf"));
  const infraDir = join(root, "infra/docker");
  const registry = new services.ServiceRegistry({ rootDir: root });
  await registry.load();
  const { revisionId } = await services.commitConfigurationGeneration({
    infraDir,
    services: registry.list(),
    input: {
      domain: "maps.example.test",
      selectedRoots: ["osrm"],
      serviceConfigs: [],
      serviceSecrets: [],
    },
    allowMissingSelected: true,
  });
  const { readGenerationHardlinkPlan } = await import("@openmapx/core/build-artifacts");
  applyHardlinkPlan(readGenerationHardlinkPlan(infraDir, revisionId).plan, { rootDir: data });
  expect(lstatSync(join(data, "osrm/osrm-graph/region.osrm")).ino).toBe(
    lstatSync(join(data, "osrm-graph/region.osrm")).ino,
  );
}

/** Exports the build host's OSRM graph with `graph` as its main file. */
async function osrmBundle(name: string, graph: string): Promise<string> {
  writeFileSync(join(dataDir(buildHost), "osrm-graph/region.osrm"), graph);
  await recordGraph(buildHost, `2026-10-0${graph.at(-1)}T00:00:00.000Z`);
  const bundle = join(tmp, `${name}.tar`);
  await exportBuildBundle({
    runningServices: noneRunning,
    serviceId: "osrm",
    bundle,
    rootDir: buildHost,
  });
  return bundle;
}
const served = (root: string) =>
  readFileSync(join(dataDir(root), "osrm-graph/region.osrm"), "utf8");
const kept = (root: string) => {
  const path = join(dataDir(root), ".openmapx-previous/osrm/osrm-graph/region.osrm");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-build-artifacts-"));
  buildHost = makeHost("build");
  serveHost = makeHost("serve");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("build provenance", () => {
  const digest = (c: string) => `sha256:${c.repeat(64)}`;
  const release: services.ReleaseManifest = {
    schemaVersion: 1,
    release: "abc123-1-1",
    images: {
      api: `ghcr.io/openmapx/api@${digest("a")}`,
      web: `ghcr.io/openmapx/web@${digest("b")}`,
      "data-manager": `ghcr.io/openmapx/data-manager@${digest("c")}`,
      "ops-agent": `ghcr.io/openmapx/ops-agent@${digest("d")}`,
      "transitous-runner": `ghcr.io/openmapx/transitous-runner@${digest("e")}`,
    },
    ...releaseProvenance(),
  };

  function checkoutAtCommit(): string {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", buildHost, ...args], { encoding: "utf-8" }).trim();
    git("init", "-q");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "c",
    );
    return git("rev-parse", "HEAD");
  }

  const pinRelease = () =>
    services.commitConfigurationGeneration({
      infraDir: join(buildHost, "infra", "docker"),
      services: [],
      input: {
        domain: "maps.example.test",
        selectedRoots: [],
        serviceConfigs: [],
        serviceSecrets: [],
      },
      release,
    });

  it("records the checkout's commit and the pinned release for a checkout's CLI", async () => {
    const commit = checkoutAtCommit();
    await pinRelease();

    await expect(buildProvenance(buildHost, { bundled: false })).resolves.toEqual({
      revision: commit,
      release: "abc123-1-1",
    });
  });

  it("records only the release for the operations agent's CLI, which is not the checkout's code", async () => {
    checkoutAtCommit();
    await pinRelease();

    await expect(buildProvenance(buildHost, { bundled: true })).resolves.toEqual({
      release: "abc123-1-1",
    });
  });

  it("records nothing it cannot read", async () => {
    await expect(buildProvenance(buildHost, { bundled: true })).resolves.toEqual({});
  });
});

describe("build bundles", () => {
  it("keeps both generations when OSRM verification or confirmation fails", async () => {
    await seedOsrmBuild(buildHost);
    const target = { rootDir: serveHost, runningServices: noneRunning };
    for (const n of [1, 2]) {
      const bundle = await osrmBundle(`v${n}`, `GRAPH ${n}`);
      const sha256 = createHash("sha256").update(readFileSync(bundle)).digest("hex");
      await importBuildBundle({ ...target, bundle, sha256 });
    }
    const bundle = await osrmBundle("v3", "GRAPH 3");
    const digest = createHash("sha256").update(readFileSync(bundle)).digest("hex");
    const unchanged = () => {
      expect(served(serveHost)).toBe("GRAPH 2");
      expect(kept(serveHost)).toBe("GRAPH 1");
    };
    const confirm = vi.fn(async () => false);
    await expect(
      importBuildBundle({ ...target, bundle, confirm, sha256: "0".repeat(64) }),
    ).rejects.toThrow(/SHA-256 does not match/);
    expect(confirm).not.toHaveBeenCalled();
    unchanged();
    await expect(importBuildBundle({ ...target, bundle, confirm, sha256: digest })).rejects.toThrow(
      /not confirmed/,
    );
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ formatVersion: OSRM_IMAGE, bbox: [5, 47, 15, 55] }),
      digest,
    );
    unchanged();

    const unpacked = join(tmp, "unpacked");
    mkdirSync(unpacked);
    execFileSync("tar", ["-xf", bundle, "-C", unpacked]);
    const path = join(unpacked, BUNDLE_MANIFEST_PATH);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const { statfsSync } = await import("node:fs");
    vi.mocked(statfsSync).mockReturnValueOnce({
      ...statfsSync(tmp, { bigint: true }),
      bsize: 1n,
      bavail: 64n * 1024n * 1024n + BigInt(manifest.requiredBytes) - 1n,
    });
    await expect(importBuildBundle({ ...target, bundle })).rejects.toThrow(/Not enough free space/);
    unchanged();
    for (const [patch, refusal] of [
      [{ formatVersion: "unsupported" }, /Unsupported OSRM graph format/],
      [
        {
          sources: undefined,
          publisher: undefined,
          formatVersion: undefined,
          bbox: undefined,
          requiredBytes: undefined,
        },
        /Missing OSRM transfer metadata/,
      ],
      [{ requiredBytes: 1 }, /space requirement/],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...manifest, ...patch }));
      const altered = join(tmp, "altered.tar");
      execFileSync(
        "tar",
        ["--no-xattrs", "-cf", altered, "-C", unpacked, BUNDLE_MANIFEST_DIR, "osrm-graph"],
        { env: { ...process.env, COPYFILE_DISABLE: "1" } },
      );
      await expect(importBuildBundle({ ...target, bundle: altered })).rejects.toThrow(refusal);
      unchanged();
    }
    // A checkout with the original manifest does not undo the applied image change.
    writeServiceManifest(serveHost, "osrm", "ghcr.io/project-osrm/osrm-backend", DIGEST_B);
    await applyOsrmPin(serveHost);
    writeServiceManifest(serveHost, "osrm", "ghcr.io/project-osrm/osrm-backend", DIGEST_A);
    await expect(importBuildBundle({ ...target, bundle })).rejects.toThrow(
      /different runtime images/,
    );
    unchanged();
  }, 60000);

  it.each(["import", "export"] as const)(
    "refuses a live target owner before CLI %s publication",
    async (action) => {
      await seedOsrmBuild(buildHost);
      const bundle = join(tmp, "owned.tar");
      await exportBuildBundle({
        runningServices: noneRunning,
        serviceId: "osrm",
        bundle,
        rootDir: buildHost,
      });
      const control = await import("@openmapx/core/build-artifacts"),
        ops = await import("@openmapx/core/ops");
      const targetHost = action === "import" ? serveHost : buildHost;
      const infraDir = join(targetHost, "infra/docker");
      await control.provisionControlDirectories(infraDir);
      const installation = control.openControlInstallation({
        infraDir,
        role: "host-cli",
        serviceIds: ["osrm", "motis"],
      });
      let lease: import("@openmapx/core/build-artifacts").TargetLeaseAuthority | undefined;
      try {
        const admittedAt = Date.now(),
          deadlineAt = admittedAt + 60000,
          operation = {
            kind: "service.logs.follow" as const,
            serviceId: "osrm",
            tail: 1,
            maxDurationSeconds: 30,
          },
          operationFingerprint = ops.opsOperationFingerprint(operation),
          execution = {
            executor: "host-cli" as const,
            principal: "host-cli" as const,
            executionId: randomUUID(),
            operationKey: ops.createControlRootOperationKey({
              notAfter: deadlineAt,
              nonce: randomBytes(16),
            }),
            operationFingerprint,
            deadlineAt,
            fingerprint: ops.executionFingerprint({
              kind: operation.kind,
              operationFingerprint,
              deadlineAt,
            }),
          },
          authority = await control.retainAdmittedControlExecution(installation, {
            execution,
            kind: operation.kind,
            operation,
            admittedAt,
            requestedDeadlineAt: deadlineAt,
            serviceIds: ["osrm"],
          });
        lease = await control.acquireArtifactTargetLease({
          serviceIds: ["osrm"],
          owner: authority,
        });
        await expect(
          action === "import"
            ? importBuildBundle({ bundle, rootDir: serveHost, runningServices: noneRunning })
            : exportBuildBundle({
                runningServices: noneRunning,
                serviceId: "osrm",
                bundle: join(tmp, "busy-export.tar"),
                rootDir: buildHost,
              }),
        ).rejects.toThrow(/busy|lease|owned/i);
        if (action === "import")
          expect(existsSync(join(dataDir(serveHost), "osrm-graph/region.osrm"))).toBe(false);
        else expect(existsSync(join(tmp, "busy-export.tar"))).toBe(false);
      } finally {
        if (lease) control.closeArtifactTargetLeaseHandle(lease);
        control.closeControlInstallation(installation);
      }
    },
    60000,
  );
  it("retains imported source provenance with fresh local output identities", async () => {
    await seedOsrmBuild(buildHost);
    const sourceFingerprints = [{ id: "a".repeat(64), sha256: "b".repeat(64), sizeBytes: 3 }];
    const path = join(tmp, "v2.tar");
    await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "osrm",
      bundle: path,
      rootDir: buildHost,
    });
    await importBuildBundle({ bundle: path, rootDir: serveHost, runningServices: noneRunning });
    expect(readBuildRecord("osrm", serveHost)).toMatchObject({
      schemaVersion: 2,
      sourceFingerprints,
    });
    const evidence = JSON.parse(
      readFileSync(join(dataDir(serveHost), ".openmapx-builds/osrm.evidence.json"), "utf8"),
    );
    expect(evidence.record.sourceFingerprints).toEqual(sourceFingerprints);
    expect(
      evidence.files.find((file: { path: string }) => file.path === "osrm-graph/region.osrm"),
    ).toMatchObject({
      sizeBytes: 5,
      inode: String(lstatSync(join(dataDir(serveHost), "osrm-graph/region.osrm")).ino),
    });
  }, 60000);

  it("round-trips a build to another host, dropping staged inputs and recording provenance", async () => {
    await seedOsrmBuild(buildHost);
    const bundle = join(tmp, "osrm.tar");
    const exported = await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "osrm",
      bundle,
      rootDir: buildHost,
    });

    expect(exported.archiveSha256).toBe(
      createHash("sha256").update(readFileSync(bundle)).digest("hex"),
    );
    expect(exported.files.map((file) => file.path)).toEqual([
      "osrm-graph/region.osrm",
      "osrm-graph/region.osrm.cells",
      "osrm-graph/region.osrm.cells.d/part",
      "osrm-graph/region.osrm.mldgr",
      "osrm-graph/region.osrm.partition",
      "osrm-graph/segment-speeds.csv",
    ]);

    const liveGraph = join(dataDir(serveHost), "osrm-graph");
    mkdirSync(liveGraph, { recursive: true });
    writeFileSync(join(liveGraph, "region.osrm"), "OLD");

    const imported = await importBuildBundle({
      bundle,
      rootDir: serveHost,
      runningServices: noneRunning,
    });

    expect(imported.service).toBe("osrm");
    expect(readFileSync(join(liveGraph, "region.osrm"), "utf-8")).toBe("GRAPH");
    expect(readFileSync(join(liveGraph, "region.osrm.cells.d", "part"), "utf-8")).toBe("CELLS");
    expect(existsSync(join(liveGraph, "region.osm.pbf"))).toBe(false);
    expect(existsSync(join(dataDir(serveHost), ".openmapx-import"))).toBe(false);
    expect(readBuildRecord("osrm", serveHost)).toMatchObject({ ...osrmRecord(), schemaVersion: 2 });
    // Real private-journal export and import each fsync their retained ownership.
  }, 60000);

  it("refuses a bundle built for a different runtime image", async () => {
    await seedOsrmBuild(buildHost);
    const otherServe = makeHost("serve-other", DIGEST_B);
    await applyOsrmPin(otherServe);
    writeServiceManifest(otherServe, "osrm", "ghcr.io/project-osrm/osrm-backend", DIGEST_A);
    const bundle = join(tmp, "osrm.tar");
    await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "osrm",
      bundle,
      rootDir: buildHost,
    });

    await expect(
      importBuildBundle({ bundle, rootDir: otherServe, runningServices: noneRunning }),
    ).rejects.toThrow(/different runtime images.*osrm/);
    expect(existsSync(join(dataDir(otherServe), "osrm-graph"))).toBe(false);
  });

  it("refuses to swap while a consumer is running", async () => {
    await seedOsrmBuild(buildHost);
    const bundle = join(tmp, "osrm.tar");
    await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "osrm",
      bundle,
      rootDir: buildHost,
    });

    await expect(
      importBuildBundle({
        bundle,
        rootDir: serveHost,
        runningServices: async (ids) => ids.filter((id) => id === "osrm"),
      }),
    ).rejects.toThrow(/osrm is running/);
  });

  it("rejects a bundle whose contents no longer match its manifest", async () => {
    await seedOsrmBuild(buildHost);
    const bundle = join(tmp, "osrm.tar");
    await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "osrm",
      bundle,
      rootDir: buildHost,
    });

    const unpacked = join(tmp, "unpacked");
    mkdirSync(unpacked);
    execFileSync("tar", ["-xf", bundle, "-C", unpacked]);
    writeFileSync(join(unpacked, "osrm-graph", "region.osrm"), "TAMPERED");
    const tampered = join(tmp, "tampered.tar");
    execFileSync(
      "tar",
      ["--no-xattrs", "-cf", tampered, "-C", unpacked, BUNDLE_MANIFEST_DIR, "osrm-graph"],
      { env: { ...process.env, COPYFILE_DISABLE: "1" } },
    );

    await expect(
      importBuildBundle({ bundle: tampered, rootDir: serveHost, runningServices: noneRunning }),
    ).rejects.toThrow(/failed verification: osrm-graph\/region.osrm/);
  });

  it("rejects extra entries the manifest does not list", async () => {
    await seedOsrmBuild(buildHost);
    const bundle = join(tmp, "osrm.tar");
    await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "osrm",
      bundle,
      rootDir: buildHost,
    });

    const unpacked = join(tmp, "unpacked");
    mkdirSync(unpacked);
    execFileSync("tar", ["-xf", bundle, "-C", unpacked]);
    writeFileSync(join(unpacked, "osrm-graph", "extra"), "X");
    const padded = join(tmp, "padded.tar");
    execFileSync(
      "tar",
      ["--no-xattrs", "-cf", padded, "-C", unpacked, BUNDLE_MANIFEST_DIR, "osrm-graph"],
      { env: { ...process.env, COPYFILE_DISABLE: "1" } },
    );

    await expect(
      importBuildBundle({ bundle: padded, rootDir: serveHost, runningServices: noneRunning }),
    ).rejects.toThrow(/does not list: osrm-graph\/extra/);
  });

  it("rejects a bundle whose artifact root is a symlink", async () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "region.osrm"), "X");
    const crafted = join(tmp, "crafted");
    mkdirSync(join(crafted, BUNDLE_MANIFEST_DIR), { recursive: true });
    writeFileSync(
      join(crafted, BUNDLE_MANIFEST_PATH),
      JSON.stringify({
        ...osrmRecord(),
        dirs: ["osrm-graph"],
        directories: ["osrm-graph"],
        files: [
          {
            path: "osrm-graph/region.osrm",
            sizeBytes: 1,
            sha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
          },
        ],
      }),
    );
    symlinkSync(outside, join(crafted, "osrm-graph"));
    const bundle = join(tmp, "crafted.tar");
    execFileSync(
      "tar",
      ["--no-xattrs", "-cf", bundle, "-C", crafted, BUNDLE_MANIFEST_DIR, "osrm-graph"],
      { env: { ...process.env, COPYFILE_DISABLE: "1" } },
    );

    await expect(
      importBuildBundle({ bundle, rootDir: serveHost, runningServices: noneRunning }),
    ).rejects.toThrow(/Unsupported tar type/);
    expect(existsSync(join(dataDir(serveHost), "osrm-graph"))).toBe(false);
  });

  it("resolves a relative bundle path against the invoking directory", async () => {
    await seedOsrmBuild(buildHost);
    const previous = process.env.INIT_CWD;
    process.env.INIT_CWD = tmp;
    try {
      await exportBuildBundle({
        runningServices: noneRunning,
        serviceId: "osrm",
        bundle: "relative.tar",
        rootDir: buildHost,
      });
      expect(existsSync(join(tmp, "relative.tar"))).toBe(true);
      await importBuildBundle({
        bundle: "relative.tar",
        rootDir: serveHost,
        runningServices: noneRunning,
      });
      expect(existsSync(join(dataDir(serveHost), "osrm-graph", "region.osrm"))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.INIT_CWD;
      else process.env.INIT_CWD = previous;
    }
  });

  it("refuses to export MOTIS import output that the build record names no MOTIS image for", async () => {
    const data = dataDir(buildHost);
    mkdirSync(join(data, "motis", "live", "data"), { recursive: true });
    mkdirSync(join(data, "motis-feed-proxy"), { recursive: true });
    writeBuildRecord({ ...osrmRecord(), service: "motis", runtimeImages: {} }, buildHost);

    await expect(
      exportBuildBundle({
        runningServices: noneRunning,
        serviceId: "motis",
        bundle: join(tmp, "m.tar"),
        rootDir: buildHost,
      }),
    ).rejects.toThrow(/names no MOTIS image/);
  });

  it("explains that transit sync output has no MOTIS build record to export", async () => {
    mkdirSync(join(dataDir(buildHost), "motis", "live", "data"), { recursive: true });
    await expect(
      exportBuildBundle({
        runningServices: noneRunning,
        serviceId: "motis",
        bundle: join(tmp, "m.tar"),
        rootDir: buildHost,
      }),
    ).rejects.toThrow(/Transit sync does not record its MOTIS builds yet/);
  });

  it("requires a build record before exporting", async () => {
    mkdirSync(join(dataDir(buildHost), "osrm-graph"), { recursive: true });
    await expect(
      exportBuildBundle({
        runningServices: noneRunning,
        serviceId: "osrm",
        bundle: join(tmp, "x.tar"),
        rootDir: buildHost,
      }),
    ).rejects.toThrow(/No build record for "osrm"/);
  });

  it("exports a graph after the build linked it into its consumer, and nothing linked elsewhere", async () => {
    await seedOsrmBuild(buildHost);
    await linkOsrmBuild(buildHost);
    const exported = await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "osrm",
      bundle: join(tmp, "linked.tar"),
      rootDir: buildHost,
    });
    expect(exported.files.map((file) => file.path)).toContain("osrm-graph/region.osrm");
    expect(exported.files.map((file) => file.path)).not.toContain("osrm-graph/region.osm.pbf");
    await importBuildBundle({
      bundle: join(tmp, "linked.tar"),
      rootDir: serveHost,
      runningServices: noneRunning,
    });
    expect(served(serveHost)).toBe("GRAPH");

    // A link outside the consumer targets could carry another file's content out.
    // With a retained digest the refusal comes under the export's target lease.
    linkSync(
      join(dataDir(buildHost), "osrm-graph/region.osrm.cells"),
      join(dataDir(buildHost), "elsewhere"),
    );
    await expect(
      exportBuildBundle({
        runningServices: noneRunning,
        serviceId: "osrm",
        bundle: join(tmp, "escaped.tar"),
        rootDir: buildHost,
      }),
    ).rejects.toThrow(/linked outside its consumers: osrm-graph\/region.osrm.cells/);
    // The refusal released the target: the export runs again once the link is gone.
    rmSync(join(dataDir(buildHost), "elsewhere"));
    await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "osrm",
      bundle: join(tmp, "retried.tar"),
      rootDir: buildHost,
    });
  }, 60000);

  it("keeps one previous generation and rolls back to it and forward again", async () => {
    await seedOsrmBuild(buildHost);
    const first = await osrmBundle("first", "GRAPH 1"),
      second = await osrmBundle("second", "GRAPH 2"),
      third = await osrmBundle("third", "GRAPH 3");
    const importing = (bundle: string) =>
      importBuildBundle({ bundle, rootDir: serveHost, runningServices: noneRunning });
    const rollback = () =>
      rollbackBuild({ serviceId: "osrm", rootDir: serveHost, runningServices: noneRunning });

    await importing(first);
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 1", null]);
    await expect(rollback()).rejects.toThrow(/No previous osrm data/);
    await importing(second);
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 2", "GRAPH 1"]);

    // A failed refresh changes neither the served nor the kept generation.
    const truncated = join(tmp, "truncated.tar");
    writeFileSync(truncated, readFileSync(third).subarray(0, 3000));
    await expect(importing(truncated)).rejects.toThrow(/Truncated/);
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 2", "GRAPH 1"]);

    await importing(third);
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 3", "GRAPH 2"]);
    expect(readdirSync(join(dataDir(serveHost), ".openmapx-previous"))).toEqual(["osrm"]);

    await expect(
      rollbackBuild({
        serviceId: "osrm",
        rootDir: serveHost,
        runningServices: async (ids) => ids.filter((id) => id === "osrm"),
      }),
    ).rejects.toThrow(/osrm is running/);
    const rolledBack = await rollback();
    expect(rolledBack.builtAt).toBe(readBuildRecord("osrm", serveHost)?.builtAt);
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 2", "GRAPH 3"]);
    await rollback();
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 3", "GRAPH 2"]);
    expect(
      readdirSync(dataDir(serveHost)).filter((name) => name.startsWith(".openmapx-import")),
    ).toEqual([]);
  }, 120000);

  it("refuses an import before unpacking when the data filesystem cannot hold it", async () => {
    await seedOsrmBuild(buildHost);
    const bundle = await osrmBundle("first", "GRAPH 1");
    const { statfsSync } = await import("node:fs");
    const actual = statfsSync(tmp, { bigint: true });
    vi.mocked(statfsSync).mockReturnValueOnce({ ...actual, bavail: 1n, bsize: 4096n });
    await expect(
      importBuildBundle({ bundle, rootDir: serveHost, runningServices: noneRunning }),
    ).rejects.toThrow(/Not enough free space on the data filesystem/);
    expect(readdirSync(dataDir(serveHost))).toEqual([]);
  }, 60000);

  it("checks free inodes only where the filesystem counts them", async () => {
    await seedOsrmBuild(buildHost);
    const bundle = await osrmBundle("first", "GRAPH 1");
    const { statfsSync } = await import("node:fs");
    const actual = statfsSync(tmp, { bigint: true });
    vi.mocked(statfsSync).mockReturnValueOnce({ ...actual, files: 1000n, ffree: 1n });
    await expect(
      importBuildBundle({ bundle, rootDir: serveHost, runningServices: noneRunning }),
    ).rejects.toThrow(/1 inodes are free/);
    // btrfs reports no inode counts at all.
    vi.mocked(statfsSync).mockReturnValueOnce({ ...actual, files: 0n, ffree: 0n });
    await importBuildBundle({ bundle, rootDir: serveHost, runningServices: noneRunning });
    expect(served(serveHost)).toBe("GRAPH 1");
  }, 60000);

  it("moves the kept generation back when its publication fails before any move", async () => {
    await seedOsrmBuild(buildHost);
    for (const [name, graph] of [
      ["first", "GRAPH 1"],
      ["second", "GRAPH 2"],
    ] as const)
      await importBuildBundle({
        bundle: await osrmBundle(name, graph),
        rootDir: serveHost,
        runningServices: noneRunning,
      });
    // Publication reads every kept file again; an unreadable one throws.
    const keptFile = join(dataDir(serveHost), ".openmapx-previous/osrm/osrm-graph/region.osrm");
    chmodSync(keptFile, 0o000);
    const rollback = () =>
      rollbackBuild({ serviceId: "osrm", rootDir: serveHost, runningServices: noneRunning });
    await expect(rollback()).rejects.toThrow(/not committed \(failed: .*EACCES/);
    chmodSync(keptFile, 0o600);
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 2", "GRAPH 1"]);
    expect(
      readdirSync(dataDir(serveHost)).filter((name) => name.startsWith(".openmapx-import")),
    ).toEqual([]);
    // The target was released: the same rollback now succeeds.
    await rollback();
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 1", "GRAPH 2"]);
  }, 60000);

  it("refuses to roll back to a kept generation whose files changed, and keeps it", async () => {
    await seedOsrmBuild(buildHost);
    const first = await osrmBundle("first", "GRAPH 1"),
      second = await osrmBundle("second", "GRAPH 2");
    for (const bundle of [first, second])
      await importBuildBundle({ bundle, rootDir: serveHost, runningServices: noneRunning });
    writeFileSync(
      join(dataDir(serveHost), ".openmapx-previous/osrm/osrm-graph/region.osrm"),
      "GRAPH X",
    );
    await expect(
      rollbackBuild({ serviceId: "osrm", rootDir: serveHost, runningServices: noneRunning }),
    ).rejects.toThrow(/not committed/);
    expect([served(serveHost), kept(serveHost)]).toEqual(["GRAPH 2", "GRAPH X"]);
  }, 60000);

  it("refuses symlinks inside an artifact", async () => {
    await seedOsrmBuild(buildHost);
    symlinkSync("/etc/passwd", join(dataDir(buildHost), "osrm-graph", "link"));
    await expect(
      exportBuildBundle({
        runningServices: noneRunning,
        serviceId: "osrm",
        bundle: join(tmp, "x.tar"),
        rootDir: buildHost,
      }),
    ).rejects.toThrow(/Refusing symlink in build artifact: osrm-graph\/link/);
  });

  it("requires rebuilding legacy MOTIS output before exporting generated credentials", async () => {
    const data = dataDir(buildHost);
    mkdirSync(join(data, "motis/slots/A/data"), { recursive: true });
    symlinkSync("slots/A", join(data, "motis/live"));
    mkdirSync(join(data, "motis-feed-proxy/conf"), { recursive: true });
    writeFileSync(join(data, "motis-feed-proxy/conf/default.conf"), "secret-api-key");
    writeBuildRecord(motisRecord(), buildHost);
    await expect(
      exportBuildBundle({
        runningServices: noneRunning,
        serviceId: "motis",
        bundle: join(tmp, "motis.tar"),
        rootDir: buildHost,
      }),
    ).rejects.toThrow(/retained portable source metadata/);
  });

  it("keeps the active MOTIS slot unchanged until target credential materialization exists", async () => {
    const source = dataDir(buildHost);
    mkdirSync(join(source, "motis/live/data"), { recursive: true });
    mkdirSync(join(source, "motis-feed-proxy"), { recursive: true });
    writeFileSync(join(source, "motis/live/data/tt.bin"), "NEW");
    writeFileSync(
      join(source, "motis/live/portable-sources.json"),
      JSON.stringify({ version: 1, sourceFingerprints: [], credentialRequirements: [] }),
    );
    writeBuildRecord(motisRecord(), buildHost);
    const bundle = join(tmp, "motis.tar");
    await exportBuildBundle({
      runningServices: noneRunning,
      serviceId: "motis",
      bundle,
      rootDir: buildHost,
    });
    const target = dataDir(serveHost);
    const slotA = join(target, "motis/slots/A");
    mkdirSync(join(slotA, "data"), { recursive: true });
    writeFileSync(join(slotA, "data/tt.bin"), "OLD");
    symlinkSync(slotA, join(target, "motis/live"));
    await expect(
      importBuildBundle({ bundle, rootDir: serveHost, runningServices: noneRunning }),
    ).rejects.toThrow(/generated destination configuration/);
    expect(lstatSync(join(target, "motis/live")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(slotA, "data/tt.bin"), "utf8")).toBe("OLD");
  });
});

it("rejects a missing manifest without changing live artifacts or retaining staging", async () => {
  const bundle = join(tmp, "invalid.tar");
  writeFileSync(bundle, Buffer.alloc(1024));
  const liveGraph = join(dataDir(serveHost), "osrm-graph");
  mkdirSync(liveGraph);
  writeFileSync(join(liveGraph, "region.osrm"), "OLD");
  await expect(
    importBuildBundle({
      bundle,
      rootDir: serveHost,
      runningServices: noneRunning,
    }),
  ).rejects.toThrow("Bundle has no manifest");
  expect(readFileSync(join(liveGraph, "region.osrm"), "utf8")).toBe("OLD");
  expect(readdirSync(dataDir(serveHost))).toEqual(["osrm-graph"]);
});
