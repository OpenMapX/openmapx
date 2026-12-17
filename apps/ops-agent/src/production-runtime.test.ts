import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  closeControlInstallation,
  type LeaseRecord,
  openControlInstallation,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  type OpsOperation,
  parseOpsResult,
  parseReceivedOpsResult,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../../packages/core/src/services/__fixtures__/release-provenance";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import { readProductionFixtureCompose } from "./__fixtures__/production-compose-config";
import { openOpsJobJournal } from "./journal";
import { productionReleaseEffects } from "./production-runtime";
import { dispatchOpsOperation } from "./runtime";
import { buildOpsAgentServer } from "./server";

const roots: string[] = [];
function currentRevision(infraDir: string): string {
  const revision = services.currentConfigurationGeneration(infraDir);
  assert.isNotNull(revision, "no configuration generation is current");
  return revision;
}
async function fixture(options: Parameters<typeof ownedServiceHost>[0] = {}) {
  const host = await ownedServiceHost({
    ...options,
    composeConfigIO: async (_file, args) => ({
      stdout: JSON.stringify(readProductionFixtureCompose(args)),
      stderr: "",
    }),
  });
  roots.push(host.root);
  return host;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("assembled production service authority", () => {
  function checkedPin(): services.ReleaseManifest {
    return {
      schemaVersion: 1,
      release: "checked-pin",
      images: Object.fromEntries(
        services.RELEASE_IMAGE_NAMES.map((name) => [
          name,
          `ghcr.io/openmapx/${name}@sha256:${"a".repeat(64)}`,
        ]),
      ) as services.ReleaseManifest["images"],
      ...releaseProvenance(),
    };
  }

  it("inspects the pinned release used by the launcher", async () => {
    const host = await fixture();
    const manifest = checkedPin();
    await services.commitConfigurationGeneration({
      infraDir: host.infraDir,
      services: host.loaded,
      input: {
        ...services.readAppliedConfiguration(host.infraDir),
        domain: "example.test",
        selectedRoots: ["motis"],
      },
      release: manifest,
    });
    const pinned = services.currentConfigurationGeneration(host.infraDir);
    expect(await productionReleaseEffects(host.runtime).inspect()).toMatchObject({
      currentReleaseId: "checked-pin",
    });
    const inspection = await productionReleaseEffects(host.runtime).inspectSystem({
      signal: new AbortController().signal,
      emitLog() {},
    });
    expect(parseOpsResult("system.inspect", inspection).release.currentReleaseId).toBe(
      "checked-pin",
    );
    expect(currentRevision(host.infraDir)).toBe(pinned);
    const bin = join(host.root, "launcher-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    writeFileSync(join(bin, "ls"), "#!/bin/sh\nexec /bin/ls -ldn .\n", { mode: 0o755 });
    const launcher = fileURLToPath(
      new URL("../../../packages/cli/launcher/openmapx", import.meta.url),
    );
    const args = execFileSync("sh", [launcher, "update", "status"], {
      cwd: host.root,
      env: { PATH: `${bin}:/bin:/usr/bin` },
      encoding: "utf8",
    });
    expect(args.split("\n")).toContain(manifest.images["ops-agent"]);
    expect(
      host.calls.some(
        (args) =>
          args[0] === "pull" ||
          args[0] === "run" ||
          args.includes("up") ||
          args.includes("restart"),
      ),
    ).toBe(false);
  });
  it("reports an owned container's health in the service status, and none for a service without a container", async () => {
    const host = await fixture();
    host.row.Health = "unhealthy";
    host.row.RestartCount = 4;
    const inspect = { kind: "services.inspect" } as const;
    const status = await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect));
    const motis = status.services.find((service) => service.serviceId === "motis");
    expect(motis).toEqual({
      serviceId: "motis",
      state: "running",
      containerId: host.row.Id,
      health: "unhealthy",
      startedAt: "2026-11-30T08:00:00.000Z",
      restartCount: 4,
      actions: motis?.actions,
    });
    const withoutContainer = status.services.find((service) => service.serviceId !== "motis");
    expect(withoutContainer).toBeDefined();
    expect(withoutContainer).not.toHaveProperty("containerId");
    expect(withoutContainer).not.toHaveProperty("health");
    expect(withoutContainer).not.toHaveProperty("startedAt");
    expect(withoutContainer).not.toHaveProperty("restartCount");
    expect(withoutContainer).not.toHaveProperty("leasedUntil");
  });
  const heldLease = (targets: string[], deadlineAt: number): LeaseRecord => ({
    leaseId: randomUUID(),
    owner: {
      executor: "ops-agent",
      principal: "api",
      executionId: `job1_${randomUUID().replaceAll("-", "")}`,
      operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
      operationFingerprint: "a".repeat(64),
      fingerprint: "b".repeat(64),
      deadlineAt,
    },
    ownerKind: "service.remove",
    targets,
    state: "held",
    children: [],
    createdAt: deadlineAt - 60_000,
  });
  it("reports restart count, start time, container id and the lease deadline", async () => {
    const deadline = Date.parse("2026-11-25T12:00:00.000Z");
    const host = await fixture({ leases: { list: () => [heldLease(["motis"], deadline)] } });
    host.row.RestartCount = 4;
    host.row.StartedAt = "2026-11-25T09:00:00.123456789Z";
    const inspect = { kind: "services.inspect" } as const;
    const result = await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect));
    const motis = result.services.find((service) => service.serviceId === "motis");
    expect(motis).toMatchObject({
      state: "running",
      restartCount: 4,
      startedAt: "2026-11-25T09:00:00.123Z",
      containerId: host.row.Id,
      leasedUntil: "2026-11-25T12:00:00.000Z",
    });
    expect(motis).not.toHaveProperty("drift");
    expect(result).not.toHaveProperty("monitoringPausedSince");
  });
  it.each([
    "backup.restore",
    "backup.restore-instance",
    "release.apply",
    "release.finish",
    "release.revert",
  ])("reports a monitoring pause only while the host holds %s", async (ownerKind) => {
    const lease = heldLease(["motis"], Date.now() + 60_000);
    const hostLease: LeaseRecord = {
      ...lease,
      ownerKind,
      owner: { ...lease.owner, principal: "host-cli", executor: "host-cli" },
    };
    let active = [hostLease];
    const host = await fixture({ leases: { list: () => active } });
    const inspect = { kind: "services.inspect" } as const;
    const read = async () => {
      const result = await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect));
      return parseReceivedOpsResult("services.inspect", parseOpsResult("services.inspect", result));
    };
    expect(await read()).toMatchObject({
      monitoringPausedSince: new Date(lease.createdAt).toISOString(),
    });
    active = [{ ...hostLease, state: "cancel_pending" }];
    expect(await read()).toHaveProperty("monitoringPausedSince");
    active = [{ ...hostLease, state: "recovery_required" }];
    expect(await read()).not.toHaveProperty("monitoringPausedSince");
    active = [{ ...hostLease, owner: { ...hostLease.owner, deadlineAt: Date.now() - 1 } }];
    expect(await read()).not.toHaveProperty("monitoringPausedSince");
    active = [{ ...hostLease, state: "settled" }];
    expect(await read()).not.toHaveProperty("monitoringPausedSince");
    active = [{ ...hostLease, owner: lease.owner }];
    expect(await read()).not.toHaveProperty("monitoringPausedSince");
    active = [{ ...hostLease, ownerKind: "backup.create" }];
    expect(await read()).not.toHaveProperty("monitoringPausedSince");
    active = [];
    expect(await read()).not.toHaveProperty("monitoringPausedSince");
  });
  describe("drift in services.inspect", () => {
    const genHash = "c".repeat(64);
    async function driftHost(hashes: (args: readonly string[]) => Promise<string>) {
      const hashCalls: string[][] = [];
      const host = await ownedServiceHost({
        composeConfigIO: async (_file, args) => {
          if (args.includes("--hash")) {
            hashCalls.push([...args]);
            return { stdout: await hashes(args), stderr: "" };
          }
          return { stdout: JSON.stringify(readProductionFixtureCompose(args)), stderr: "" };
        },
      });
      roots.push(host.root);
      const inspect = async () => {
        const operation = { kind: "services.inspect" } as const;
        return dispatchOpsOperation(host.runtime, operation, await host.context(operation));
      };
      const setConfigHash = (value: string) =>
        Object.assign(host.row.Labels, { "com.docker.compose.config-hash": value });
      return { host, hashCalls, inspect, setConfigHash };
    }
    const answer = async (args: readonly string[]) =>
      (args.at(-1) ?? "")
        .split(",")
        .map((id) => `${id} ${genHash}\n`)
        .join("");

    it("reports drift per service in services.inspect", async () => {
      const { host, hashCalls, inspect, setConfigHash } = await driftHost(answer);
      const otherImage = `sha256:${"f".repeat(64)}`;
      setConfigHash(genHash);
      host.row.Image = otherImage;
      host.setImageIdentity(host.row.ConfigImage, otherImage);
      const result = await inspect();
      expect(result.services.find((s) => s.serviceId === "motis")?.drift).toBe("image");
      const revision = currentRevision(host.infraDir);
      expect(hashCalls).toHaveLength(1);
      expect(hashCalls[0]).toEqual(
        expect.arrayContaining([
          "--project-directory",
          services.configurationGenerationBasePath(realpathSync(host.infraDir), revision),
        ]),
      );
      expect(hashCalls[0]?.slice(-3)).toEqual(["config", "--hash", "motis"]);
      const enabled = services.readAppliedComposeServiceIds(host.infraDir, revision);
      for (const service of result.services) {
        if (service.serviceId === "motis") continue;
        if (enabled.includes(service.serviceId)) expect(service.drift).toBe("missing");
        else expect(service).not.toHaveProperty("drift");
      }
    });

    it("hashes a container a previous generation created with that generation's project directory", async () => {
      const { host, hashCalls, inspect, setConfigHash } = await driftHost(answer);
      setConfigHash(genHash);
      const creating = basename(dirname(host.firstCompose));
      await services.commitConfigurationGeneration({
        infraDir: host.infraDir,
        services: host.loaded,
        input: {
          ...services.readAppliedConfiguration(host.infraDir),
          domain: "example.test",
          selectedRoots: ["motis"],
        },
      });
      const current = currentRevision(host.infraDir);
      expect(current).not.toBe(creating);
      const result = await inspect();
      expect(result.services.find((s) => s.serviceId === "motis")?.drift).toBe("current");
      expect(hashCalls).toHaveLength(1);
      const infra = realpathSync(host.infraDir);
      expect(hashCalls[0]).toEqual(
        expect.arrayContaining([
          "--project-directory",
          services.configurationGenerationBasePath(infra, creating),
          "-f",
          services.configurationGenerationComposeFile(infra, current),
        ]),
      );
    });

    it.each(["2.39.0", undefined])("omits drift for Compose writer %s", async (version) => {
      const { host, inspect, setConfigHash } = await driftHost(answer);
      Object.assign(host.row.Labels, { "com.docker.compose.version": version });
      setConfigHash("d".repeat(64));
      const result = await inspect();
      const service = result.services.find((s) => s.serviceId === "motis");
      expect(service?.state).toBe("running");
      expect(service).not.toHaveProperty("drift");
    });

    it("reports a definition drift when the container's config hash differs", async () => {
      const { inspect, setConfigHash } = await driftHost(answer);
      setConfigHash("d".repeat(64));
      const result = await inspect();
      expect(result.services.find((s) => s.serviceId === "motis")?.drift).toBe("definition");
    });

    it("leaves drift out and still answers when the hash read fails", async () => {
      const { host, hashCalls, inspect, setConfigHash } = await driftHost(async () => {
        throw new Error("compose config --hash failed");
      });
      setConfigHash(genHash);
      const result = await inspect();
      expect(hashCalls).toHaveLength(1);
      expect(result.services.find((s) => s.serviceId === "motis")).toMatchObject({
        state: "running",
        containerId: host.row.Id,
      });
      for (const service of result.services) expect(service).not.toHaveProperty("drift");
    });

    it("reads the hashes once while the generation's compose file is unchanged", async () => {
      const { host, hashCalls, inspect, setConfigHash } = await driftHost(answer);
      setConfigHash(genHash);
      const first = await inspect();
      const second = await inspect();
      expect(hashCalls).toHaveLength(1);
      for (const result of [first, second])
        expect(result.services.find((s) => s.serviceId === "motis")?.drift).toBe("current");
      const later = new Date(Date.now() + 60_000);
      utimesSync(host.firstCompose, later, later);
      await inspect();
      expect(hashCalls).toHaveLength(2);
    });
  });
  it("omits the start time of a container that never started", async () => {
    const host = await fixture();
    host.row.State = "created";
    host.row.StartedAt = "0001-01-01T00:00:00Z";
    const inspect = { kind: "services.inspect" } as const;
    const motis = (
      await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect))
    ).services.find((service) => service.serviceId === "motis");
    expect(motis).toMatchObject({ state: "created", restartCount: 0 });
    expect(motis).not.toHaveProperty("startedAt");
  });
  it("reports a registered service whose container it cannot verify as unverified", async () => {
    const deadline = Date.parse("2026-11-25T12:00:00.000Z");
    const host = await fixture({
      leases: {
        list: () => [
          {
            leaseId: randomUUID(),
            owner: {
              executor: "ops-agent",
              principal: "api",
              executionId: `job1_${randomUUID().replaceAll("-", "")}`,
              operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
              operationFingerprint: "a".repeat(64),
              fingerprint: "b".repeat(64),
              deadlineAt: deadline,
            },
            ownerKind: "service.remove",
            targets: ["motis"],
            state: "held",
            children: [],
            createdAt: deadline - 60_000,
          },
        ],
      },
    });
    host.row.ConfigImage = "example/other:1";
    const inspect = { kind: "services.inspect" } as const;
    const motis = (
      await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect))
    ).services.find((service) => service.serviceId === "motis");
    expect(motis?.state).toBe("unverified");
    expect(motis?.leasedUntil).toBe("2026-11-25T12:00:00.000Z");
    expect(motis).not.toHaveProperty("containerId");
    expect(motis).not.toHaveProperty("restartCount");
    expect(motis).not.toHaveProperty("startedAt");
  });
  it("refuses the read as recovery_required when the lease store cannot be read", async () => {
    const host = await fixture({
      leases: {
        list: () => {
          throw new Error("Lease store unreadable");
        },
      },
    });
    const inspect = { kind: "services.inspect" } as const;
    await expect(
      dispatchOpsOperation(host.runtime, inspect, await host.context(inspect)),
    ).rejects.toMatchObject({ errorClass: "recovery_required" });
  });
  it("reads the logs of a deselected owned container through the installed adapters", async () => {
    const host = await fixture();
    await host.deselect();
    expect(host.calls.some((args) => args[0] === "stop")).toBe(false);
    const inspect = { kind: "services.inspect" } as const;
    const before = await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect));
    const service = before.services.find((s) => s.serviceId === "motis");
    expect(service?.actions).toEqual({
      logs: { available: true, execution: "direct", reason: null, workflow: null },
    });
    const logs = { kind: "service.logs", serviceId: "motis", tail: 20 } as const;
    expect(await dispatchOpsOperation(host.runtime, logs, await host.context(logs))).toEqual({
      lines: ["retained log"],
      truncated: false,
    });
    expect(host.calls).toContainEqual(["logs", "--tail=20", host.row.Id]);
    const follow = {
      kind: "service.logs.follow",
      serviceId: "motis",
      tail: 20,
      maxDurationSeconds: 1,
    } as const;
    await expect(
      dispatchOpsOperation(host.runtime, follow, await host.context(follow)),
    ).resolves.toEqual({ lines: 1, truncated: false });
    expect(host.calls).toContainEqual(["logs", "--follow", "--tail=20", host.row.Id]);
    expect(host.calls.some((args) => args[0] === "compose" && args.includes("stop"))).toBe(false);
    expect(existsSync(host.firstCompose)).toBe(true);
    expect((await host.loadAuthority()).services.some((s) => s.manifest.id === "motis")).toBe(true);
  });

  it("authorizes deselected Logs through authenticated HTTP with original control authority", async () => {
    const host = await fixture();
    await host.deselect();
    mkdirSync(join(host.infraDir, "data"), { mode: 0o700, recursive: true });
    await provisionControlDirectories(host.infraDir);
    const installation = openControlInstallation({
      infraDir: host.infraDir,
      role: "ops-agent",
      serviceIds: host.loaded.map((s) => s.manifest.id),
    });
    const journal = await openOpsJobJournal(services.agentStatePaths(host.infraDir).journal);
    const app = buildOpsAgentServer({
      tokens: {
        api: host.token,
        "data-manager": Buffer.alloc(32, 23).toString("base64url"),
      },
      runtime: host.runtime,
      resourceClaimer: host.claimer,
      journal,
      controlInstallation: installation,
    });
    const headers = { authorization: `Bearer ${host.token}`, "x-ops-protocol-version": "1" };
    const requestedDeadlineAt = Date.now() + 60_000;
    let count = 0;
    const submit = (operation: OpsOperation) =>
      app.inject({
        method: "POST",
        url: "/v1/operations",
        headers,
        payload: {
          version: 1,
          requestId: `ops1_cleanupHttp${String(++count).padStart(12, "0")}`,
          operationKey: createControlRootOperationKey({
            notAfter: requestedDeadlineAt,
            nonce: randomBytes(16),
          }),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 20_000).toISOString(),
          execution: { requestedDeadlineAt },
          operation,
        },
      });
    try {
      const logs = await submit({ kind: "service.logs", serviceId: "motis", tail: 20 });
      expect(logs.statusCode, logs.body).toBe(200);
      expect(logs.json().result.value.lines).toEqual(["retained log"]);
      expect(host.calls).toContainEqual(["logs", "--tail=20", host.row.Id]);
    } finally {
      await app.close();
      closeControlInstallation(installation);
    }
  });

  it("preserves every generation at startup before the first owned inventory acquisition", async () => {
    const host = await fixture();
    for (let i = 0; i < 15; i++)
      await services.commitConfigurationGeneration({
        infraDir: host.infraDir,
        services: host.loaded,
        input: {
          domain: "example.test",
          selectedRoots: [],
          serviceConfigs: [],
          serviceSecrets: [],
        },
      });
    // Until an inventory is recorded, complete generations have no ownership observation file.
    rmSync(join(host.infraDir, "state/ops-agent/configuration/.owned-service-generations.json"));
    await host.reopenRuntime();
    expect(existsSync(host.firstCompose)).toBe(true);
    const logs = { kind: "service.logs", serviceId: "motis", tail: 20 } as const;
    await expect(
      dispatchOpsOperation(host.runtime, logs, await host.context(logs)),
    ).resolves.toMatchObject({ lines: ["retained log"] });
  });

  it("uses API-role synchronous inspection and rejects unauthenticated/data-manager requests without Docker I/O", async () => {
    const host = await fixture();
    const api = Buffer.alloc(32, 31).toString("base64url"),
      dm = Buffer.alloc(32, 32).toString("base64url");
    const app = buildOpsAgentServer({
      tokens: { api, "data-manager": dm },
      runtime: host.runtime,
      resourceClaimer: host.claimer,
    });
    const payload = {
      version: 1,
      requestId: "ops1_inspectionRole0000",
      operationKey: "opk1_inspectionRole0000",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 20_000).toISOString(),
      operation: { kind: "services.inspect" },
    };
    const before = host.calls.length;
    try {
      for (const token of [undefined, dm]) {
        const res = await app.inject({
          method: "POST",
          url: "/v1/operations",
          payload,
          headers: {
            "x-ops-protocol-version": "1",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        });
        expect(res.statusCode).toBe(token ? 403 : 401);
      }
      expect(host.calls).toHaveLength(before);
      const result = await app.inject({
        method: "POST",
        url: "/v1/operations",
        payload,
        headers: { "x-ops-protocol-version": "1", authorization: `Bearer ${api}` },
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().result.value.services).toHaveLength(host.loaded.length);
    } finally {
      await app.close();
    }
  });

  it("keeps production data-source wiring and recovery order in the actual entry point", () => {
    const entry = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(entry).toContain("createProductionOpsRuntime({");
    expect(entry).not.toContain("communityRepositories.recover(");
    expect(entry).not.toContain("integrationStore.recover(");
  });
});
