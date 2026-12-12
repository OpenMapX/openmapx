import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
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
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { installedCompose } from "../../../packages/core/src/services/__fixtures__/compose-path-host";
import { releaseProvenance } from "../../../packages/core/src/services/__fixtures__/release-provenance";
import { writeRecordedRepository } from "../../../packages/core/src/services/__tests__/__fixtures__/recorded-repository";
import { ownedComposePathRuntime } from "./__fixtures__/owned-compose-path-runtime";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import { readProductionFixtureCompose } from "./__fixtures__/production-compose-config";
import { runContainedProcess } from "./docker-runtime";
import { openOpsJobJournal } from "./journal";
import {
  createProductionOpsRuntime,
  productionRegisteredServiceIds,
  productionReleaseEffects,
} from "./production-runtime";
import { dispatchOpsOperation } from "./runtime";
import { buildOpsAgentServer } from "./server";
import { initializeTrustedConfigurationRuntime } from "./trusted-config-runtime";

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
  it.each(["1", "old", undefined])(
    "reports guarded maintenance readiness from the actual helper image (%s)",
    async (version) => {
      const ids = ["motis", "data-manager", "ops-agent"];
      const host = await fixture({
        withCoordinator: true,
        configurationHelperVersion: version,
        selectedRoots: ids,
      });
      host.setRows(
        ids.map((id, index) => {
          const loaded = host.loaded.find((service) => service.manifest.id === id);
          assert.isDefined(loaded, `service ${id} is not loaded`);
          return {
            ...host.row,
            Id: String(index + 1).repeat(64),
            ConfigImage: services.serviceContainerImageReference(loaded.manifest.container),
            Labels: { ...host.row.Labels, "com.docker.compose.service": id },
          };
        }),
      );
      const runtime = await createProductionOpsRuntime({
        rootDir: host.root,
        stack: host.stack,
        loadAuthority: host.loadAuthority,
        communityRepositories: host.repositories,
        docker: { execFile: host.execFile, fileExists: existsSync },
        releaseRuntimeOptions: {
          runDocker: async (args, context) =>
            (
              await host.execFile("docker", args, {
                signal: context.signal,
                timeout: 30000,
                maxBuffer: 1024 * 1024,
              })
            ).stdout,
        },
      });
      const effects = productionReleaseEffects(runtime);
      const io = { signal: new AbortController().signal, emitLog() {} };
      const before = services.currentConfigurationGeneration(host.infraDir);
      await expect(effects.inspectSystem(io)).resolves.toMatchObject({
        maintenanceReady: version === "1",
      });
      expect(services.currentConfigurationGeneration(host.infraDir)).toBe(before);
      expect(
        host.calls.some((args) => args[0] === "run" || args.includes("up") || args[0] === "pull"),
      ).toBe(false);
      if (version === "1") {
        host.setServiceState("data-manager", "exited");
        await expect(effects.inspectSystem(io)).resolves.toMatchObject({ maintenanceReady: false });
        host.setServiceState("data-manager", "running");
        await expect(effects.inspectSystem(io)).resolves.toMatchObject({ maintenanceReady: true });
      }
    },
  );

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

  it("keeps a held engine when clearing a release pin", async () => {
    const host = await fixture();
    const db = host.loaded.find((s) => s.manifest.id === "postgis");
    assert.isDefined(db);
    db.manifest.volumes = [{ name: "pgdata", mountAt: "/var/lib/postgresql" }];
    db.manifest.container.tag = "19";
    const hold = {
      serviceId: "postgis",
      imageMajor: 19,
      foundMajors: [18],
      heldImage: "example/postgis:18",
    };
    await services.commitConfigurationGeneration({
      infraDir: host.infraDir,
      services: services.holdServices(host.loaded, [hold]),
      engineHolds: [hold],
      input: {
        ...services.readAppliedConfiguration(host.infraDir),
        domain: "example.test",
        selectedRoots: ["postgis"],
      },
      release: checkedPin(),
    });
    const runtime = await createProductionOpsRuntime({
      rootDir: host.root,
      stack: host.stack,
      loadAuthority: async () => ({ ...(await host.loadAuthority()), services: host.loaded }),
      communityRepositories: host.repositories,
      docker: {
        fileExists: existsSync,
        execFile: async (file, args, opts) => {
          if (args.includes("{{json .Config.Env}}"))
            return {
              stdout: JSON.stringify(["PG_MAJOR=" + args.at(-1)?.split(":")[1]]),
              stderr: "",
            };
          if (args[0] === "volume") return { stdout: "openmapx_pgdata", stderr: "" };
          if (args[0] === "ps") return { stdout: "", stderr: "" };
          if (args[0] === "run") return { stdout: "18", stderr: "" };
          return host.execFile(file, args, opts);
        },
      },
    });
    const operation = { kind: "release.clear", releaseId: "checked-pin" } as const;
    await dispatchOpsOperation(runtime, operation, await host.context(operation));
    expect(services.readEngineHolds(host.infraDir)).toEqual([hold]);
    expect(
      services.readGenerationServiceVolumes(host.infraDir, currentRevision(host.infraDir)).postgis
        ?.image,
    ).toBe(hold.heldImage);
  });

  it("clears only the exact pinned release by rendering a generation without it, without Docker mutation", async () => {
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
    const pinned = services.currentConfigurationGeneration(host.infraDir);
    const changed = { kind: "release.clear", releaseId: "different-pin" } as OpsOperation;
    await expect(
      dispatchOpsOperation(host.runtime, changed, await host.context(changed)),
    ).rejects.toThrow(/changed/);
    expect(services.currentConfigurationGeneration(host.infraDir)).toBe(pinned);
    const operation = { kind: "release.clear", releaseId: "checked-pin" } as OpsOperation;
    expect(
      await dispatchOpsOperation(host.runtime, operation, await host.context(operation)),
    ).toEqual({ releaseId: "checked-pin", cleared: true });
    const cleared = services.currentConfigurationGeneration(host.infraDir);
    expect(cleared).not.toBe(pinned);
    expect(services.readAppliedRelease(host.infraDir)).toBeNull();
    // A generation without pins has no release to roll back from.
    assert.isNotNull(cleared);
    assert.isNotNull(pinned);
    expect(services.readPreviousReleaseGeneration(host.infraDir, cleared)).toBeNull();
    expect(services.readGenerationRelease(host.infraDir, pinned)?.manifest.release).toBe(
      "checked-pin",
    );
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
  it("production service.update pulls then prepares and recreates", async () => {
    const host = await fixture({
      defaultCliEntry: fileURLToPath(new URL("./index.ts", import.meta.url)),
      actualComposeConfig: true,
    });
    const bin = join(host.root, "fake-bin"),
      trace = join(host.root, "docker-trace.jsonl");
    mkdirSync(bin, { mode: 0o755 });
    const docker = join(bin, "docker");
    symlinkSync(
      fileURLToPath(new URL("./__fixtures__/production-docker-io.mjs", import.meta.url)),
      docker,
    );
    writeFileSync(join(bin, "docker-fixture.json"), JSON.stringify({ trace }));
    for (const [key, value] of Object.entries({
      PATH: `${bin}:${process.env.PATH}`,
      OMX_PRODUCTION_TEST_DOCKER_TRACE: trace,
      OPENMAPX_ROOT_DIR: host.root,
      OPENMAPX_RELEASE: "local",
      DOMAIN: "example.test",
      POSTGRES_PASSWORD: "p".repeat(24),
      BETTER_AUTH_SECRET: "a".repeat(32),
      OPENMAPX_ENABLED_SERVICES: "",
    }))
      vi.stubEnv(key, value);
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
    const operation = {
      kind: "service.update",
      serviceId: "motis",
      expectedConfigurationRevisionId: host.initial.revisionId,
    } as const;
    const requestedDeadlineAt = Date.now() + 90000,
      headers = { authorization: `Bearer ${host.token}`, "x-ops-protocol-version": "1" };
    try {
      const submitted = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers,
        payload: {
          version: 1,
          requestId: "ops1_productionUpdate0000001",
          operationKey: createControlRootOperationKey({
            notAfter: requestedDeadlineAt,
            nonce: randomBytes(16),
          }),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 20000).toISOString(),
          execution: { requestedDeadlineAt },
          operation,
        },
      });
      expect(submitted.statusCode, submitted.body).toBe(202);
      const id = submitted.json().result.operationId,
        until = Date.now() + 45000;
      let status: {
        state: string;
        result?: { changed: boolean; revisionId: string };
        failureResult?: unknown;
      } = { state: "pending" };
      do {
        status = (await app.inject({ method: "GET", url: `/v1/operations/${id}`, headers })).json()
          .result;
        if (!["succeeded", "failed", "timed_out"].includes(status.state))
          await new Promise((resolve) => setTimeout(resolve, 20));
      } while (!["succeeded", "failed", "timed_out"].includes(status.state) && Date.now() < until);
      expect(status).toMatchObject({
        state: "succeeded",
        result: { changed: true, revisionId: expect.stringMatching(/^cfg1_/) },
      });
      expect(status.result?.revisionId).toBe(
        services.currentConfigurationGeneration(host.infraDir),
      );
      expect(status.result?.revisionId).not.toBe(host.initial.revisionId);
      const calls = readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      // The CLI the agent runs replaces only the target, which has no
      // dependencies to start first; it can never replace the agent itself.
      // The update pulls the target's image again, by its rendered reference.
      const effects = calls
        .filter((args) => args.includes("pull") || args.includes("up"))
        .map((args) => args.slice(args.includes("pull") ? -2 : args.indexOf("up")));
      expect(effects).toEqual([
        ["pull", "example/motis:1"],
        ["up", "-d", "--force-recreate", "--no-deps", "motis"],
      ]);
      expect(calls.some((args) => args.includes("config"))).toBe(true);
      expect(
        JSON.parse(
          readFileSync(
            services.currentConfigurationFile(host.infraDir, services.SERVICE_SELECTION_FILE),
            "utf8",
          ),
        ).selected,
      ).toContain("motis");
    } finally {
      await app.close();
      closeControlInstallation(installation);
    }
  }, 60000);
  it("refuses a declared indirect coordinator recreation at actual production registry admission", async () => {
    const host = await fixture({
        withCoordinator: true,
        coordinatorDependency: true,
        actualComposeConfig: true,
      }),
      operation = {
        kind: "service.start",
        serviceId: "motis",
        expectedConfigurationRevisionId: host.initial.revisionId,
      } as const;
    const claim = await host.claimer.claim(
      operation,
      (await import("@openmapx/core/ops")).opsOperationFingerprint(operation),
      new AbortController().signal,
      {
        role: "api",
        operationKey: (await import("./__fixtures__/execution")).testExecution().operationKey,
      },
    );
    expect(claim).toBeNull();
    const inspect = { kind: "services.inspect" } as const,
      status = await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect)),
      motis = status.services.find((service) => service.serviceId === "motis");
    for (const action of ["start", "apply", "update"] as const)
      expect(motis?.actions[action]).toMatchObject({ available: false, reason: "unavailable" });
    expect(host.calls.some((args) => args.includes("up") || args.includes("pull"))).toBe(false);
  }, 60000);
  it("refuses a foreign native Compose dependency before an actual normal Start can recreate the coordinator", async () => {
    const host = await fixture({ withCoordinator: true, actualComposeConfig: true }),
      compose = parseYaml(readFileSync(host.firstCompose, "utf8"));
    compose.services.motis.depends_on = {
      "data-manager": { condition: "service_started", required: true },
    };
    writeFileSync(host.firstCompose, JSON.stringify(compose), { mode: 0o644 });
    const installation = openControlInstallation({
        infraDir: host.infraDir,
        role: "ops-agent",
        serviceIds: host.loaded.map((service) => service.manifest.id),
      }),
      app = buildOpsAgentServer({
        tokens: {
          api: host.token,
          "data-manager": Buffer.alloc(32, 23).toString("base64url"),
        },
        runtime: host.runtime,
        resourceClaimer: host.claimer,
        journal: await openOpsJobJournal(services.agentStatePaths(host.infraDir).journal),
        controlInstallation: installation,
      }),
      deadline = Date.now() + 60000,
      headers = { authorization: `Bearer ${host.token}`, "x-ops-protocol-version": "1" };
    try {
      const submitted = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers,
        payload: {
          version: 1,
          requestId: "ops1_indirectCoordinator0001",
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 20000).toISOString(),
          execution: { requestedDeadlineAt: deadline },
          operation: {
            kind: "service.start",
            serviceId: "motis",
            expectedConfigurationRevisionId: host.initial.revisionId,
          },
        },
      });
      expect(submitted.statusCode).toBe(202);
      let state = "queued";
      const until = Date.now() + 45000;
      while (!["succeeded", "failed", "timed_out"].includes(state)) {
        state = (
          await app.inject({
            method: "GET",
            url: `/v1/operations/${submitted.json().result.operationId}`,
            headers,
          })
        ).json().result.state;
        if (Date.now() > until) throw Error("Actual indirect Start did not settle");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(state).toBe("failed");
      expect(host.calls.some((args) => args.includes("up"))).toBe(false);
    } finally {
      await app.close();
      closeControlInstallation(installation);
    }
  }, 60000);
  it("refuses a prepared Start after a competing generation before any up effect", async () => {
    const host = await fixture();
    const operation = {
      kind: "service.start",
      serviceId: "motis",
      expectedConfigurationRevisionId: host.initial.revisionId,
    } as const;
    const context = await host.context(operation);
    expect(await host.select(["motis"])).toMatchObject({ outcome: "committed" });
    host.calls.length = 0;
    await expect(dispatchOpsOperation(host.runtime, operation, context)).rejects.toMatchObject({
      errorClass: "conflict",
    });
    expect(host.calls.some((args) => args.includes("up"))).toBe(false);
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
  it("reports restart count, start time, container id and the lease deadline", async () => {
    const deadline = Date.parse("2026-11-25T12:00:00.000Z");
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
      ownerKind: "service.restart",
      targets,
      state: "held",
      children: [],
      createdAt: deadlineAt - 60_000,
    });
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
            ownerKind: "service.restart",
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
  it("executes Stop and post-stop Logs for a deselected owned container through the installed adapters", async () => {
    const host = await fixture();
    await host.deselect();
    expect(host.calls.some((args) => args[0] === "stop")).toBe(false);
    const inspect = { kind: "services.inspect" } as const;
    const before = await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect));
    const service = before.services.find((s) => s.serviceId === "motis");
    expect(service?.actions.stop.available).toBe(true);
    expect(service?.actions.logs.available).toBe(true);
    for (const action of ["start", "restart", "update", "build", "pull", "apply"] as const)
      expect(service?.actions[action]).toMatchObject({ available: false, reason: "disabled" });
    const stop = { kind: "service.stop", serviceId: "motis" } as const;
    await dispatchOpsOperation(host.runtime, stop, await host.context(stop));
    const logs = { kind: "service.logs", serviceId: "motis", tail: 20 } as const;
    expect(await dispatchOpsOperation(host.runtime, logs, await host.context(logs))).toEqual({
      lines: ["retained log"],
      truncated: false,
    });
    expect(host.calls).toContainEqual(["stop", host.row.Id]);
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

  it("authorizes deselected Stop and post-stop Logs through authenticated HTTP with original control authority", async () => {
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
      const admitted = await submit({ kind: "service.stop", serviceId: "motis" });
      expect(admitted.statusCode, admitted.body).toBe(202);
      const operationId = admitted.json().result.operationId;
      let status: { state: string; result?: unknown } = { state: "pending" };
      const until = Date.now() + 3_000;
      do {
        status = (
          await app.inject({ method: "GET", url: `/v1/operations/${operationId}`, headers })
        ).json().result;
        if (status.state !== "succeeded") await new Promise((resolve) => setTimeout(resolve, 10));
      } while (status.state !== "succeeded" && Date.now() < until);
      expect(status).toMatchObject({ state: "succeeded", result: { changed: true } });
      expect(journal.records()).toHaveLength(1);
      const logs = await submit({ kind: "service.logs", serviceId: "motis", tail: 20 });
      expect(logs.statusCode, logs.body).toBe(200);
      expect(logs.json().result.value.lines).toEqual(["retained log"]);
      expect(host.calls).toContainEqual(["stop", host.row.Id]);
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
          integrationConfigs: [],
          serviceSecrets: [],
        },
      });
    // Until an inventory is recorded, complete generations have no ownership observation file.
    rmSync(join(host.infraDir, "state/ops-agent/configuration/.owned-service-generations.json"));
    await initializeTrustedConfigurationRuntime(host.infraDir);
    expect(existsSync(host.firstCompose)).toBe(true);
    const logs = { kind: "service.logs", serviceId: "motis", tail: 20 } as const;
    await expect(
      dispatchOpsOperation(host.runtime, logs, await host.context(logs)),
    ).resolves.toMatchObject({ lines: ["retained log"] });
  });

  it("rechecks deselection after admission before invoking a lifecycle effect", async () => {
    const host = await fixture();
    const operation = {
      kind: "service.start",
      serviceId: "motis",
      expectedConfigurationRevisionId: currentRevision(host.infraDir),
    } as const;
    const context = await host.context(operation);
    await host.deselect();
    await expect(dispatchOpsOperation(host.runtime, operation, context)).rejects.toThrow(
      "Service action denied",
    );
    expect(host.calls.some((args) => args.includes("up"))).toBe(false);
  });

  it("rechecks the admitted immutable ID before an enabled Restart", async () => {
    const host = await fixture();
    const operation = { kind: "service.restart", serviceId: "motis" } as const;
    const ctx = await host.context(operation);
    host.row.Id = "c".repeat(64);
    await expect(dispatchOpsOperation(host.runtime, operation, ctx)).rejects.toThrow(
      "Owned service claim changed",
    );
    expect(host.calls.some((args) => args.includes("restart"))).toBe(false);
  });

  it("requires core selection and keeps dependency lifecycle host-only while permitting verified core logs", async () => {
    const host = await fixture();
    host.row.Labels["com.docker.compose.service"] = "ops-agent";
    host.row.ConfigImage = "example/ops-agent:1";
    const inspect = { kind: "services.inspect" } as const;
    const result = await dispatchOpsOperation(host.runtime, inspect, await host.context(inspect));
    const agent = result.services.find((s) => s.serviceId === "ops-agent");
    expect(agent?.actions.logs.available).toBe(true);
    expect(agent?.actions.stop).toMatchObject({ available: false, reason: "control_plane" });
    for (const id of ["api", "traefik"])
      expect(result.services.find((s) => s.serviceId === id)?.actions.restart).toMatchObject({
        available: false,
        execution: "workflow",
        reason: "disabled",
        workflow: "core-restart",
      });
    for (const id of ["redis", "postgis"])
      expect(result.services.find((s) => s.serviceId === id)?.actions.stop).toMatchObject({
        available: false,
        execution: "host",
        reason: "host_only",
      });
    const logs = { kind: "service.logs", serviceId: "ops-agent", tail: 20 } as const;
    await expect(
      dispatchOpsOperation(host.runtime, logs, await host.context(logs)),
    ).resolves.toMatchObject({ lines: ["retained log"] });
  });

  it("refuses installed community removal until its stopped owned container is removed", async () => {
    const host = await fixture();
    const published = await host.repositories.publish(
      {
        kind: "serviceRepository.publish",
        url: "https://github.com/example/services",
        commit: "1".repeat(40),
        extensionId: "test-extension",
        recovery: {
          selectionBefore: ["motis"],
          touchedServiceIds: ["community-live"],
          previouslyEnabledServiceIds: [],
        },
        serviceIds: ["community-live"],
        approvedGrants: {},
      },
      new AbortController().signal,
    );
    await host.repositories.settle({
      kind: "serviceRepository.settle",
      repository: published.repository,
      transactionId: published.transactionId,
      outcome: "commit",
    });
    host.row.Labels["com.docker.compose.service"] = "community-live";
    host.row.ConfigImage = `example/community-live:1@sha256:${"b".repeat(64)}`;
    host.row.State = "exited";
    const remove = {
      kind: "serviceRepository.remove",
      repository: published.repository,
      extensionId: "test-extension",
    } as const;
    await expect(
      dispatchOpsOperation(host.runtime, remove, await host.context(remove)),
    ).rejects.toThrow("require cleanup");
    expect(
      (await host.loadAuthority()).services.some((s) => s.manifest.id === "community-live"),
    ).toBe(true);
    host.row.Image = `sha256:${"c".repeat(64)}`;
    await expect(
      dispatchOpsOperation(host.runtime, remove, await host.context(remove)),
    ).rejects.toThrow("provenance requires host cleanup");
    host.setMalformedInspect();
    await expect(
      dispatchOpsOperation(host.runtime, remove, await host.context(remove)),
    ).rejects.toThrow("inventory unavailable");
    host.setRows([]);
    await expect(
      dispatchOpsOperation(host.runtime, remove, await host.context(remove)),
    ).resolves.toMatchObject({ removed: true });
    expect(
      (await host.loadAuthority()).services.some((s) => s.manifest.id === "community-live"),
    ).toBe(false);
  });

  it("acts normally while the applied generation and two records name services this release cannot run", async () => {
    const host = await fixture();
    // The previous release rendered both community services into the applied
    // generation, with their containers.
    const communityService = (id: string): services.LoadedService => ({
      manifest: {
        id,
        name: id,
        version: "1.0.0",
        platform: "1.0",
        quality: "community",
        container: {
          image: `example/${id}`,
          tag: "1",
          digest: `sha256:${"d".repeat(64)}`,
          memory: "256m",
        },
      },
      directory: join(host.root, "previous-release", id),
      isBuiltIn: false,
      enabled: true,
      extension: { id: `${id}-extension`, approvedGrants: [] },
    });
    const oldService = communityService("old-svc");
    const olderService = communityService("older-svc");
    const previous = [oldService, olderService];
    await services.commitConfigurationGeneration({
      infraDir: host.infraDir,
      services: [...host.loaded, ...previous],
      input: {
        domain: "example.test",
        selectedRoots: ["motis", "old-svc", "older-svc"],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
      },
      ownedServiceGenerations: [
        { containerId: host.row.Id, revisionIds: [basename(dirname(host.firstCompose))] },
      ],
      imageIds: async (references) =>
        Object.fromEntries(Object.keys(references).map((id) => [id, `sha256:${"b".repeat(64)}`])),
    });
    const generationFile = realpathSync(host.stack.composePath);
    // This release needs a later protocol for both extensions.
    for (const [extensionId, service] of [
      ["old-extension", oldService],
      ["older-extension", olderService],
    ] as const)
      writeRecordedRepository(host.root, {
        extensionId,
        services: [
          {
            id: service.manifest.id,
            manifest: { ...service.manifest, platform: "9.0" } as Record<string, unknown>,
          },
        ],
      });
    services.writeServiceSelectionFile(host.infraDir, ["motis"]);
    const container = (serviceId: string, id: string) => ({
      ...host.row,
      Id: id,
      ConfigImage: `example/${serviceId}:1@sha256:${"d".repeat(64)}`,
      Labels: {
        ...host.row.Labels,
        "com.docker.compose.service": serviceId,
        "com.docker.compose.project.working_dir": dirname(generationFile),
        "com.docker.compose.project.config_files": generationFile,
      },
    });
    host.setRows([
      { ...host.row },
      container("old-svc", "c".repeat(64)),
      container("older-svc", "e".repeat(64)),
    ]);

    const runtime = await host.reopenRuntime();
    expect((await host.actionAuthority()).enabledServiceIds).toEqual(new Set(["motis"]));
    expect((await host.loadAuthority()).retiredServices).toEqual([
      {
        serviceId: "old-svc",
        repository: expect.stringMatching(/^[a-f0-9]{16}$/),
        extensionId: "old-extension",
        requiredPlatform: "9.0",
        reason: "platform",
      },
      {
        serviceId: "older-svc",
        repository: expect.stringMatching(/^[a-f0-9]{16}$/),
        extensionId: "older-extension",
        requiredPlatform: "9.0",
        reason: "platform",
      },
    ]);
    const registered = await productionRegisteredServiceIds(runtime);
    expect(registered).toContain("old-svc");
    expect(registered).toContain("older-svc");
    expect(registered).toContain("motis");

    const stop = { kind: "service.stop", serviceId: "motis" } as const;
    await dispatchOpsOperation(runtime, stop, await host.context(stop));
    expect(host.calls).toContainEqual(["stop", host.row.Id]);

    // The previous generation still defines this service.
    const removeOld = { kind: "service.remove", serviceId: "old-svc" } as const;
    await expect(
      dispatchOpsOperation(runtime, removeOld, await host.context(removeOld)),
    ).resolves.toEqual({ changed: true });
    expect(host.calls.find((args) => args.includes("rm"))?.slice(-3)).toEqual([
      "rm",
      "-sf",
      "old-svc",
    ]);
    host.setRows([{ ...host.row }, container("older-svc", "e".repeat(64))]);
    const before = host.calls.length;
    await expect(
      dispatchOpsOperation(runtime, removeOld, await host.context(removeOld)),
    ).resolves.toEqual({ changed: false });
    expect(host.calls.slice(before).some((args) => args[0] === "rm")).toBe(false);
    const status = await dispatchOpsOperation(
      runtime,
      { kind: "communityServices.inspect" },
      await host.context({ kind: "communityServices.inspect" }),
    );
    expect(
      status.incompatible.map(({ serviceId, hasContainer }) => [serviceId, hasContainer]),
    ).toEqual([
      ["old-svc", false],
      ["older-svc", true],
    ]);

    // Nothing else is admitted or carried out for a retired service.
    const startOld = {
      kind: "service.start",
      serviceId: "older-svc",
      expectedConfigurationRevisionId: currentRevision(host.infraDir),
    } as const;
    await expect(host.context(startOld)).rejects.toThrow("Admission denied");
    await expect(
      dispatchOpsOperation(runtime, startOld, {
        ...(await host.context(removeOld)),
      }),
    ).rejects.toThrow("Service action denied");

    expect(await host.select(["motis"])).toMatchObject({ outcome: "committed" });
    expect(
      services.readAppliedServiceIds(host.infraDir, (await host.loadAuthority()).services),
    ).toEqual(new Set(["motis"]));

    const removeOlder = { kind: "service.remove", serviceId: "older-svc" } as const;
    await expect(
      dispatchOpsOperation(runtime, removeOlder, await host.context(removeOlder)),
    ).resolves.toEqual({ changed: true });
    expect(host.calls).toContainEqual(["rm", "-f", "e".repeat(64)]);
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
    expect(entry).toMatch(
      /createDataTransitTrustedOpsDataSource\(\s*controlStartup\.installation,/,
    );
    expect(entry).toContain("configurationPayloadSource,");
    const recovery = entry.indexOf("await communityRepositories.recover()");
    expect(recovery).toBeGreaterThanOrEqual(0);
    expect(recovery).toBeLessThan(entry.indexOf("const controlStartup ="));
  });
});

async function installedCommunity(actualComposeConfig = true) {
  const host = await fixture({ actualComposeConfig });
  host.setRows([]);
  const publication = await host.repositories.publish(
    {
      kind: "serviceRepository.publish",
      url: "https://github.com/example/services",
      commit: "1".repeat(40),
      extensionId: "test-extension",
      recovery: {
        selectionBefore: ["motis"],
        touchedServiceIds: ["community-live"],
        previouslyEnabledServiceIds: [],
      },
      serviceIds: ["community-live"],
      approvedGrants: {},
    },
    new AbortController().signal,
  );
  await host.repositories.settle({
    kind: "serviceRepository.settle",
    repository: publication.repository,
    transactionId: publication.transactionId,
    outcome: "commit",
  });
  expect(await host.select(["community-live"])).toMatchObject({ outcome: "committed" });
  const remove = {
    kind: "serviceRepository.remove",
    repository: publication.repository,
    extensionId: "test-extension",
  } as const;
  const start = {
    kind: "service.start",
    serviceId: "community-live",
    expectedConfigurationRevisionId: currentRevision(host.infraDir),
  } as const;
  const checkout = join(services.agentStatePaths(host.infraDir).community, publication.repository);
  const record = join(
    services.agentStatePaths(host.infraDir).community,
    `.repository-${publication.repository}.json`,
  );
  const create = () => {
    const file = realpathSync(host.stack.composePath);
    host.setRows([
      {
        ...host.row,
        Id: "c".repeat(64),
        State: "running",
        ConfigImage: `example/community-live:1@sha256:${"b".repeat(64)}`,
        Labels: {
          ...host.row.Labels,
          "com.docker.compose.service": "community-live",
          "com.docker.compose.project.working_dir": dirname(file),
          "com.docker.compose.project.config_files": file,
        },
      },
    ]);
  };
  return { host, start, remove, checkout, record, create };
}
it("admits only community removal for a deselected service", async () => {
  const { host, create, start } = await installedCommunity(false);
  create();
  await host.deselect();
  await expect(
    host.context({ ...start, expectedConfigurationRevisionId: currentRevision(host.infraDir) }),
  ).rejects.toThrow("Admission denied");
  await expect(host.context({ kind: "service.remove", serviceId: "motis" })).rejects.toThrow(
    "Admission denied",
  );
  const remove = { kind: "service.remove", serviceId: start.serviceId } as const;
  await dispatchOpsOperation(host.runtime, remove, await host.context(remove));
  expect(host.calls.slice(-2)).toEqual([
    ["container", "stop", "--time", "10", "c".repeat(64)],
    ["rm", "-f", "c".repeat(64)],
  ]);
});

it("uses Compose for an unverified enabled community service", async () => {
  const { host, start } = await installedCommunity(false);
  host.row.Labels["com.docker.compose.service"] = start.serviceId;
  host.row.Labels["com.docker.compose.project.working_dir"] = "/foreign";
  host.setRows([host.row]);
  const remove = { kind: "service.remove", serviceId: start.serviceId } as const;
  await dispatchOpsOperation(host.runtime, remove, await host.context(remove));
  expect(host.calls.at(-1)?.slice(-3)).toEqual(["rm", "-sf", start.serviceId]);
});

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
it.runIf(installedCompose)(
  "executes assembled retained-generation cleanup after real Compose path qualification",
  async () => {
    const fixture = await ownedComposePathRuntime();
    roots.push(fixture.host.root);
    await fixture.host.commit("advanced");
    const stop = { kind: "service.stop", serviceId: "alpha" } as const;
    await dispatchOpsOperation(fixture.runtime, stop, await fixture.context(stop));
    const logs = { kind: "service.logs", serviceId: "alpha", tail: 20 } as const;
    await expect(
      dispatchOpsOperation(fixture.runtime, logs, await fixture.context(logs)),
    ).resolves.toMatchObject({ lines: ["public fixture log"] });
    expect(fixture.calls).toContainEqual(["stop", fixture.row.Id]);
    expect(fixture.calls).toContainEqual(["logs", "--tail=20", fixture.row.Id]);
    expect(fixture.pathChecks.every((checks) => Object.values(checks).every(Boolean))).toBe(true);
  },
);

describe("settlement and cancellation at the installed lifecycle boundary", () => {
  it("releases a known-contained failing process and orders multi-service Start without deadlock", async () => {
    const { host, start, remove, checkout } = await installedCommunity();
    let first = true;
    host.setCreatingProcess(async (_args, signal) => {
      if (first) {
        first = false;
        await runContainedProcess(process.execPath, ["-e", "process.exit(7)"], {
          signal,
          timeout: 5_000,
          maxBuffer: 1024,
        });
      }
    });
    await expect(
      dispatchOpsOperation(host.runtime, start, await host.context(start)),
    ).rejects.toThrow("Contained process failed");
    const global = {
      kind: "stack.start",
      expectedConfigurationRevisionId: currentRevision(host.infraDir),
    } as const;
    await expect(
      dispatchOpsOperation(host.runtime, global, await host.context(global)),
    ).resolves.toMatchObject({ changed: true });
    await expect(
      dispatchOpsOperation(host.runtime, remove, await host.context(remove)),
    ).resolves.toMatchObject({ removed: true });
    expect(existsSync(checkout)).toBe(false);
  });
});
