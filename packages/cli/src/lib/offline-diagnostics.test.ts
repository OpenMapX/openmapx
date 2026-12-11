import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DiagnosticsReport, diagnosticsReportSchema } from "@openmapx/core/diagnostics";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectOfflineReport,
  createOfflineDockerReads,
  OFFLINE_INSPECT_TEMPLATE,
  type OfflineDockerReads,
  redactionDomain,
  writePrivateFile,
  writeReportFile,
} from "./offline-diagnostics";

const NOW = new Date("2026-12-11T08:00:00.000Z");
const INFRA_DIR = "/home/erika/openmapx/infra/docker";
const REPORT = diagnosticsReportSchema.parse(
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../core/src/diagnostics/__fixtures__/report-v1.json"),
      "utf8",
    ),
  ),
);

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function temporaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-offline-report-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface FakeContainer {
  service: string;
  id: string;
  status: string;
  health?: string;
  restartCount: number;
  startedAt: string;
  image: string;
}

const API: FakeContainer = {
  service: "api",
  id: "a".repeat(64),
  status: "running",
  health: "healthy",
  restartCount: 0,
  startedAt: "2026-12-11T07:00:00.123456789Z",
  image: "ghcr.io/openmapx/api:2026.12.1",
};
const VALHALLA: FakeContainer = {
  service: "valhalla",
  id: "b".repeat(64),
  status: "running",
  health: "unhealthy",
  restartCount: 4,
  startedAt: "2026-12-11T07:30:00Z",
  image: "ghcr.io/openmapx/valhalla:2026.12.1",
};
const MARTIN: FakeContainer = {
  service: "martin",
  id: "c".repeat(64),
  status: "exited",
  restartCount: 0,
  startedAt: "0001-01-01T00:00:00Z",
  image: "ghcr.io/maplibre/martin:1",
};

/**
 * Docker as these reads see it: `inspect` fails the whole call when one id
 * no longer exists, naming it as Docker does, and `stats` lists every running
 * container of the host, not only the stack's.
 */
function recordingDocker(
  calls: string[][],
  options: { logs?: string[]; containers?: FakeContainer[]; listed?: string[] } = {},
): OfflineDockerReads {
  const containers = options.containers ?? [API, VALHALLA, MARTIN];
  const listed = options.listed ?? containers.map((c) => c.service);
  const byName = new Map(containers.map((c) => [`openmapx-${c.service}`, c]));
  return {
    async composePs() {
      calls.push(["composePs"]);
      return listed
        .map((service) => {
          const container = containers.find((c) => c.service === service);
          return JSON.stringify({
            ID: container?.id.slice(0, 12) ?? "dddddddddddd",
            Name: `openmapx-${service}`,
            Service: service,
            State: container?.status ?? "running",
            Health: container?.health ?? "",
            ExitCode: container?.status === "exited" ? 137 : 0,
            Command: '"/entrypoint --token=s3cr3t"',
            Labels: "com.docker.compose.project=openmapx,secret=yes",
            Publishers: [{ URL: "0.0.0.0", PublishedPort: 8080 }],
          });
        })
        .join("\n");
    },
    async inspect(ids) {
      calls.push(["inspect", ...ids]);
      const missing = ids.find((id) => !byName.has(id));
      if (missing)
        throw Object.assign(new Error("Command failed with exit code 1"), {
          stderr: `Error: No such object: ${missing}`,
        });
      return `${ids
        .map((id) => {
          const c = byName.get(id) as FakeContainer;
          return [
            JSON.stringify(c.id),
            JSON.stringify(c.status),
            c.health === undefined ? '"none"' : JSON.stringify(c.health),
            JSON.stringify(c.restartCount),
            JSON.stringify(c.startedAt),
            JSON.stringify(c.image),
          ].join(" ");
        })
        .join("\n")}\n`;
    },
    async stats() {
      calls.push(["stats"]);
      return [
        {
          Name: "openmapx-api",
          ID: API.id.slice(0, 12),
          CPUPerc: "2.50%",
          MemUsage: "300MiB / 15.62GiB",
        },
        {
          Name: "openmapx-valhalla",
          ID: VALHALLA.id.slice(0, 12),
          CPUPerc: "97.10%",
          MemUsage: "2GiB / 4GiB",
        },
        { Name: "someone-elses-db", ID: "eeeeeeeeeeee", CPUPerc: "1.00%", MemUsage: "1GiB / 2GiB" },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n");
    },
    async info() {
      calls.push(["info"]);
      return '8 16777216000 "29.1.0" "vfs"\n';
    },
    async logs(containerId, tail) {
      calls.push(["logs", containerId, String(tail)]);
      return options.logs ?? [];
    },
  };
}

const SERVICES = async () => [
  { id: "api", enabled: true, builtIn: true },
  { id: "valhalla", enabled: true, builtIn: true },
  { id: "martin", enabled: false, builtIn: true },
];
const CHECKS = async () => [
  {
    id: "env.owner",
    status: "pass" as const,
    message: "infra/docker/.env is the deployment's alone",
  },
];

describe("collectOfflineReport", () => {
  it("never asks Docker for environment or command, and filters what it collects", async () => {
    const calls: string[][] = [];
    const report = await collectOfflineReport({
      infraDir: INFRA_DIR,
      domain: "maps.example.org",
      docker: recordingDocker(calls, {
        logs: [
          "GET /search?q=x HTTP/1.1",
          "connect postgres://u:pw@db failed",
          "cannot read /home/erika/openmapx/infra/docker/data/valhalla",
          "tiles for maps.example.org are stale",
        ],
      }),
      services: SERVICES,
      checks: CHECKS,
      now: () => NOW,
    });
    expect(calls.flat().join(" ")).not.toMatch(/Config\.Env|Config\.Cmd|\.Env\b/);
    expect(report.collectedBy).toBe("host-cli");
    expect(report.generatedAt).toBe(NOW.toISOString());
    expect(report.attention).toEqual({ unavailable: "database not read offline" });
    expect(report.jobs).toEqual({ unavailable: "database not read offline" });
    expect(report.extensions).toEqual({ unavailable: "database not read offline" });
    expect(report.backups).toEqual({ unavailable: "database not read offline" });
    expect(report.logs.api).toEqual([]);
    const text = JSON.stringify(report);
    expect(text).not.toMatch(/pw@|\/home\/erika|maps\.example\.org|s3cr3t|secret=yes|8080/);
    expect(diagnosticsReportSchema.parse(report)).toEqual(report);
  });

  it("reads each container's state, health and statistics, and the tails of the failing ones", async () => {
    const calls: string[][] = [];
    const report = await collectOfflineReport({
      infraDir: INFRA_DIR,
      domain: null,
      docker: recordingDocker(calls, { logs: ["valhalla: tile set missing"] }),
      services: SERVICES,
      checks: CHECKS,
      now: () => NOW,
    });
    expect(report.services).toEqual([
      {
        id: "api",
        enabled: true,
        builtIn: true,
        state: "running",
        health: "healthy",
        restartCount: 0,
        startedAt: "2026-12-11T07:00:00.123Z",
        drift: null,
        cpuPercent: 2.5,
        memoryBytes: 300 * 1024 ** 2,
        memoryLimitBytes: null,
      },
      {
        id: "valhalla",
        enabled: true,
        builtIn: true,
        state: "running",
        health: "unhealthy",
        restartCount: 4,
        startedAt: "2026-12-11T07:30:00.000Z",
        drift: null,
        cpuPercent: 97.1,
        memoryBytes: 2 * 1024 ** 3,
        memoryLimitBytes: 4 * 1024 ** 3,
      },
      {
        id: "martin",
        enabled: false,
        builtIn: true,
        state: "exited (137)",
        health: null,
        restartCount: 0,
        startedAt: null,
        drift: null,
        cpuPercent: null,
        memoryBytes: null,
        memoryLimitBytes: null,
      },
    ]);
    expect(report.host).toEqual({ cpus: 8, memoryBytes: 16777216000, dockerVersion: "29.1.0" });
    expect(report.checks).toEqual(await CHECKS());
    expect(report.update).toEqual({ lastCheck: null, lastUpdate: null });
    expect(report.logs.services).toEqual({ valhalla: ["valhalla: tile set missing"] });
    expect(calls).toContainEqual(["logs", VALHALLA.id, "200"]);
    expect(calls.filter((call) => call[0] === "logs")).toHaveLength(1);
    expect(calls).toContainEqual([
      "inspect",
      "openmapx-api",
      "openmapx-valhalla",
      "openmapx-martin",
    ]);
  });

  it("leaves out a container removed between the listing and the inspect", async () => {
    const calls: string[][] = [];
    const report = await collectOfflineReport({
      infraDir: INFRA_DIR,
      domain: null,
      docker: recordingDocker(calls, { listed: ["api", "gone", "valhalla"] }),
      services: async () => [
        { id: "api", enabled: true, builtIn: true },
        { id: "valhalla", enabled: true, builtIn: true },
      ],
      checks: CHECKS,
      now: () => NOW,
    });
    expect(calls).toContainEqual(["inspect", "openmapx-api", "openmapx-gone", "openmapx-valhalla"]);
    expect(calls).toContainEqual(["inspect", "openmapx-gone"]);
    expect(Array.isArray(report.services) && report.services.map((s) => [s.id, s.state])).toEqual([
      ["api", "running"],
      ["valhalla", "running"],
    ]);
  });

  it("degrades the sections it cannot read instead of failing", async () => {
    const docker = recordingDocker([]);
    const report = await collectOfflineReport({
      infraDir: INFRA_DIR,
      domain: null,
      docker: {
        ...docker,
        composePs: async () => {
          throw new Error("Cannot connect to the Docker daemon at unix:///home/erika/docker.sock");
        },
        info: async () => {
          throw new Error("daemon down");
        },
      },
      services: SERVICES,
      checks: async () => {
        throw new Error("compose failed");
      },
      now: () => NOW,
    });
    expect(report.services).toEqual({ unavailable: "docker compose ps failed (Error)" });
    expect(report.host).toEqual({ unavailable: "docker info failed (Error)" });
    expect(report.checks).toEqual({ unavailable: "checks not gathered (Error)" });
    expect(JSON.stringify(report)).not.toMatch(/erika|docker\.sock/);
  });
});

describe("createOfflineDockerReads", () => {
  it("asks Docker only for the allowed fields", async () => {
    const calls: Array<{ args: string[]; compose: boolean }> = [];
    const reads = createOfflineDockerReads(async (args, options) => {
      calls.push({ args, compose: options.compose });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    await reads.composePs();
    await reads.inspect(["openmapx-api", "openmapx-web"]);
    await reads.stats();
    await reads.info();
    await reads.logs("a".repeat(64), 200);
    expect(calls).toEqual([
      { args: ["ps", "--all", "--format", "json"], compose: true },
      {
        args: [
          "container",
          "inspect",
          "--format",
          OFFLINE_INSPECT_TEMPLATE,
          "openmapx-api",
          "openmapx-web",
        ],
        compose: false,
      },
      { args: ["stats", "--no-stream", "--format", "{{json .}}"], compose: false },
      {
        args: [
          "info",
          "--format",
          "{{json .NCPU}} {{json .MemTotal}} {{json .ServerVersion}} {{json .Driver}}",
        ],
        compose: false,
      },
      { args: ["logs", "--tail", "200", "a".repeat(64)], compose: false },
    ]);
    expect(OFFLINE_INSPECT_TEMPLATE).toBe(
      '{{json .Id}} {{json .State.Status}} {{with index .State "Health"}}{{json .Status}}{{else}}"none"{{end}} {{json .RestartCount}} {{json .State.StartedAt}} {{json .Config.Image}}',
    );
    expect(calls.flatMap((call) => call.args).join(" ")).not.toMatch(
      /Config\.(Env|Cmd|Labels)|\.Env\b/,
    );
  });

  it("fails an inspect as Docker does, so a missing container can be told apart", async () => {
    const reads = createOfflineDockerReads(async () => ({
      stdout: "",
      stderr: "Error: No such object: openmapx-gone",
      exitCode: 1,
    }));
    await expect(reads.inspect(["openmapx-gone"])).rejects.toMatchObject({
      stderr: "Error: No such object: openmapx-gone",
    });
  });

  it("refuses a container argument that could be read as an option", async () => {
    const reads = createOfflineDockerReads(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    await expect(reads.inspect(["--format={{json .Config.Env}}"])).rejects.toThrow();
    await expect(reads.logs("--follow", 10)).rejects.toThrow();
  });
});

describe("redactionDomain", () => {
  function infraDir(envText: string | null, mode = 0o600): string {
    const dir = temporaryDir();
    if (envText !== null) {
      writeFileSync(join(dir, ".env"), envText);
      chmodSync(join(dir, ".env"), mode);
    }
    return dir;
  }

  it("redacts the domain of .env when the shell sets another", async () => {
    const dir = infraDir("DOMAIN=maps.example.org\nPOSTGRES_PASSWORD=x\n");
    const domain = redactionDomain(dir, { DOMAIN: "other.example.net" });
    expect(domain).toBe("maps.example.org");
    const report = await collectOfflineReport({
      infraDir: INFRA_DIR,
      domain,
      docker: recordingDocker([], { logs: ["tile request for maps.example.org failed"] }),
      services: SERVICES,
      checks: CHECKS,
      now: () => NOW,
    });
    expect(JSON.stringify(report)).not.toContain("maps.example.org");
    expect(report.logs.services.valhalla?.join("\n")).toContain("<domain>");
  });

  it("reads a .env the stack commands refuse for its mode", () => {
    const dir = infraDir("DOMAIN=maps.example.org\n", 0o666);
    expect(redactionDomain(dir, {})).toBe("maps.example.org");
  });

  it("falls back to the shell only without a .env, or without DOMAIN in it", () => {
    expect(redactionDomain(infraDir(null), { DOMAIN: "maps.example.org" })).toBe(
      "maps.example.org",
    );
    expect(redactionDomain(infraDir("OTHER=1\n"), { DOMAIN: "maps.example.org" })).toBe(
      "maps.example.org",
    );
    expect(redactionDomain(infraDir(null), {})).toBeNull();
  });

  it("refuses when .env exists but cannot be read", () => {
    const dir = temporaryDir();
    mkdirSync(join(dir, ".env"));
    expect(() => redactionDomain(dir, { DOMAIN: "maps.example.org" })).toThrow(
      /cannot be read.*nothing was written/,
    );
  });
});

describe("writeReportFile", () => {
  it("removes the partial file when a write fails", () => {
    const path = join(temporaryDir(), "r.json");
    let calls = 0;
    expect(() =>
      writePrivateFile(path, Buffer.from("0123456789"), (fd, buffer, offset) => {
        calls += 1;
        if (calls > 1) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, buffer, offset, 4);
      }),
    ).toThrow("no space");
    expect(existsSync(path)).toBe(false);
  });

  it("writes a private file and never overwrites one", () => {
    const path = join(temporaryDir(), "r.json");
    writeReportFile(path, REPORT);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(diagnosticsReportSchema.parse(JSON.parse(readFileSync(path, "utf8")))).toEqual(REPORT);
    expect(() => writeReportFile(path, REPORT as DiagnosticsReport)).toThrow(/exists/);
  });
});
