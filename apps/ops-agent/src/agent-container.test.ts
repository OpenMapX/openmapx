import { services } from "@openmapx/core/server";
import { describe, expect, it, vi } from "vitest";
import { inspectAgentContainer } from "./agent-container";

const image = `sha256:${"a".repeat(64)}`;
describe("agent container", () => {
  /** `docker container inspect` of an agent with these mounts. */
  const inspecting = (mounts: unknown[]) =>
    vi.fn(async (args: readonly string[]) => {
      const format = args[3];
      if (format === "{{.Image}}") return image;
      if (format === "{{.Config.User}}") return "1000:1000";
      if (format === "{{json .HostConfig.GroupAdd}}") return '["999"]';
      if (format?.includes(".Config.Env")) throw new Error("the agent's environment is not read");
      return JSON.stringify(mounts);
    });
  const socket = {
    Type: "bind",
    Source: "/run/docker.sock",
    Destination: "/var/run/docker.sock",
    RW: true,
  };
  const inspect = (mounts: unknown[]) =>
    inspectAgentContainer(
      inspecting(mounts),
      "c".repeat(64),
      "/srv/openmapx",
      new AbortController().signal,
    );

  it("reads the agent's identity and the host sources of its mounts", async () => {
    await expect(
      inspect([
        socket,
        { Type: "bind", Source: "/srv/openmapx", Destination: "/srv/openmapx", RW: true },
        { Type: "bind", Source: "/root/.docker", Destination: "/home/node/.docker", RW: false },
      ]),
    ).resolves.toEqual({
      imageId: image,
      user: "1000:1000",
      groups: ["999"],
      dockerSocketSource: "/run/docker.sock",
      rootMounts: [{ source: "/srv/openmapx", target: "/srv/openmapx", readOnly: false }],
    });
  });

  it("reads an agent's narrow mounts, outermost first, and nothing outside the root's path", async () => {
    const result = await inspect([
      socket,
      ...["backups", "state", "secrets", "data"].map((name) => ({
        Type: "bind",
        Source: `/srv/openmapx/infra/docker/${name}`,
        Destination: `/srv/openmapx/infra/docker/${name}`,
        RW: true,
      })),
      {
        Type: "bind",
        Source: "/srv/openmapx/infra/docker",
        Destination: "/srv/openmapx/infra/docker",
        RW: false,
      },
      {
        Type: "bind",
        Source: "/srv/openmapx/infra/docker/state/ops-agent/custom-integrations",
        Destination: "/var/lib/openmapx/custom-integrations",
        RW: true,
      },
    ]);
    expect(result.rootMounts[0]).toEqual({
      source: "/srv/openmapx/infra/docker",
      target: "/srv/openmapx/infra/docker",
      readOnly: true,
    });
    expect(result.rootMounts.map((mount) => mount.target).sort()).toEqual(
      ["", "/backups", "/data", "/secrets", "/state"].map(
        (name) => `/srv/openmapx/infra/docker${name}`,
      ),
    );
  });

  it("rejects an agent whose mounts give the helper no writable state or no .env", async () => {
    const infra = {
      Type: "bind",
      Source: "/srv/openmapx/infra/docker",
      Destination: "/srv/openmapx/infra/docker",
      RW: false,
    };
    const state = {
      Type: "bind",
      Source: "/srv/openmapx/infra/docker/state",
      Destination: "/srv/openmapx/infra/docker/state",
      RW: true,
    };
    for (const mounts of [
      [socket],
      [socket, infra],
      [socket, state],
      [socket, infra, { ...state, RW: false }],
      [socket, infra, { ...state, Type: "volume" }],
      [socket, { ...infra, Source: "/srv/open,mapx" }, state],
    ]) {
      await expect(inspect(mounts)).rejects.toThrow("Operations agent container rejected");
    }
    await expect(inspect([socket, infra, state])).resolves.toMatchObject({
      rootMounts: [
        { target: "/srv/openmapx/infra/docker", readOnly: true },
        { target: "/srv/openmapx/infra/docker/state", readOnly: false },
      ],
    });
  });
});

it("orders dependencies and the agent last without silently expanding frozen targets", () => {
  expect(
    services.selfUpdateServiceOrder(["ops-agent", "traefik", "api", "redis", "postgis", "web"]),
  ).toEqual(["postgis", "redis", "web", "api", "traefik", "ops-agent"]);
  expect(services.selfUpdateServiceOrder(["motis", "api", "data-manager", "ops-agent"])).toEqual([
    "data-manager",
    "motis",
    "api",
    "ops-agent",
  ]);
  expect(() => services.selfUpdateServiceOrder(["api", "api"])).toThrow();
});
it("does not let observations or terminal preparations indefinitely block replacement", async () => {
  const { blocksAgentReplacement } = await import("./agent-container");
  expect(blocksAgentReplacement("service.logs.follow", "running")).toBe(false);
  expect(blocksAgentReplacement("system.diagnostics", "running")).toBe(false);
  expect(blocksAgentReplacement("release.resolve", "running")).toBe(true);
  expect(blocksAgentReplacement("release.resolve", "termination_pending")).toBe(true);
  expect(blocksAgentReplacement("release.resolve", "succeeded")).toBe(false);
});

it("uses actual server job state when excluding a live log observer from drain", async () => {
  const { buildOpsAgentServer } = await import("./server");
  const api = Buffer.alloc(32, 31).toString("base64url"),
    dm = Buffer.alloc(32, 32).toString("base64url");
  const logging = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    checked = Promise.withResolvers<number>();
  const app = buildOpsAgentServer({
    tokens: { api, "data-manager": dm },
    resourcePolicy: { allowGlobal: () => true, allowService: () => true },
    dispatch: async (operation, _runtime, context) => {
      if (operation.kind === "service.logs.follow") {
        logging.resolve();
        await release.promise;
        return { lines: 0, truncated: false };
      }
      checked.resolve(context.otherActiveOperations?.() ?? -1);
      return { ok: true, checks: [] };
    },
  });
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const send = async (operation: Record<string, unknown>, suffix: string) => {
    const response = await fetch(`${baseUrl}/v1/operations`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${api}`,
        "x-ops-protocol-version": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: 1,
        requestId: `ops1_observation${suffix}`,
        operationKey: `opk1_observation${suffix}`,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 15000).toISOString(),
        execution: { requestedDeadlineAt: Date.now() + 60000 },
        operation,
      }),
    });
    return { statusCode: response.status, body: await response.json() };
  };
  try {
    const logResponse = await send(
      { kind: "service.logs.follow", serviceId: "motis", tail: 1, maxDurationSeconds: 60 },
      "logs0000",
    );
    expect(logResponse.statusCode, JSON.stringify(logResponse.body)).toBe(202);
    await logging.promise;
    const diagnosticResponse = await send({ kind: "system.diagnostics" }, "diag0000");
    expect(diagnosticResponse.statusCode, JSON.stringify(diagnosticResponse.body)).toBe(202);
    expect(await checked.promise).toBe(0);
  } finally {
    release.resolve();
    await app.close();
  }
});
