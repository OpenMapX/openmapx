import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
  retainAdmittedControlExecution,
} from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  executionFingerprint,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, expect, it, vi } from "vitest";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import { installImageStageRuntime } from "./image-stage-runtime";
import { createUnavailableRuntime, dispatchOpsOperation } from "./runtime";

const hosts: Awaited<ReturnType<typeof ownedServiceHost>>[] = [];
const installations: ReturnType<typeof openControlInstallation>[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const installation of installations.splice(0)) closeControlInstallation(installation);
  for (const host of hosts.splice(0)) rmSync(host.root, { recursive: true, force: true });
});

it.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "stages an immutable image with source credentials (community: %s, refused: %s)",
  async (community, refused) => {
    vi.stubEnv("DOCKER_CONFIG", "/host/credentials");
    const digest = `sha256:${"a".repeat(64)}`;
    const reference = `docker.io/example/motis@${digest}`;
    const host = await ownedServiceHost({
      imageReferences: { motis: { image: "example/motis", tag: "1", digest } },
    });
    hosts.push(host);
    await provisionControlDirectories(host.infraDir);
    const installation = openControlInstallation({
      infraDir: host.infraDir,
      role: "ops-agent",
      serviceIds: host.loaded.map((service) => service.manifest.id),
    });
    installations.push(installation);
    const revision = services.currentConfigurationGeneration(host.infraDir);
    if (!revision) throw Error("Missing configuration generation");
    const operation = {
      kind: "service.image.stage",
      serviceId: "motis",
      expectedConfigurationRevisionId: revision,
    } as const;
    const admittedAt = Date.now();
    const deadlineAt = admittedAt + 60_000;
    const operationFingerprint = opsOperationFingerprint(operation);
    const execution = {
      executor: "ops-agent",
      principal: "api",
      executionId: `job1_${randomUUID().replaceAll("-", "")}`,
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint,
      deadlineAt,
      fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
    } as const;
    const controlAuthority = await retainAdmittedControlExecution(installation, {
      execution,
      operation,
      kind: operation.kind,
      admittedAt,
      requestedDeadlineAt: deadlineAt,
      serviceIds: ["motis"],
    });
    const calls: Array<{ args: readonly string[]; config?: string }> = [];
    const runtime = createUnavailableRuntime();
    installImageStageRuntime(runtime, {
      infraDir: host.infraDir,
      loadAuthority: async () => {
        const authority = await host.loadAuthority();
        return {
          ...authority,
          services: authority.services.map((service) =>
            community && service.manifest.id === "motis"
              ? { ...service, extension: { id: "demo", approvedGrants: [] } }
              : service,
          ),
        };
      },
      execFile: async (_file, args, options) => {
        calls.push({ args, config: options.env?.DOCKER_CONFIG });
        if (args[0] === "info") return { stdout: "linux/amd64", stderr: "" };
        if (args[1] === "pull") {
          if (refused)
            throw Object.assign(Error("Docker failed"), {
              stderr: "denied password=hidden-secret",
            });
          return { stdout: "", stderr: "" };
        }
        if (args[1] === "inspect") return { stdout: `sha256:${"b".repeat(64)}`, stderr: "" };
        throw new Error("Unexpected Docker call");
      },
    });
    const action = dispatchOpsOperation(runtime, operation, {
      ...(await host.context(operation)),
      execution,
      controlAuthority,
    });
    if (refused) {
      await expect(action).rejects.toMatchObject({
        errorClass: "runtime",
        failureResult: {
          diagnostics: {
            tail: [
              {
                stream: "stderr",
                message: `The image ${reference} of demo could not be pulled without credentials. Community images must be publicly pullable. Docker reported: denied password=[redacted]`,
              },
            ],
          },
        },
      });
      expect(calls.some((call) => call.args[1] === "inspect")).toBe(false);
      return;
    }
    const result = await action;
    expect(result).toMatchObject({
      stagedReference: reference,
      imageId: `sha256:${"b".repeat(64)}`,
    });
    const pull = calls.find((call) => call.args[1] === "pull");
    expect(pull).toEqual({
      args: ["image", "pull", reference],
      config: community
        ? `${host.infraDir}/state/ops-agent/registry-anonymous`
        : "/host/credentials",
    });
    if (community) expect(readFileSync(`${pull?.config}/config.json`, "utf8")).toBe("{}");
    expect(calls.at(-1)?.args).toEqual(["image", "inspect", "--format", "{{.Id}}", reference]);
  },
);
