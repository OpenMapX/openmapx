import { realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it } from "vitest";
import { installedCompose } from "../../../packages/core/src/services/__fixtures__/compose-path-host";
import { ownedComposePathRuntime } from "./__fixtures__/owned-compose-path-runtime";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import { readProductionFixtureCompose } from "./__fixtures__/production-compose-config";
import { createDockerRuntime } from "./docker-runtime";
import { createOwnedServiceResolver, ownedServiceRevisionId } from "./owned-services";
import { dispatchOpsOperation } from "./runtime";
import type { TrustedConfigurationAuthoritySnapshot } from "./trusted-config-runtime";

const roots: string[] = [];
async function fixture() {
  const host = await ownedServiceHost();
  roots.push(host.root);
  return host;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;

/**
 * Docker runs an inspect template on its typed container structure and, when
 * that fails, on the container's raw JSON. `.Id` exists only in the raw JSON
 * (the structure names it `ID`), so the agent's template always runs there,
 * where a missing map key is an error and `index` yields nothing for one. This
 * runs the subset of the template language the agent uses with those rules.
 */
function executeRawInspectTemplate(template: string, data: unknown): string {
  const tokens = template.split(/({{.*?}})/).filter(Boolean);
  let position = 0;
  const lookup = (dot: unknown, path: string): unknown => {
    if (path === ".") return dot;
    let value = dot;
    for (const key of path.slice(1).split(".")) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
        throw new Error(`map has no entry for key "${key}"`);
      value = (value as Record<string, unknown>)[key];
    }
    return value;
  };
  const evaluate = (expression: string, dot: unknown): unknown => {
    const index = /^index (\S+) "([^"]+)"$/.exec(expression);
    if (!index) return lookup(dot, expression);
    const map = lookup(dot, index[1] ?? "") as Record<string, unknown>;
    return Object.hasOwn(map, index[2] ?? "") ? map[index[2] ?? ""] : undefined;
  };
  const block = (dot: unknown, emit: boolean): { output: string; stop: string } => {
    let output = "";
    while (position < tokens.length) {
      const token = tokens[position++] ?? "";
      const action = /^{{(.*)}}$/.exec(token)?.[1]?.trim();
      if (action === undefined) {
        if (emit) output += token;
        continue;
      }
      if (action === "else" || action === "end") return { output, stop: action };
      const control = /^(if|with) (.+)$/.exec(action);
      if (control) {
        const value = emit ? evaluate(control[2] ?? "", dot) : undefined;
        const taken = emit && value !== undefined && value !== null && value !== false;
        const first = block(control[1] === "with" && taken ? value : dot, taken);
        let result = taken ? first.output : "";
        if (first.stop === "else") {
          const second = block(dot, emit && !taken);
          if (!taken) result = second.output;
        }
        output += result;
        continue;
      }
      const json = /^json (.+)$/.exec(action);
      if (!json) throw new Error(`Unsupported template action: ${action}`);
      if (emit) output += JSON.stringify(evaluate(json[1] ?? "", dot));
    }
    return { output, stop: "end of template" };
  };
  return block(data, true).output;
}

describe("owned service health", () => {
  it.each([
    ["unhealthy", "unhealthy"],
    ["none", "none"],
    ["starting", "starting"],
    ["bogus", undefined],
  ])("reports the container's health %s as %s", async (reported, expected) => {
    const host = await fixture();
    host.row.Health = reported;
    const [snapshot] = await host.owned.inspectOwnedServices(signal());
    expect(snapshot?.health).toBe(expected);
    expect(snapshot?.state).toBe("running");
  });
  it.each([
    ["a container without a health check", undefined, "none"],
    [
      "a container with a health check",
      { Status: "healthy", FailingStreak: 0, Log: [] },
      "healthy",
    ],
  ])("prints one readable row for %s", async (_label, health, expected) => {
    const host = await fixture();
    await host.owned.inspectOwnedServices(signal());
    const inspect = host.calls.find((args) => args[0] === "container" && args[1] === "inspect");
    const template = inspect?.[3] ?? "";
    // Docker's raw inspect JSON: `State.Health` exists only with a health check.
    const raw = {
      Id: "a".repeat(64),
      Image: `sha256:${"b".repeat(64)}`,
      State: {
        Status: "running",
        Running: true,
        StartedAt: "2026-11-30T08:00:00.000000000Z",
        ...(health ? { Health: health } : {}),
      },
      RestartCount: 2,
      Config: { Image: "example/motis:1", Labels: { "com.docker.compose.service": "motis" } },
    };
    expect(JSON.parse(executeRawInspectTemplate(template, raw))).toEqual({
      Id: raw.Id,
      Image: raw.Image,
      State: "running",
      Health: expected,
      StartedAt: raw.State.StartedAt,
      RestartCount: 2,
      ConfigImage: "example/motis:1",
      Labels: raw.Config.Labels,
    });
  });
  it("reports when the container started and how often Docker restarted it", async () => {
    const host = await fixture();
    host.row.StartedAt = "2026-11-30T08:00:00.123456789Z";
    host.row.RestartCount = 3;
    const [snapshot] = await host.owned.inspectOwnedServices(signal());
    expect(snapshot).toMatchObject({ startedAt: "2026-11-30T08:00:00.123Z", restartCount: 3 });
    const inspect = host.calls.find((args) => args[0] === "container" && args[1] === "inspect");
    expect(inspect?.[3]).toContain(
      '"StartedAt":{{json .State.StartedAt}},"RestartCount":{{json .RestartCount}}',
    );
  });
  it.each([
    ["a container that never started", "0001-01-01T00:00:00Z", 0, undefined, 0],
    ["values Docker does not send", "not a time", -1, undefined, undefined],
  ])(
    "leaves out what it cannot read for %s",
    async (_label, startedAt, restartCount, expectedStart, expectedCount) => {
      const host = await fixture();
      host.row.StartedAt = startedAt;
      host.row.RestartCount = restartCount;
      const [snapshot] = await host.owned.inspectOwnedServices(signal());
      expect(snapshot?.startedAt).toBe(expectedStart);
      expect(snapshot?.restartCount).toBe(expectedCount);
      expect(snapshot?.state).toBe("running");
    },
  );
  it.each([
    ["the container's Compose config hash", "e".repeat(64), "e".repeat(64)],
    ["no hash for a value that is not one", "not-a-hash", null],
    ["no hash without the label", undefined, null],
  ])("reports %s", async (_label, label, expected) => {
    const host = await fixture();
    if (label !== undefined)
      Object.assign(host.row.Labels, { "com.docker.compose.config-hash": label });
    const [snapshot] = await host.owned.inspectOwnedServices(signal());
    expect(snapshot?.serviceId).toBe("motis");
    expect(snapshot?.configHash).toBe(expected);
  });
  it("names the generation that created the container, and none for other provenance", async () => {
    const host = await fixture();
    const [snapshot] = await host.owned.inspectOwnedServices(signal());
    if (!snapshot) throw new Error("no snapshot");
    expect(ownedServiceRevisionId(snapshot)).toBe(dirname(host.firstCompose).split("/").at(-1));
    const withFiles = (composeConfigFiles: string[]) => ({
      ...snapshot,
      provenance: { ...snapshot.provenance, composeConfigFiles },
    });
    expect(ownedServiceRevisionId(withFiles([]))).toBeNull();
    expect(ownedServiceRevisionId(withFiles([host.firstCompose, host.firstCompose]))).toBeNull();
    expect(
      ownedServiceRevisionId(withFiles(["/x/current/docker-compose.generated.yml"])),
    ).toBeNull();
    expect(
      ownedServiceRevisionId(withFiles([join(dirname(host.firstCompose), "x.yml")])),
    ).toBeNull();
  });
  it("reads a row without either field, as older fakes and Docker versions send it", async () => {
    const host = await fixture();
    const { RestartCount: _count, StartedAt: _started, ...older } = host.row;
    host.setRows([older as typeof host.row]);
    const snapshots = await host.owned.inspectOwnedServices(signal());
    expect(snapshots.map((s) => s.serviceId)).toEqual(["motis"]);
    expect(snapshots[0]).not.toHaveProperty("restartCount");
    expect(snapshots[0]).not.toHaveProperty("startedAt");
  });
});

describe("owned service cleanup", () => {
  it("reports a container of a service this release cannot run only while it is retired", async () => {
    const host = await ownedServiceHost({
      composeConfigIO: async (_file, args) => ({
        stdout: JSON.stringify(readProductionFixtureCompose(args)),
        stderr: "",
      }),
    });
    roots.push(host.root);
    // The previous release rendered the community service; this release has
    // no manifest for it, so the generation's compose file names its image.
    const retired: services.LoadedService = {
      manifest: {
        id: "old-svc",
        name: "old-svc",
        version: "1.0.0",
        platform: "1.0",
        quality: "community",
        container: {
          image: "example/old-svc",
          tag: "1",
          digest: `sha256:${"d".repeat(64)}`,
          memory: "256m",
        },
      },
      directory: join(host.root, "previous-release", "old-svc"),
      isBuiltIn: false,
      enabled: true,
      extension: { id: "example", approvedGrants: [] },
    };
    await services.commitConfigurationGeneration({
      infraDir: host.infraDir,
      services: [...host.loaded, retired],
      input: {
        domain: "example.test",
        selectedRoots: ["motis", "old-svc"],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
      },
      ownedServiceGenerations: [],
      imageIds: async (references) =>
        Object.fromEntries(Object.keys(references).map((id) => [id, `sha256:${"b".repeat(64)}`])),
    });
    const file = realpathSync(host.stack.composePath);
    host.setRows([
      {
        ...host.row,
        Id: "c".repeat(64),
        ConfigImage: `example/old-svc:1@sha256:${"d".repeat(64)}`,
        Labels: {
          ...host.row.Labels,
          "com.docker.compose.service": "old-svc",
          "com.docker.compose.project.working_dir": dirname(file),
          "com.docker.compose.project.config_files": file,
        },
      },
    ]);
    const resolver = (retiredServices: TrustedConfigurationAuthoritySnapshot["retiredServices"]) =>
      createOwnedServiceResolver({
        stack: host.stack,
        execFile: host.execFile,
        loadAuthority: async () => ({ ...(await host.loadAuthority()), retiredServices }),
      });
    const listed = resolver([
      {
        serviceId: "old-svc",
        repository: "0123456789abcdef",
        extensionId: "example",
        requiredPlatform: "9.0",
        reason: "platform",
      },
    ]);
    expect(
      (await listed.inspectOwnedServices(signal())).map((s) => [s.serviceId, s.containerId]),
    ).toEqual([["old-svc", "c".repeat(64)]]);
    await expect(resolver(undefined).inspectOwnedServices(signal())).resolves.toEqual([]);
    await expect(resolver([]).inspectOwnedServices(signal())).resolves.toEqual([]);
  });

  it("deselected owned service retains stop and logs but cannot start", async () => {
    const host = await fixture();
    await host.deselect();
    const runtime = createDockerRuntime({
      stack: host.stack,
      fileExists: () => false,
      execFile: host.execFile,
      ownedServices: host.owned,
    });
    const stop = { kind: "service.stop", serviceId: "motis" } as const;
    await dispatchOpsOperation(runtime, stop, await host.context(stop));
    expect(host.calls).toContainEqual(["stop", host.row.Id]);
    expect(host.row.State).toBe("exited");
    const logs = { kind: "service.logs", serviceId: "motis", tail: 20 } as const;
    expect((await dispatchOpsOperation(runtime, logs, await host.context(logs))).lines).toEqual([
      "retained log",
    ]);
    expect(host.calls).toContainEqual(["logs", "--tail=20", host.row.Id]);
    for (const kind of [
      "service.start",
      "service.restart",
      "service.recreate",
      "service.recreateIsolated",
      "service.pull",
      "service.update",
      "service.build",
    ] as const)
      await expect(
        host.claimer.claim(
          { kind, serviceId: "motis", expectedConfigurationRevisionId: host.initial.revisionId },
          "a".repeat(64),
          signal(),
        ),
      ).resolves.toBeNull();
  });

  it.each([
    ["unknown registry ID", "com.docker.compose.service", "unknown"],
    ["same name in another project", "com.docker.compose.project", "other"],
    ["forged service label", "com.docker.compose.service", "api"],
    ["foreign working directory", "com.docker.compose.project.working_dir", "/tmp"],
    ["foreign configuration file", "com.docker.compose.project.config_files", "/etc/passwd"],
  ])("denies %s", async (_name, label, value) => {
    const host = await fixture();
    (host.row.Labels as Record<string, string>)[label] = value;
    await expect(host.owned.inspectOwnedServices(signal())).resolves.toEqual([]);
    await expect(
      host.claimer.claim({ kind: "service.stop", serviceId: "motis" }, "a".repeat(64), signal()),
    ).resolves.toBeNull();
    expect(host.calls.some((args) => args[0] === "stop")).toBe(false);
  });

  it("ignores a one-off container that carries a service's Compose labels", async () => {
    const host = await fixture();
    const labels: Record<string, string> = {
      ...host.row.Labels,
      "com.docker.compose.oneoff": "True",
    };
    host.setRows([host.row, { ...host.row, Id: "c".repeat(64), Labels: labels as never }]);
    const owned = await host.owned.inspectOwnedServices(signal());
    expect(owned.map((row) => row.containerId)).toEqual([host.row.Id]);
  });

  it("rejects image mismatch and ambiguous duplicate claims", async () => {
    const host = await fixture();
    host.row.Image = `sha256:${"c".repeat(64)}`;
    expect(await host.owned.inspectOwnedServices(signal())).toEqual([]);
    host.row.Image = `sha256:${"b".repeat(64)}`;
    host.setRows([host.row, { ...host.row, Id: "c".repeat(64) }]);
    await expect(host.owned.inspectOwnedServices(signal())).rejects.toThrow(
      "inventory unavailable",
    );
  });

  it("keeps a container that runs the image its generation recorded after a pull moved the tag", async () => {
    const host = await fixture();
    const reference = host.row.ConfigImage as string;
    // The fixture's generation recorded the image its containers were created with.
    expect(services.readGenerationImageIds(host.infraDir, host.initial.revisionId).motis).toBe(
      host.row.Image,
    );
    host.setImageIdentity(reference, `sha256:${"e".repeat(64)}`);
    expect(
      (await host.owned.inspectOwnedServices(signal())).map((s) => [
        s.serviceId,
        s.provenance.imageId,
      ]),
    ).toEqual([["motis", `sha256:${"b".repeat(64)}`]]);
    // An image neither recorded nor named by the reference now is a stranger's.
    host.row.Image = `sha256:${"c".repeat(64)}`;
    expect(await host.owned.inspectOwnedServices(signal())).toEqual([]);
    // A container the reference names now is the agent's, recorded or not.
    host.row.Image = `sha256:${"e".repeat(64)}`;
    expect((await host.owned.inspectOwnedServices(signal())).map((s) => s.serviceId)).toEqual([
      "motis",
    ]);
  });

  it("matches a container from a generation that recorded no images against the applied one's record", async () => {
    const host = await fixture();
    const reference = host.row.ConfigImage as string;
    // The container's generation was written before its images existed.
    rmSync(
      join(
        dirname(
          services.configurationGenerationComposeFile(host.infraDir, host.initial.revisionId),
        ),
        "images.json",
      ),
    );
    host.setImageIdentity(reference, `sha256:${"e".repeat(64)}`);
    expect(await host.owned.inspectOwnedServices(signal())).toEqual([]);
    // A later generation, applied while the old image was present, recorded it.
    host.setImageIdentity(reference, host.row.Image as string);
    await services.commitConfigurationGeneration({
      infraDir: host.infraDir,
      services: host.loaded,
      input: {
        domain: "later.example.test",
        selectedRoots: ["motis"],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
      },
      imageIds: (references) =>
        services.inspectLocalImageIds(references, async (args) => {
          const { stdout } = await host.execFile("docker", args, {
            signal: signal(),
            timeout: 15_000,
            maxBuffer: 4096,
          });
          return stdout;
        }),
    });
    host.setImageIdentity(reference, `sha256:${"e".repeat(64)}`);
    expect((await host.owned.inspectOwnedServices(signal())).map((s) => s.serviceId)).toEqual([
      "motis",
    ]);
  });

  it.each(["oversized", "malformed IDs", "blank record", "malformed inspection"])(
    "fails %s acquisition rather than truncating",
    async (mode) => {
      const host = await fixture();
      if (mode === "oversized")
        host.setRawListing(
          Array.from({ length: 257 }, (_, i) => i.toString(16).padStart(64, "0")).join("\n"),
        );
      else if (mode === "malformed IDs") host.setRawListing("short-id");
      else if (mode === "blank record") host.setRawListing(`${host.row.Id}\n\n${"c".repeat(64)}`);
      else host.setMalformedInspect();
      await expect(host.owned.inspectOwnedServices(signal())).rejects.toThrow(
        "inventory unavailable",
      );
      expect(host.calls.some((args) => args[0] === "stop")).toBe(false);
    },
  );

  it("leaves out a listed container that is removed before Docker inspects it", async () => {
    const host = await fixture();
    const gone = "c".repeat(64);
    host.setRawListing(`${host.row.Id}\n${gone}`);
    const snapshots = await host.owned.inspectOwnedServices(signal());
    expect(snapshots.map((snapshot) => snapshot.containerId)).toEqual([host.row.Id]);
    const inspects = host.calls.filter((args) => args[0] === "container" && args[1] === "inspect");
    expect(inspects.map((args) => args.slice(4))).toEqual([
      [host.row.Id, gone],
      [host.row.Id],
      [gone],
    ]);
  });

  it.each(["ID", "label", "image"])(
    "rejects a replaced %s at the effect boundary",
    async (mode) => {
      const host = await fixture();
      const operation = { kind: "service.stop", serviceId: "motis" } as const;
      const context = await host.context(operation);
      if (mode === "ID") host.row.Id = "c".repeat(64);
      if (mode === "label") host.row.Labels["com.docker.compose.project"] = "other";
      if (mode === "image") host.row.Image = `sha256:${"c".repeat(64)}`;
      await expect(dispatchOpsOperation(host.runtime, operation, context)).rejects.toThrow();
      expect(host.calls.some((args) => args[0] === "stop")).toBe(false);
    },
  );
});

it.runIf(installedCompose)(
  "verifies owned retained provenance using actual Compose path resolution",
  async () => {
    const fixture = await ownedComposePathRuntime();
    roots.push(fixture.host.root);
    await fixture.host.commit("advanced");
    const found = await fixture.owned.inspectOwnedServices(new AbortController().signal);
    expect(found.map((service) => service.containerId)).toEqual([fixture.row.Id]);
    expect(fixture.pathChecks.length).toBeGreaterThan(0);
    expect(fixture.pathChecks.every((checks) => Object.values(checks).every(Boolean))).toBe(true);
    expect(
      fixture.calls
        .filter((args) => args[0] === "compose")
        .every((args) => args.includes("--project-directory")),
    ).toBe(true);
  },
);

it.runIf(installedCompose)(
  "denies a container whose labels name the current pointer instead of its generation",
  async () => {
    const fixture = await ownedComposePathRuntime();
    roots.push(fixture.host.root);
    fixture.row.Labels["com.docker.compose.project.config_files"] = fixture.host.stack.composePath;
    fixture.row.Labels["com.docker.compose.project.working_dir"] = dirname(
      fixture.host.stack.composePath,
    );
    const inventory = await fixture.owned.inspectInventory?.(new AbortController().signal);
    expect(inventory?.services).toEqual([]);
    expect(inventory?.unverifiedServiceIds).toEqual(["alpha"]);
    expect(fixture.calls.some((args) => args.includes("config"))).toBe(false);
  },
);
