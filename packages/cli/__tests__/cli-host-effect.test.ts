import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { runsInAgent } from "../src/lib/agent-integrations";
import { dockerDaemonReachable } from "../src/lib/docker";
import {
  guidedSettlementFailure,
  HostTargetsBusyError,
  leasedHostEffect,
  withHostTargets,
  withServiceLease,
} from "../src/lib/host-effect";

vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerDaemonReachable: vi.fn(),
}));
vi.mock("../src/lib/agent-integrations", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-integrations")>()),
  runsInAgent: vi.fn(() => false),
}));

let root: string;
let infraDir: string;
let errors: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-host-effect-"));
  infraDir = join(root, "infra/docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  errors = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    errors.push(String(line));
  });
  vi.mocked(dockerDaemonReachable).mockReset().mockResolvedValue(true);
  vi.mocked(runsInAgent).mockReset().mockReturnValue(false);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const held = () => heldTargets(infraDir);
const { releaseLeaseSettlement } = control;
const storeLeases = () =>
  control
    .openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" })
    .list();
const leaseOf = (target: string) => storeLeases().find((lease) => lease.targets.includes(target));

/** Another execution's lease on `targets`; the returned function settles and releases it. */
async function holdTargets(targets: string[], kind = "service.restart") {
  const owner = {
    executor: "ops-agent" as const,
    principal: "api" as const,
    executionId: `job1_${randomUUID().replaceAll("-", "")}`,
    operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: Date.now() + 60_000,
  };
  const backend = control.localLeaseBackend(
    control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" }),
  );
  const { leaseId } = await backend.acquire({ owner, ownerKind: kind, targets });
  return async () => {
    await backend.settle({
      leaseId,
      key: null,
      settlement: {
        identity: owner,
        outcome: "committed",
        publication: "committed",
        terminalReceiptDigest: "c".repeat(64),
      },
    });
    await backend.release({ leaseId });
  };
}
it.each([
  "release.apply",
  "release.finish",
  "release.revert",
  "backup.restore",
  "backup.restore-instance",
  "backup.create",
  "services.stop",
  "compose.down",
  "configurationMaintenance.prepare",
])("defers the host backup timer for a held %s lease", async (kind) => {
  const { runDueBackup } = await import("../src/lib/backup-schedule");
  writeFileSync(join(infraDir, ".env"), "BACKUPS_SCHEDULE_ENABLED=true", { mode: 0o600 });
  const release = await holdTargets(["postgis"], kind);
  try {
    const host = {
      create: vi.fn(),
      discover: async () => [{ id: "postgis" }],
      remove: vi.fn(),
      restoreTest: vi.fn(),
    };
    await expect(runDueBackup(root, host)).resolves.toBe("busy");
    for (const effect of [host.create, host.remove, host.restoreTest])
      expect(effect).not.toHaveBeenCalled();
    expect(held()).toEqual(["postgis"]);
  } finally {
    await release();
  }
});

const U = "6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
const A = "0b6c3a7e-4f2d-4c1b-9a8e-5d7f6e3c2b1a";

describe("host effects under a lease", () => {
  it("holds the targets while the effect runs and releases them after", async () => {
    let during: string[] = [];
    const code = await leasedHostEffect(
      "services.restart",
      ["community-live", "alpha"],
      async () => {
        during = held();
        return 0;
      },
    );
    expect(code).toBe(0);
    expect(during).toEqual(["alpha", "community-live"]);
    expect(held()).toEqual([]);
  });

  it("refuses a held target before the effect and names the holder", async () => {
    const holder = {
      executor: "ops-agent" as const,
      principal: "api" as const,
      executionId: `job1_${randomUUID().replaceAll("-", "")}`,
      operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
      operationFingerprint: "a".repeat(64),
      fingerprint: "b".repeat(64),
      deadlineAt: Date.now() + 60_000,
    };
    await control
      .localLeaseBackend(
        control.openLeaseStore({
          directory: control.leaseStoreDirectory(infraDir),
          purpose: "test",
        }),
      )
      .acquire({ owner: holder, ownerKind: "service.update", targets: ["alpha"] });
    const effect = vi.fn(async () => 0);
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const pending = leasedHostEffect("services.stop", ["alpha"], effect);
      await vi.advanceTimersByTimeAsync(6000);
      expect(await pending).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect(effect).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain(holder.operationKey);
    expect(held()).toEqual(["alpha"]);
  });

  it("names the holding lease on the busy error", async () => {
    await holdTargets(["alpha"], "backup.restore-instance");
    const holder = leaseOf("alpha");
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const pending = withHostTargets({ kind: "services.stop", targets: ["alpha"] }, async () => 0)
        .then(() => null)
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(6000);
      const refused = await pending;
      expect(refused).toBeInstanceOf(HostTargetsBusyError);
      expect((refused as HostTargetsBusyError).holder).toMatchObject({
        leaseId: holder?.leaseId,
        ownerKind: "backup.restore-instance",
        owner: { operationKey: holder?.owner.operationKey },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the targets of an effect that failed and passes the failure on", async () => {
    await expect(
      withHostTargets({ kind: "backup.restore", targets: ["postgis"] }, async () => {
        throw Error("restore failed");
      }),
    ).rejects.toThrow("restore failed");
    expect(held()).toEqual([]);
  });

  it("releases the targets of a command that exited with a failure", async () => {
    expect(await leasedHostEffect("compose.down", ["alpha"], async () => 1)).toBe(1);
    expect(held()).toEqual([]);
  });

  it("keeps the targets of a command killed by a signal, for control resolve", async () => {
    expect(await leasedHostEffect("services.stop", ["alpha"], async () => 137)).toBe(137);
    const [lease] = control
      .openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" })
      .list();
    expect(lease).toMatchObject({
      targets: ["alpha"],
      state: "recovery_required",
      settlement: { outcome: "unknown", publication: "unknown" },
    });
    expect(errors.join("\n")).toContain(`control resolve --op ${lease?.owner.operationKey}`);
  });

  it("keeps the targets of a failure while the Docker daemon cannot be reached", async () => {
    vi.mocked(dockerDaemonReachable).mockResolvedValue(false);
    await expect(
      withHostTargets({ kind: "backup.create", targets: ["postgis"] }, async () => {
        throw Error("lost the daemon");
      }),
    ).rejects.toThrow("lost the daemon");
    expect(held()).toEqual(["postgis"]);
  });

  it("releases an effect that undid its own work without asking the Docker daemon", async () => {
    vi.mocked(dockerDaemonReachable).mockResolvedValue(false);
    const interrupted = Error("Backup interrupted");
    await expect(
      withHostTargets(
        {
          kind: "backup.create",
          targets: ["postgis"],
          contained: (error) => error === interrupted,
        },
        async () => {
          throw interrupted;
        },
      ),
    ).rejects.toBe(interrupted);
    expect(held()).toEqual([]);
    expect(dockerDaemonReachable).not.toHaveBeenCalled();
  });

  it("leases a service the agent has never seen, such as a community service just installed", async () => {
    expect(
      await withHostTargets({ kind: "services.restart", targets: ["community-late"] }, async () =>
        held(),
      ),
    ).toEqual(["community-late"]);
    expect(held()).toEqual([]);
  });

  it("settles a host root with the given known settlement and releases it, also when run throws", async () => {
    vi.mocked(dockerDaemonReachable).mockResolvedValue(false);
    const results: unknown[] = [];
    await expect(
      withHostTargets(
        {
          kind: "release.revert",
          targets: ["api"],
          settlementOf: (owner, result) => {
            results.push(result);
            return releaseLeaseSettlement(owner, {
              updateId: U,
              attemptId: A,
              outcome: "unknown",
            });
          },
        },
        async () => {
          throw new Error("helper failed");
        },
      ),
    ).rejects.toThrow("helper failed");
    expect(results).toEqual([undefined]);
    expect(storeLeases()).toEqual([]);
    expect(dockerDaemonReachable).not.toHaveBeenCalled();
  });

  it("passes the effect's result to the settlement and releases the root", async () => {
    const results: unknown[] = [];
    expect(
      await withHostTargets(
        {
          kind: "release.finish",
          targets: ["api", "web"],
          settlementOf: (owner, result) => {
            results.push(result);
            return releaseLeaseSettlement(owner, {
              updateId: U,
              attemptId: A,
              outcome: "rolled_back",
            });
          },
        },
        async () => "rolled_back",
      ),
    ).toBe("rolled_back");
    expect(results).toEqual(["rolled_back"]);
    expect(storeLeases()).toEqual([]);
  });

  it("refuses a settlement that is not known and keeps the targets", async () => {
    await expect(
      withHostTargets(
        {
          kind: "release.revert",
          targets: ["api"],
          settlementOf: (owner) => ({
            identity: owner,
            outcome: "unknown",
            publication: "unknown",
            terminalReceiptDigest: "c".repeat(64),
          }),
        },
        async () => 0,
      ),
    ).rejects.toThrow("The host root's settlement must be known");
    expect(held()).toEqual(["api"]);
  });

  it("keeps the effect's error when its settlement also fails, and names the resolve command", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      withHostTargets(
        {
          kind: "release.revert",
          targets: ["api"],
          settlementOf: () => {
            throw new Error("settlement failed");
          },
        },
        async () => {
          throw new Error("helper failed");
        },
      ),
    ).rejects.toThrow("helper failed");
    expect(held()).toEqual(["api"]);
    const [owner] = storeLeases();
    expect(owner).toBeDefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(`openmapx control resolve --op ${owner?.owner.operationKey}`),
    );
    stderr.mockRestore();
  });
});

describe("a settlement that names its own recovery", () => {
  it("keeps the targets without adding control resolve advice", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      withHostTargets(
        {
          kind: "release.finish",
          targets: ["api"],
          settlementOf: () => {
            throw guidedSettlementFailure(new Error("database unavailable"));
          },
        },
        async () => {
          throw new Error("helper failed");
        },
      ),
    ).rejects.toThrow("helper failed");
    expect(held()).toEqual(["api"]);
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
  });
});

describe("one service's lease", () => {
  it("takes a lease on the one service even inside the agent", async () => {
    vi.stubEnv("OPENMAPX_CONTROL_EXECUTION", "1");
    vi.mocked(runsInAgent).mockReturnValue(true);
    await withServiceLease({ kind: "backup.create", serviceId: "traefik" }, async () => {
      expect(held()).toEqual(["traefik"]);
    });
    expect(held()).toEqual([]);
  });

  it("waits for a busy service and then proceeds", async () => {
    const release = await holdTargets(["traefik"]);
    setTimeout(() => void release(), 30);
    await expect(
      withServiceLease(
        { kind: "backup.create", serviceId: "traefik", pollMs: 10, waitMs: 1_000 },
        async () => "ok",
      ),
    ).resolves.toBe("ok");
    expect(held()).toEqual([]);
  });

  it("fails naming the holder after the wait", async () => {
    await holdTargets(["traefik"]);
    const effect = vi.fn(async () => "x");
    const failure = withServiceLease(
      { kind: "backup.create", serviceId: "traefik", pollMs: 10, waitMs: 50 },
      effect,
    );
    await expect(failure).rejects.toThrow(HostTargetsBusyError);
    await expect(failure).rejects.toThrow(/service\.restart/);
    expect(effect).not.toHaveBeenCalled();
  });

  it("gives the lease a two-hour deadline", async () => {
    await withServiceLease({ kind: "backup.create", serviceId: "traefik" }, async () => {
      expect(leaseOf("traefik")?.owner.deadlineAt ?? 0).toBeGreaterThan(
        Date.now() + 2 * 3600_000 - 5_000,
      );
    });
  });

  it("keeps the lease held when the effect is killed by a signal", async () => {
    await expect(
      withServiceLease({ kind: "backup.create", serviceId: "traefik" }, async () => {
        throw Object.assign(new Error("killed"), { signal: "SIGKILL" });
      }),
    ).rejects.toThrow("killed");
    expect(held()).toEqual(["traefik"]);
    expect(leaseOf("traefik")?.settlement?.outcome).toBe("unknown");
  });

  it("keeps the lease held when the effect marks itself terminated", async () => {
    await expect(
      withServiceLease({ kind: "backup.create", serviceId: "traefik" }, async () => {
        throw Object.assign(new Error("restart failed"), { isTerminated: true });
      }),
    ).rejects.toThrow("restart failed");
    expect(leaseOf("traefik")?.settlement?.outcome).toBe("unknown");
  });

  it("releases the lease of an effect that failed by its own report", async () => {
    await expect(
      withServiceLease({ kind: "backup.create", serviceId: "traefik" }, async () => {
        throw new Error("archive failed");
      }),
    ).rejects.toThrow("archive failed");
    expect(held()).toEqual([]);
  });

  it("keeps the lease held when a failure came with the Docker daemon gone", async () => {
    vi.mocked(dockerDaemonReachable).mockResolvedValue(false);
    await expect(
      withServiceLease({ kind: "backup.create", serviceId: "traefik" }, async () => {
        throw new Error("lost the daemon");
      }),
    ).rejects.toThrow("lost the daemon");
    expect(held()).toEqual(["traefik"]);
  });

  it("releases an effect that undid its own work without asking the Docker daemon", async () => {
    vi.mocked(dockerDaemonReachable).mockResolvedValue(false);
    const interrupted = Error("Backup interrupted");
    await expect(
      withServiceLease(
        {
          kind: "backup.create",
          serviceId: "traefik",
          contained: (error) => error === interrupted,
        },
        async () => {
          throw interrupted;
        },
      ),
    ).rejects.toBe(interrupted);
    expect(held()).toEqual([]);
    expect(dockerDaemonReachable).not.toHaveBeenCalled();
  });

  it("stops waiting as soon as its signal aborts, without waiting out the poll", async () => {
    await holdTargets(["traefik"]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("Backup interrupted")), 30);
    const started = Date.now();
    await expect(
      withServiceLease(
        {
          kind: "backup.create",
          serviceId: "traefik",
          pollMs: 60_000,
          waitMs: 600_000,
          signal: controller.signal,
        },
        async () => "x",
      ),
    ).rejects.toThrow("Backup interrupted");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("reports a busy service once, naming its holder, while it waits", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(String(line));
    });
    const release = await holdTargets(["traefik"]);
    const waiting = withServiceLease(
      { kind: "backup.create", serviceId: "traefik", pollMs: 10, waitMs: 10_000 },
      async () => "archived",
    );
    await vi.waitFor(() =>
      expect(lines.filter((line) => line.startsWith("Waiting for traefik"))).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    await release();
    await expect(waiting).resolves.toBe("archived");
    const reports = lines.filter((line) => line.startsWith("Waiting for traefik"));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("service.restart");
  });
});
