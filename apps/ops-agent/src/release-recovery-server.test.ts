import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { leaseStoreDirectory, openLeaseStore } from "@openmapx/core/build-artifacts";
import type { OpsOperation, OpsResourcePolicy } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromRevision, helperRevision, maintenanceId } from "./__fixtures__/release-maintenance";
import { type RecoveryHost, recoveryHost } from "./__fixtures__/release-recovery";
import { buildControlTestServer, controlTestKey } from "./__fixtures__/server";
import { otherActiveOperations } from "./admission";
import type { JobRecord } from "./job-table";
import { registerConfigurationMaintenanceSource } from "./maintenance-source";
import { startReleaseRecovery } from "./release-recovery-runtime";
import type { OpsRuntime } from "./runtime";

const apiToken = Buffer.alloc(32, 31).toString("base64url");
const dataManagerToken = Buffer.alloc(32, 32).toString("base64url");
const deadlineAt = Date.now() + 3_600_000;
const allowAll: OpsResourcePolicy = {
  allowGlobal: () => true,
  allowService: () => true,
  allowBackup: () => true,
  allowPreparedRun: () => true,
  allowCandidate: () => true,
  allowRelease: () => true,
  allowRegion: () => true,
  allowDataType: () => true,
  allowIntegration: () => true,
  allowTrustedRevision: () => true,
};
const pull: OpsOperation = {
  kind: "service.pull",
  serviceId: "martin",
  expectedConfigurationRevisionId: helperRevision,
};

let host: RecoveryHost | undefined;
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  host?.close();
  app = undefined;
  host = undefined;
  vi.restoreAllMocks();
});

/**
 * The agent's server over a stand-in host with an open update: the real
 * admission, job runner, settlement and finish and revert operations, with
 * Docker faked. Image pulls wait for `pulls.release()` once `pulls.hold` is set.
 */
async function serve() {
  const current = await recoveryHost();
  host = current;
  // Both generations are retained, so their images can be listed.
  for (const revisionId of [fromRevision, helperRevision])
    mkdirSync(join(current.infraDir, services.CONFIGURATION_GENERATIONS, revisionId), {
      recursive: true,
      mode: 0o700,
    });
  const pulls = {
    hold: false,
    started: Promise.withResolvers<void>(),
    gate: Promise.withResolvers<void>(),
    release() {
      this.gate.resolve();
    },
  };
  const execFile = async (
    _file: string,
    args: readonly string[],
    options?: { signal?: AbortSignal },
  ) => {
    if (args.includes("config") && args.includes("--images")) {
      const revisionId = [fromRevision, helperRevision].find((revision) =>
        args.some((arg) => arg.includes(revision)),
      );
      return { stdout: `${(current.images[revisionId ?? ""] ?? []).join("\n")}\n`, stderr: "" };
    }
    // The running release helpers, by the attempt each names.
    if (args[0] === "container" && args[1] === "ls" && args.some((arg) => arg.includes(".Label")))
      return {
        stdout: current.docker
          .runningAttempts()
          .map((attemptId) => `${attemptId} running\n`)
          .join(""),
        stderr: "",
      };
    if (args[0] === "image" && args[1] === "pull" && pulls.hold) {
      pulls.started.resolve();
      await Promise.race([
        pulls.gate.promise,
        new Promise((_resolve, reject) =>
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)),
        ),
      ]);
    }
    return { stdout: await current.docker.run(args), stderr: "" };
  };
  const runtime = {} as OpsRuntime;
  registerConfigurationMaintenanceSource(runtime, {
    rootDir: current.root,
    infraDir: current.infraDir,
    candidateSource: {} as never,
    stack: {
      infraDir: current.infraDir,
      composePath: join(current.infraDir, "docker-compose.yml"),
    },
    execFile: execFile as never,
    loadAuthority: async () => ({
      revisionId: "recovery-fixture",
      services: [
        {
          manifest: {
            id: "martin",
            name: "Martin",
            version: "1.0.0",
            quality: "built-in",
            container: { image: "martin", tag: "0.15" },
          },
          directory: current.root,
          enabled: true,
          isBuiltIn: true,
        },
      ],
      integrationSchemas: new Map(),
    }),
    ownedServices: {} as never,
  });
  const leaseStore = openLeaseStore({
    directory: leaseStoreDirectory(current.infraDir),
    purpose: "test",
  });
  const server = await buildControlTestServer({
    tokens: { api: apiToken, "data-manager": dataManagerToken },
    resourcePolicy: allowAll,
    controlInstallation: current.installation,
    leaseStore,
    runtime,
    dispatch: async () => ({ changed: true }),
  });
  app = server;
  const submit = (operation: OpsOperation, name: string, token = apiToken) =>
    server.inject({
      method: "POST",
      url: "/v1/operations",
      headers: { authorization: `Bearer ${token}`, "x-ops-protocol-version": "1" },
      payload: {
        version: 1,
        requestId: `ops1_${name}${crypto.randomUUID().slice(0, 8)}`,
        operationKey: controlTestKey(`opk1_${name}`, deadlineAt),
        execution: { requestedDeadlineAt: deadlineAt },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 20_000).toISOString(),
        operation,
      },
    });
  /** The job once it ended. */
  const ended = async (operationId: string) => {
    for (const endBy = Date.now() + 10_000; Date.now() < endBy; ) {
      const job = (
        await server.inject({
          method: "GET",
          url: `/v1/operations/${operationId}`,
          headers: { authorization: `Bearer ${apiToken}`, "x-ops-protocol-version": "1" },
        })
      ).json().result as { state: string; errorClass?: string };
      if (!["queued", "running", "termination_pending"].includes(job.state)) return job;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw Error("The operation did not end");
  };
  return { host: current, leaseStore, submit, ended, pulls };
}

const warn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);

describe("a finish or revert refused before its effect", () => {
  it.each([
    ["an update that is not open", "conflict"],
    ["a running helper of the update", "busy"],
    ["a candidate helper that speaks no shared interface", undefined],
    ["an image that cannot be pulled", "runtime"],
  ] as const)(
    "releases its root for %s and admits the next operation",
    async (refusal, errorClass) => {
      warn();
      const served = await serve();
      let updateId = served.host.updateId();
      if (refusal === "an update that is not open") updateId = crypto.randomUUID();
      if (refusal === "a running helper of the update") {
        const [apply] = services.listReleaseAttempts(served.host.infraDir, updateId);
        served.host.docker.containers.set(apply?.attemptId ?? "", {
          id: "f".repeat(64),
          state: "running",
        });
      }
      if (refusal === "a candidate helper that speaks no shared interface")
        served.host.docker.label = "99";
      if (refusal === "an image that cannot be pulled") {
        const [, martinG0Image] = served.host.images[fromRevision] ?? [];
        served.host.docker.missingImages.add(martinG0Image as string);
        served.host.docker.unpullable.add(martinG0Image as string);
      }
      const revert = { kind: "release.revert", updateId } as const;
      const admitted = await served.submit(revert, "refusedRevert00");
      expect(admitted.statusCode).toBe(202);
      const job = await served.ended(admitted.json().result.operationId);
      expect(job.state).toBe("failed");
      if (errorClass) expect(job.errorClass).toBe(errorClass);
      expect(served.leaseStore.list()).toEqual([]);
      const attempts = services.listReleaseAttempts(served.host.infraDir, served.host.updateId());
      expect(attempts).toHaveLength(1);
      expect((await served.submit(pull, "pullAfterRefusal")).statusCode).toBe(202);
    },
  );
});

describe("admission while a finish or revert root is held", () => {
  it("admits only recovery reads, data-manager's lease reads and the same operation again until the root goes", async () => {
    warn();
    const served = await serve();
    const updateId = served.host.updateId();
    const [, martinG0Image] = served.host.images[fromRevision] ?? [];
    served.host.docker.missingImages.add(martinG0Image as string);
    served.pulls.hold = true;
    const revert = { kind: "release.revert", updateId } as const;
    const admitted = await served.submit(revert, "heldRevert00000");
    expect(admitted.statusCode).toBe(202);
    const { operationId } = admitted.json().result as { operationId: string };
    await served.pulls.started.promise;
    const [root] = served.leaseStore.list();
    expect(root).toMatchObject({ ownerKind: "release.revert", state: "held" });

    const refused = await served.submit(pull, "pullWhileHeld00");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.class).toBe("busy");
    for (const [read, name] of [
      [{ kind: "release.status", updateId }, "statusWhileHeld"],
      [{ kind: "configurationMaintenance.inspect", maintenanceId }, "inspectWhileHeld"],
    ] as const) {
      const answered = await served.submit(read, name);
      expect(answered.json().error?.class).not.toBe("busy");
    }
    const leaseRead = await served.submit(
      { kind: "lease.read", leaseId: root?.leaseId ?? "" },
      "leaseReadWhileHeld",
      dataManagerToken,
    );
    expect(leaseRead.statusCode).toBe(200);
    expect(leaseRead.json().result.value).toMatchObject({
      lease: { leaseId: root?.leaseId, state: "held" },
    });
    // The same operation again is the job already running, never busy.
    const retried = await served.submit(revert, "heldRevert00000");
    expect(retried.statusCode).toBe(202);
    expect(retried.json().result.operationId).toBe(operationId);

    // The pull fails: the revert refuses before its effect and its root goes.
    served.host.docker.unpullable.add(martinG0Image as string);
    served.pulls.release();
    expect(await served.ended(operationId)).toMatchObject({
      state: "failed",
      errorClass: "runtime",
    });
    expect(served.leaseStore.list()).toEqual([]);
    expect((await served.submit(pull, "pullAfterRelease")).statusCode).toBe(202);
  });

  it("refuses other work as busy while an attempt a revert launched runs", async () => {
    warn();
    const served = await serve();
    const root = await served.host.admitRoot("release.revert");
    await startReleaseRecovery(
      served.host.recovery,
      { kind: "release.revert", updateId: served.host.updateId() },
      {
        execution: root.execution,
        lease: { leaseId: root.leaseId, serviceIds: served.host.file.plan.serviceIds },
        signal: AbortSignal.timeout(5000),
        emitLog: () => {},
        beginEffect: async () => {},
      },
    );
    const refused = await served.submit(pull, "pullWhileAttempt");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.class).toBe("busy");
    expect(
      (await served.submit({ kind: "release.status" }, "statusWhileAttempt")).json().error?.class,
    ).not.toBe("busy");
  });
});

describe("the operations a helper that may replace the agent waits for", () => {
  it("leave out the finish or revert that launches it", () => {
    const jobs = [
      { operation: { kind: "release.finish" }, state: "running" },
      { operation: { kind: "release.revert" }, state: "running" },
      { operation: { kind: "service.pull" }, state: "running" },
    ] as unknown as JobRecord[];
    expect(otherActiveOperations({ count: (match) => jobs.filter(match).length }, () => 0)).toBe(1);
  });
});
