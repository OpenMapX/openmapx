import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
  retainAdmittedControlExecution,
} from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  executionFingerprint,
  type OpsOperation,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import { readProductionFixtureCompose } from "./__fixtures__/production-compose-config";
import { openOpsJobJournal } from "./journal";
import { createUnavailableRuntime, dispatchOpsOperation, OpsExecutionFailure } from "./runtime";
import { buildOpsAgentServer } from "./server";
import { installServicePullRuntime } from "./service-pull-runtime";

const roots: string[] = [];
const installations: ReturnType<typeof openControlInstallation>[] = [];

async function pullHost() {
  const host = await ownedServiceHost({
    composeConfigIO: async (_file, args) => ({
      stdout: JSON.stringify(readProductionFixtureCompose(args)),
      stderr: "",
    }),
  });
  roots.push(host.root);
  await provisionControlDirectories(host.infraDir);
  const installation = openControlInstallation({
    infraDir: host.infraDir,
    role: "ops-agent",
    serviceIds: host.loaded.map((service) => service.manifest.id),
  });
  installations.push(installation);
  const admittedContext = async (operation: OpsOperation) => {
    const base = await host.context(operation);
    const admittedAt = Date.now();
    const deadlineAt = admittedAt + 60_000;
    const operationKey = createControlRootOperationKey({
      notAfter: deadlineAt,
      nonce: randomBytes(16),
    });
    const operationFingerprint = opsOperationFingerprint(operation);
    const execution = {
      executor: "ops-agent" as const,
      principal: "api" as const,
      executionId: `job1_${randomUUID().replaceAll("-", "")}`,
      operationKey,
      operationFingerprint,
      deadlineAt,
      fingerprint: executionFingerprint({
        kind: operation.kind,
        operationFingerprint,
        deadlineAt,
      }),
    };
    const controlAuthority = await retainAdmittedControlExecution(installation, {
      execution,
      operation,
      kind: operation.kind,
      admittedAt,
      requestedDeadlineAt: deadlineAt,
      serviceIds: ["motis"],
    });
    return { ...base, execution, controlAuthority };
  };
  return { ...host, installation, admittedContext };
}

afterEach(() => {
  for (const installation of installations.splice(0)) closeControlInstallation(installation);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("service pull runtime", () => {
  it("pulls a registered community service without inheriting host credentials", async () => {
    vi.stubEnv("DOCKER_CONFIG", "/host/credentials");
    vi.stubEnv("DOCKER_TLS_VERIFY", "1");
    vi.stubEnv("OPENMAPX_CONTROL_EXECUTION", "private-control");
    const host = await pullHost();
    const revision = services.currentConfigurationGeneration(host.infraDir);
    if (!revision) throw Error("Missing configuration generation");
    const calls: Array<{
      args: readonly string[];
      config?: string;
      tls?: string;
      control?: string;
    }> = [];
    const runtime = createUnavailableRuntime();
    installServicePullRuntime(runtime, {
      infraDir: host.infraDir,
      ownedServices: { inspectOwnedServices: async () => [] },
      loadAuthority: async () => {
        const authority = await host.loadAuthority();
        return {
          ...authority,
          services: authority.services.map((service) =>
            service.manifest.id === "motis"
              ? { ...service, extension: { id: "demo", approvedGrants: [] } }
              : service,
          ),
        };
      },
      execFile: async (_file, args, options) => {
        calls.push({
          args,
          config: options.env?.DOCKER_CONFIG,
          tls: options.env?.DOCKER_TLS_VERIFY,
          control: options.env?.OPENMAPX_CONTROL_EXECUTION,
        });
        return { stdout: `sha256:${"a".repeat(64)}\n`, stderr: "" };
      },
    });
    const operation = {
      kind: "service.pull",
      serviceId: "motis",
      expectedConfigurationRevisionId: revision,
    } as const;
    await dispatchOpsOperation(runtime, operation, await host.admittedContext(operation));
    expect(calls[0]).toEqual({
      args: ["image", "pull", "example/motis:1"],
      config: `${host.infraDir}/state/ops-agent/registry-anonymous`,
      tls: "1",
      control: undefined,
    });
    expect(calls[1]?.args).toEqual(["image", "inspect", "--format", "{{.Id}}", "example/motis:1"]);
  });
  it("throws conflict with diagnostics when the configuration revision changed before pull", async () => {
    const host = await pullHost();
    const execFile = vi.fn();
    const runtime = createUnavailableRuntime();
    installServicePullRuntime(runtime, {
      infraDir: host.infraDir,
      loadAuthority: host.loadAuthority,
      ownedServices: { inspectOwnedServices: async () => [] },
      execFile,
    });
    const staleRevision = `cfg1_${"z".repeat(43)}`;
    const operation = {
      kind: "service.pull" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: staleRevision,
    };
    const context = await host.admittedContext(operation);
    const error = await dispatchOpsOperation(runtime, operation, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsExecutionFailure);
    expect(error).toMatchObject({
      errorClass: "conflict",
      failureResult: {
        diagnostics: {
          truncated: false,
          tail: [{ stream: "stderr", message: "Pull configuration revision changed" }],
        },
      },
    });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("throws configuration_prerequisite with diagnostics for an unguarded data-manager pull", async () => {
    const host = await pullHost();
    const runtime = createUnavailableRuntime();
    installServicePullRuntime(runtime, {
      infraDir: host.infraDir,
      loadAuthority: host.loadAuthority,
      ownedServices: { inspectOwnedServices: async () => [] },
      execFile: vi.fn(),
    });
    const operation = {
      kind: "service.pull" as const,
      serviceId: "data-manager",
      expectedConfigurationRevisionId: host.initial.revisionId,
    };
    const context = await host.admittedContext({
      kind: "service.pull",
      serviceId: "motis",
      expectedConfigurationRevisionId: host.initial.revisionId,
    });
    const error = await dispatchOpsOperation(runtime, operation, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsExecutionFailure);
    expect(error).toMatchObject({
      errorClass: "configuration_prerequisite",
      failureResult: {
        diagnostics: {
          truncated: false,
          tail: [{ stream: "stderr", message: "Coordinator pull requires an update candidate" }],
        },
      },
    });
  });

  it("throws conflict with diagnostics when the configuration changes during pull", async () => {
    const host = await pullHost();
    const revision = services.currentConfigurationGeneration(host.infraDir);
    if (!revision) throw new Error("Missing current configuration generation");
    let authorityRev = "rev-1";
    const runtime = createUnavailableRuntime();
    installServicePullRuntime(runtime, {
      infraDir: host.infraDir,
      loadAuthority: async () => ({
        ...(await host.loadAuthority()),
        revisionId: authorityRev,
      }),
      ownedServices: { inspectOwnedServices: async () => [] },
      execFile: async (_file, args) => {
        if (args[1] === "pull") {
          authorityRev = "rev-2";
          return { stdout: "", stderr: "" };
        }
        return { stdout: `sha256:${"a".repeat(64)}\n`, stderr: "" };
      },
    });
    const operation = {
      kind: "service.pull" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: revision,
    };
    const context = await host.admittedContext(operation);
    const error = await dispatchOpsOperation(runtime, operation, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsExecutionFailure);
    expect(error).toMatchObject({
      errorClass: "conflict",
      failureResult: {
        diagnostics: {
          truncated: false,
          tail: [{ stream: "stderr", message: "Pull source changed" }],
        },
      },
    });
  });

  it("wraps docker image pull failure in OpsExecutionFailure with redacted stderr diagnostics", async () => {
    const host = await pullHost();
    const revision = services.currentConfigurationGeneration(host.infraDir);
    if (!revision) throw new Error("Missing current configuration generation");
    const runtime = createUnavailableRuntime();
    installServicePullRuntime(runtime, {
      infraDir: host.infraDir,
      loadAuthority: host.loadAuthority,
      ownedServices: { inspectOwnedServices: async () => [] },
      execFile: async () => {
        const failure = Object.assign(new Error("Command failed"), {
          stderr:
            "Error response from daemon: manifest unknown\nAuthorization: Bearer ghp_superSecretToken1234567890\n",
        });
        throw failure;
      },
    });
    const operation = {
      kind: "service.pull" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: revision,
    };
    const context = await host.admittedContext(operation);
    const error = await dispatchOpsOperation(runtime, operation, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsExecutionFailure);
    const failure = error as OpsExecutionFailure;
    expect(failure.errorClass).toBe("runtime");
    const tail = failure.failureResult.diagnostics?.tail ?? [];
    expect(tail.length).toBeGreaterThan(0);
    expect(tail[0]).toEqual({
      stream: "stderr",
      message:
        "The image example/motis:1 could not be pulled: Error response from daemon: manifest unknown",
    });
    expect(JSON.stringify(tail)).not.toContain("ghp_superSecretToken1234567890");
    expect(failure.failureResult.diagnostics).toEqual({
      tail: [
        {
          stream: "stderr",
          message:
            "The image example/motis:1 could not be pulled: Error response from daemon: manifest unknown",
        },
      ],
      truncated: false,
    });
  });

  it("reports the public-image rule and the registry's reason as the one diagnostic line of a refused anonymous pull", async () => {
    const host = await pullHost();
    const revision = services.currentConfigurationGeneration(host.infraDir);
    if (!revision) throw new Error("Missing current configuration generation");
    const runtime = createUnavailableRuntime();
    const pulls: Array<{ args: readonly string[]; dockerConfig: string | undefined }> = [];
    installServicePullRuntime(runtime, {
      infraDir: host.infraDir,
      loadAuthority: async () => {
        const authority = await host.loadAuthority();
        return {
          ...authority,
          services: authority.services.map((service) =>
            service.manifest.id === "motis"
              ? { ...service, extension: { id: "demo", approvedGrants: [] } }
              : service,
          ),
        };
      },
      ownedServices: { inspectOwnedServices: async () => [] },
      execFile: async (_file, args, options) => {
        pulls.push({ args, dockerConfig: options.env?.DOCKER_CONFIG });
        throw Object.assign(new Error("Command failed"), {
          stderr: "Error response from daemon: pull access denied, repository does not exist\n",
        });
      },
    });
    const operation = {
      kind: "service.pull" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: revision,
    };
    const error = await dispatchOpsOperation(
      runtime,
      operation,
      await host.admittedContext(operation),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsExecutionFailure);
    const failure = error as OpsExecutionFailure;
    expect(failure.errorClass).toBe("runtime");
    expect(failure.failureResult.diagnostics).toEqual({
      tail: [
        {
          stream: "stderr",
          message:
            "The image example/motis:1 of demo could not be pulled without credentials. Community images must be publicly pullable. Docker reported: Error response from daemon: pull access denied, repository does not exist",
        },
      ],
      truncated: false,
    });
    expect(pulls.map((pull) => pull.args)).toEqual([["image", "pull", "example/motis:1"]]);
    expect(pulls[0]?.dockerConfig).toBe(services.anonymousRegistryDirectory(host.infraDir));
  });

  it("classifies execFile timeouts by process exit and cancellations by abort signal, preferring stderr", async () => {
    const host = await pullHost();
    const revision = services.currentConfigurationGeneration(host.infraDir);
    if (!revision) throw new Error("Missing current configuration generation");

    // 1. Timeout killed by execFile's own timer while context.signal is not aborted.
    const timeoutRuntime = createUnavailableRuntime();
    installServicePullRuntime(timeoutRuntime, {
      infraDir: host.infraDir,
      loadAuthority: host.loadAuthority,
      ownedServices: { inspectOwnedServices: async () => [] },
      execFile: async () => {
        throw Object.assign(new Error("Command failed: docker image pull secret-arg"), {
          killed: true,
          stderr: "",
        });
      },
    });
    const operation = {
      kind: "service.pull" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: revision,
    };
    const timeoutError = await dispatchOpsOperation(
      timeoutRuntime,
      operation,
      await host.admittedContext(operation),
    ).catch((e: unknown) => e);
    expect(timeoutError).toBeInstanceOf(OpsExecutionFailure);
    expect((timeoutError as OpsExecutionFailure).errorClass).toBe("timeout");
    expect((timeoutError as OpsExecutionFailure).failureResult.diagnostics?.tail).toEqual([]);

    // 2. Cancellation via context.signal must not be misclassified as timeout.
    const cancelRuntime = createUnavailableRuntime();
    const cancelContext = await host.admittedContext(operation);
    const controller = new AbortController();
    installServicePullRuntime(cancelRuntime, {
      infraDir: host.infraDir,
      loadAuthority: host.loadAuthority,
      ownedServices: { inspectOwnedServices: async () => [] },
      execFile: async () => {
        controller.abort();
        throw Object.assign(new Error("The operation was aborted"), {
          code: "ABORT_ERR",
          killed: true,
          stderr: "pull cancelled by operator\n",
        });
      },
    });
    const cancelError = await dispatchOpsOperation(cancelRuntime, operation, {
      ...cancelContext,
      signal: controller.signal,
    }).catch((e: unknown) => e);
    expect(cancelError).toBeInstanceOf(OpsExecutionFailure);
    expect((cancelError as OpsExecutionFailure).errorClass).toBe("runtime");
    expect((cancelError as OpsExecutionFailure).failureResult.diagnostics?.tail).toEqual([
      { stream: "stderr", message: "pull cancelled by operator" },
    ]);
  });

  it("reports conflict and diagnostics over the agent HTTP status endpoint", async () => {
    const host = await pullHost();
    const runtime = createUnavailableRuntime();
    installServicePullRuntime(runtime, {
      infraDir: host.infraDir,
      loadAuthority: host.loadAuthority,
      ownedServices: { inspectOwnedServices: async () => [] },
      execFile: vi.fn(),
    });
    const journal = await openOpsJobJournal(services.agentStatePaths(host.infraDir).journal);
    const app = buildOpsAgentServer({
      tokens: {
        api: host.token,
        "data-manager": Buffer.alloc(32, 23).toString("base64url"),
      },
      runtime,
      resourceClaimer: host.claimer,
      journal,
      controlInstallation: host.installation,
    });
    const headers = { authorization: `Bearer ${host.token}`, "x-ops-protocol-version": "1" };
    try {
      const deadline = Date.now() + 60_000;
      const submitted = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers,
        payload: {
          version: 1,
          requestId: `ops1_${randomUUID().replaceAll("-", "")}`,
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 20_000).toISOString(),
          execution: { requestedDeadlineAt: deadline },
          operation: {
            kind: "service.pull",
            serviceId: "motis",
            expectedConfigurationRevisionId: `cfg1_${"z".repeat(43)}`,
          },
        },
      });
      expect(submitted.statusCode).toBe(202);
      const operationId = submitted.json().result.operationId as string;
      let status: Record<string, unknown> = { state: "queued" };
      const until = Date.now() + 10_000;
      while (!["succeeded", "failed", "timed_out"].includes(String(status.state))) {
        status = (
          await app.inject({
            method: "GET",
            url: `/v1/operations/${operationId}`,
            headers,
          })
        ).json().result;
        if (Date.now() > until) throw new Error("Pull operation did not settle");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(status).toMatchObject({
        state: "failed",
        errorClass: "conflict",
        failureResult: {
          diagnostics: {
            truncated: false,
            tail: [{ stream: "stderr", message: "Pull configuration revision changed" }],
          },
        },
      });
    } finally {
      await app.close();
    }
  });
});
