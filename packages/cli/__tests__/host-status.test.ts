import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HOST_STATUS_FILE,
  HOST_STATUS_MAX_AGE_MS,
  HOST_UPDATE_CHECK_MS,
  readHostStatus,
} from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { expect, it, vi } from "vitest";
import { cliProcessOptions } from "../src/lib/execution-deadline";
import { checkForUpdates, publishHostStatus } from "../src/lib/host-status";

vi.mock("../src/lib/release-inspection", async (load) => ({
  ...(await load<typeof import("../src/lib/release-inspection")>()),
  releaseInspection: () => ({ inspectSystem: () => null }),
}));

it("publishes only public observations and refuses expired, future, malformed or linked status", async () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-host-status-"));
  const infra = join(root, "infra", "docker");
  const file = join(infra, HOST_STATUS_FILE);
  try {
    mkdirSync(infra, { recursive: true });
    mkdirSync(join(root, "services"));
    writeFileSync(join(root, "pnpm-workspace.yaml"), "");
    writeFileSync(join(root, "turbo.json"), "{}");
    services.prepareAgentStores(infra);
    expect(readHostStatus(infra)).toBeNull();
    writeFileSync(
      join(infra, ".env"),
      "POSTGRES_PASSWORD=never-publish-this\nBACKUP_RECIPIENTS=\n",
      { mode: 0o600 },
    );
    const registry = {
      list: () => ["api", "web", "postgis"].map((id) => ({ manifest: { id, container: {} } })),
      retiredServiceIds: () => new Set(["retired"]),
    } as unknown as services.ServiceRegistry;
    const item = {
      serviceId: "api",
      reading: { state: "running", containerId: "a".repeat(64), health: "healthy" },
      restartCount: 2,
      startedAt: "2026-01-02T03:04:05.000000123Z",
      imageId: null,
      revisionId: null,
      configHash: null,
    };
    await publishHostStatus(
      root,
      registry,
      new Map([
        ["api", item],
        ["web", null],
        ["retired", null],
      ]),
      async (args) => (args[0] === "info" ? "overlay2" : "disk 4096 12 4084 1% /"),
    );
    const data = readFileSync(file, "utf8");
    expect(data).not.toContain("never-publish-this");
    const at = JSON.parse(data).at;
    expect(readHostStatus(infra, at)).toMatchObject({
      services: {
        retiredContainerIds: ["retired"],
        services: [
          { serviceId: "api", health: "healthy", restartCount: 2 },
          { serviceId: "web", state: "unverified" },
          { serviceId: "postgis", state: "stopped" },
        ],
      },
      postgres: { availableBytes: 4084 * 1024 },
      backup: { recipients: [] },
    });
    const oversized = Array.from({ length: 200 }, (_, i) => ({
      manifest: {
        id: `svc-${i}`,
        container: {},
        configSchema: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 30 }, (_, k) => [`FIELD_${k}`, { type: "string" }]),
          ),
        },
      },
    }));
    await publishHostStatus(
      root,
      { ...registry, list: () => oversized } as unknown as services.ServiceRegistry,
      new Map(),
      async () => "disk 4096 12 4084 1% /",
    );
    const fresh = readHostStatus(infra);
    expect(fresh?.sources).toBeNull();
    expect(fresh?.release.engineHolds).toEqual([]);
    expect(fresh?.services?.services).toHaveLength(200);
    expect(fresh?.postgres?.availableBytes).toBe(4084 * 1024);
    writeFileSync(file, data);
    expect(readHostStatus(infra, at - 1)).toBeNull();
    expect(readHostStatus(infra, at + HOST_STATUS_MAX_AGE_MS)).toBeNull();
    writeFileSync(file, "{");
    expect(readHostStatus(infra, at)).toBeNull();
    unlinkSync(file);
    writeFileSync(join(root, "other"), data, { mode: 0o600 });
    symlinkSync(join(root, "other"), file);
    expect(readHostStatus(infra, at)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const query = vi.hoisted(() => vi.fn(async () => "1"));
vi.mock("../src/lib/backup-schedule", () => ({ apiDatabaseQuery: query }));
const pull = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/release", () => ({ checkRelease: pull }));
it("aborts a hung registry pull and records its failure within one watchdog tick", async () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-pull-"));
  vi.useFakeTimers();
  try {
    vi.stubEnv("OPENMAPX_RELEASE", "main");
    mkdirSync(join(root, "infra/docker"), { recursive: true });
    mkdirSync(join(root, "services"));
    writeFileSync(join(root, "pnpm-workspace.yaml"), "");
    writeFileSync(join(root, "turbo.json"), "{}");
    writeFileSync(join(root, "infra/docker/.env"), "", { mode: 0o600 });
    let signal: AbortSignal | undefined;
    pull.mockImplementation(() => {
      signal = cliProcessOptions().cancelSignal;
      return new Promise(() => {});
    });
    const result = checkForUpdates(root);
    await vi.advanceTimersByTimeAsync(HOST_UPDATE_CHECK_MS);
    await result;
    expect(signal?.aborted).toBe(true);
    expect(query).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.stringContaining("last_error='The host release check did not finish.'"),
    );
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
