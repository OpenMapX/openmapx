import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OpsOperation, opsOperationFingerprint } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { beforeEach, describe, expect, it } from "vitest";
import { testExecution } from "./__fixtures__/execution";
import { createDockerRuntime } from "./docker-runtime";
import {
  dockerHostPathProbe,
  installExtensionResourcesRuntime,
} from "./extension-resources-runtime";
import { createUnavailableRuntime, dispatchOpsOperation } from "./runtime";

const { STACK_PROJECT } = services;

interface DockerObject {
  name: string;
  labels: Record<string, string>;
}

let calls: Array<{ file: string; args: readonly string[] }>;
let docker: {
  volumes: DockerObject[];
  networks: Array<DockerObject & { containers: number }>;
  containersUsing: Record<string, string[]>;
  /** A daemon that lists more than the filters ask for. */
  ignoreFilters?: boolean;
  vanishOnInspect?: string;
};

const labelled = (extensionId: string) => ({
  "org.openmapx.extension": extensionId,
  "com.docker.compose.project": STACK_PROJECT,
});

function matches(object: DockerObject, args: readonly string[]): boolean {
  return args
    .filter((_, index) => args[index - 1] === "--filter")
    .every((filter) => {
      if (filter.startsWith("name=")) return object.name.includes(filter.slice(5));
      const [key, value] = filter.replace(/^label=/, "").split("=");
      return value === undefined
        ? Object.hasOwn(object.labels, key ?? "")
        : object.labels[key ?? ""] === value;
    });
}

async function fakeDocker(file: string, args: readonly string[]) {
  calls.push({ file, args });
  const [group, verb] = args;
  const objects = group === "volume" ? docker.volumes : docker.networks;
  if (group === "ps") {
    const volume = args[args.indexOf("--filter") + 1]?.replace(/^volume=/, "") ?? "";
    return { stdout: (docker.containersUsing[volume] ?? []).join("\n"), stderr: "" };
  }
  if (verb === "ls") {
    const names = objects
      .filter((object) => docker.ignoreFilters || matches(object, args))
      .map((object) => object.name);
    return { stdout: names.map((name) => `${name}\n`).join(""), stderr: "" };
  }
  if (verb === "inspect") {
    if (group === "volume" && docker.vanishOnInspect === args.at(-1)) {
      docker.volumes = docker.volumes.filter((entry) => entry.name !== args.at(-1));
      throw new Error("Contained process failed");
    }
    const object = objects.find((entry) => entry.name === args.at(-1));
    if (!object) throw new Error("No such object");
    const containers = "containers" in object ? (object.containers as number) : 0;
    return {
      stdout:
        group === "volume"
          ? `${JSON.stringify(object.labels)}\n`
          : `${JSON.stringify(object.labels)} ${containers}\n`,
      stderr: "",
    };
  }
  if (verb === "rm") return { stdout: `${args[2]}\n`, stderr: "" };
  throw new Error(`Unexpected docker ${args.join(" ")}`);
}

function runtime(infraDir?: string) {
  const instance = createUnavailableRuntime();
  installExtensionResourcesRuntime(instance, {
    infraDir,
    execFile: fakeDocker,
    loadAuthority: async () => ({
      revisionId: "authority-v1",
      integrationSchemas: new Map(),
      services: [
        {
          manifest: {
            id: "postgis",
            name: "PostGIS",
            version: "1.0.0",
            quality: "built-in",
            container: { image: "example/postgis", tag: "1" },
            volumes: [{ name: "openmapx-pgdata", mountAt: "/var/lib/postgresql" }],
          },
          directory: "/repo/services/postgis",
          isBuiltIn: true,
          enabled: true,
        },
      ],
    }),
  });
  return instance;
}

function run<
  K extends "extensionVolumes.inspect" | "extensionVolumes.remove" | "extensionNetworks.remove",
>(operation: Extract<OpsOperation, { kind: K }>) {
  return dispatchOpsOperation(runtime(), operation, {
    execution: testExecution(),
    signal: new AbortController().signal,
    emitLog() {},
    claim: {
      operation,
      fingerprint: opsOperationFingerprint(operation),
      source: "registry",
      capability: { revisionId: "registry-v1", values: {} },
    },
  });
}

const removeVolumes = (extensionId: string) =>
  run({ kind: "extensionVolumes.remove", extensionId });
const removeNetworks = (extensionId: string) =>
  run({ kind: "extensionNetworks.remove", extensionId });

beforeEach(() => {
  calls = [];
  docker = { volumes: [], networks: [], containersUsing: {} };
});

describe("extension resources runtime", () => {
  it("removes the labelled volumes of an extension and nothing else", async () => {
    docker.volumes = [
      { name: "openmapx_openmapx-demo-data", labels: labelled("demo-ext") },
      { name: "docker_openmapx-pgdata", labels: {} },
    ];
    await expect(removeVolumes("demo-ext")).resolves.toEqual({
      removed: ["openmapx_openmapx-demo-data"],
      inUse: [],
      platformOwned: [],
    });
    expect(calls.find((call) => call.args[1] === "ls")?.args).toEqual([
      "volume",
      "ls",
      "--format",
      "{{.Name}}",
      "--filter",
      "label=org.openmapx.extension=demo-ext",
      "--filter",
      `label=com.docker.compose.project=${STACK_PROJECT}`,
    ]);
    expect(
      calls
        .filter((call) => call.args[0] === "volume" && call.args[1] === "rm")
        .map((call) => call.args[2]),
    ).toEqual(["openmapx_openmapx-demo-data"]);
    expect(calls.every((call) => call.file === "docker")).toBe(true);
  });

  it("lists the labelled volumes of an extension without removing any", async () => {
    docker.ignoreFilters = true;
    docker.volumes = [
      { name: "openmapx_openmapx-demo-b", labels: labelled("demo-ext") },
      { name: "openmapx_openmapx-demo-a", labels: labelled("demo-ext") },
      { name: "openmapx_openmapx-other-data", labels: labelled("demo-ext-2") },
      { name: "docker_openmapx-pgdata", labels: {} },
    ];
    await expect(
      run({ kind: "extensionVolumes.inspect", extensionId: "demo-ext" }),
    ).resolves.toEqual({
      labelled: ["openmapx_openmapx-demo-a", "openmapx_openmapx-demo-b"],
      foreign: [],
    });
    expect(calls.some((call) => call.args[1] === "rm")).toBe(false);
  });

  it("names the volumes the services declare that carry another extension's label", async () => {
    const compose = (name: string, extensionId?: string) => ({
      name: `${STACK_PROJECT}_${name}`,
      labels: {
        "com.docker.compose.project": STACK_PROJECT,
        "com.docker.compose.volume": name,
        ...(extensionId ? { "org.openmapx.extension": extensionId } : {}),
      },
    });
    docker.volumes = [
      compose("openmapx-a-db-data", "other-ext"),
      compose("openmapx-a-own", "demo-ext"),
      compose("openmapx-a-old"),
      compose("openmapx-a-odd", "Not An Id"),
    ];
    await expect(
      run({
        kind: "extensionVolumes.inspect",
        extensionId: "demo-ext",
        volumes: [
          "openmapx-a-db-data",
          "openmapx-a-own",
          "openmapx-a-old",
          "openmapx-a-odd",
          "openmapx-a-new",
        ],
      }),
    ).resolves.toEqual({
      labelled: [`${STACK_PROJECT}_openmapx-a-own`],
      foreign: [
        { volume: "openmapx-a-db-data", extensionId: "other-ext" },
        { volume: "openmapx-a-odd", extensionId: null },
      ],
    });
    expect(calls.some((call) => call.args[1] === "rm")).toBe(false);
  });

  it.each([true, false])("records mounts across a kept uninstall (applied=%s)", async (applied) => {
    const infraDir = mkdtempSync(join(tmpdir(), "extension-mounts-"));
    const containerId = "c".repeat(64);
    const snapshot = {
      serviceId: "worker",
      containerId,
      state: "running" as const,
      configHash: null,
      provenance: {
        project: STACK_PROJECT,
        composeWorkingDirectory: infraDir,
        composeConfigFiles: [],
        imageId: `sha256:${"f".repeat(64)}`,
      },
    };
    const context = {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog() {},
      claim: {
        operation: { kind: "service.remove", serviceId: "worker" } as const,
        fingerprint: "a".repeat(64),
        source: "registry" as const,
        capability: { revisionId: "v1", values: { ownedService: JSON.stringify(snapshot) } },
      },
    };
    const labels = { "com.docker.volume.anonymous": "" };
    docker.volumes = [
      { name: "attached", labels },
      { name: "unrelated", labels },
      { name: "named", labels: {} },
    ];
    try {
      const instance = createDockerRuntime({
        stack: { infraDir, composePath: join(infraDir, "compose.yml") },
        fileExists: () => false,
        ownedServices: { inspectOwnedServices: async () => [snapshot] },
        execFile: async (file, args) => {
          if (args[0] === "compose" && args.slice(-3).join(" ") === "rm -sf worker") {
            calls.push({ file, args });
            return { stdout: "", stderr: "" };
          }
          if (args.join(" ") === `container stop --time 90 ${containerId}`) {
            calls.push({ file, args });
            return { stdout: containerId, stderr: "" };
          }
          if (args[0] === "container" && args[1] === "inspect" && args.at(-1) === containerId) {
            if (args[3] === '{{json (index .Config "StopTimeout")}}')
              return { stdout: "90\n", stderr: "" };
            expect(args[3]).toBe("{{json .Mounts}}");
            return {
              stdout: JSON.stringify([
                { Type: "volume", Name: "attached" },
                { Type: "volume", Name: "named" },
                { Type: "bind" },
              ]),
              stderr: "",
            };
          }
          if (args.join(" ") === `rm -f ${containerId}`) {
            calls.push({ file, args });
            return { stdout: containerId, stderr: "" };
          }
          return fakeDocker(file, args);
        },
      });
      await expect(
        dispatchOpsOperation(instance, context.claim.operation, {
          ...context,
          serviceRemoval: { owner: "demo-ext", applied },
        }),
      ).resolves.toEqual({
        changed: true,
        retainedVolumes: ["attached", "named"],
      });
      if (applied) expect(calls.at(-1)?.args.slice(-3)).toEqual(["rm", "-sf", "worker"]);
      else
        expect(calls.slice(-2).map((call) => call.args)).toEqual([
          ["container", "stop", "--time", "90", containerId],
          ["rm", "-f", containerId],
        ]);
      const purge = { kind: "extensionVolumes.remove", extensionId: "demo-ext" } as const;
      const remove = (operation: OpsOperation) =>
        dispatchOpsOperation(runtime(infraDir), operation, {
          ...context,
          claim: { ...context.claim, operation, fingerprint: opsOperationFingerprint(operation) },
        });
      await expect(remove({ ...purge, keep: [] })).resolves.toMatchObject({ removed: [] });
      docker.containersUsing.attached = ["other"];
      await expect(remove(purge)).resolves.toMatchObject({ inUse: ["attached"] });
      docker.containersUsing.attached = [];
      if (applied) docker.vanishOnInspect = "attached";
      await expect(remove(purge)).resolves.toMatchObject({ removed: applied ? [] : ["attached"] });
      await expect(remove(purge)).resolves.toMatchObject({ removed: [] });
    } finally {
      rmSync(infraDir, { recursive: true, force: true });
    }
  });

  it("leaves the volumes it is told to keep", async () => {
    docker.volumes = [
      { name: "openmapx_openmapx-demo-kept", labels: labelled("demo-ext") },
      { name: "openmapx_openmapx-demo-new", labels: labelled("demo-ext") },
    ];
    await expect(
      run({
        kind: "extensionVolumes.remove",
        extensionId: "demo-ext",
        keep: ["openmapx_openmapx-demo-kept"],
      }),
    ).resolves.toEqual({ removed: ["openmapx_openmapx-demo-new"], inUse: [], platformOwned: [] });
    expect(
      calls
        .filter((call) => call.args[0] === "volume" && call.args[1] === "rm")
        .map((call) => call.args[2]),
    ).toEqual(["openmapx_openmapx-demo-new"]);
  });

  it("reports a volume a container still uses and removes nothing of it", async () => {
    docker.volumes = [{ name: "openmapx_openmapx-demo-data", labels: labelled("demo-ext") }];
    docker.containersUsing["openmapx_openmapx-demo-data"] = ["abc"];
    await expect(removeVolumes("demo-ext")).resolves.toEqual({
      removed: [],
      inUse: ["openmapx_openmapx-demo-data"],
      platformOwned: [],
    });
    expect(calls.find((call) => call.args[0] === "ps")?.args).toEqual([
      "ps",
      "-a",
      "--filter",
      "volume=openmapx_openmapx-demo-data",
      "-q",
    ]);
    expect(calls.some((call) => call.args[1] === "rm")).toBe(false);
  });

  it("allows a built-in suffix but protects an exact Compose volume label", async () => {
    const suffix = "openmapx-demo-openmapx-pgdata";
    docker.volumes = [
      {
        name: `${STACK_PROJECT}_${suffix}`,
        labels: { ...labelled("demo-ext"), "com.docker.compose.volume": suffix },
      },
      {
        name: "openmapx_alias",
        labels: { ...labelled("demo-ext"), "com.docker.compose.volume": "openmapx-pgdata" },
      },
    ];
    await expect(removeVolumes("demo-ext")).resolves.toEqual({
      removed: [`${STACK_PROJECT}_${suffix}`],
      inUse: [],
      platformOwned: ["openmapx_alias"],
    });
  });

  it("reports a labelled volume that a built-in service declares", async () => {
    docker.volumes = [{ name: "openmapx_openmapx-pgdata", labels: labelled("demo-ext") }];
    await expect(removeVolumes("demo-ext")).resolves.toEqual({
      removed: [],
      inUse: [],
      platformOwned: ["openmapx_openmapx-pgdata"],
    });
    expect(calls.some((call) => call.args[1] === "rm")).toBe(false);
  });

  it("never removes a volume whose labels name another extension or project", async () => {
    docker.ignoreFilters = true;
    docker.volumes = [
      { name: "openmapx_openmapx-other-data", labels: labelled("demo-ext-2") },
      {
        name: "elsewhere_openmapx-demo-data",
        labels: { "org.openmapx.extension": "demo-ext", "com.docker.compose.project": "elsewhere" },
      },
    ];
    await expect(removeVolumes("demo-ext")).resolves.toEqual({
      removed: [],
      inUse: [],
      platformOwned: [],
    });
    expect(calls.some((call) => call.args[1] === "rm")).toBe(false);
  });

  it("removes the labelled networks of an extension that no container uses", async () => {
    docker.networks = [
      { name: "openmapx_openmapx-peers-demo-ext", labels: labelled("demo-ext"), containers: 0 },
      { name: "openmapx_openmapx-community-demo", labels: labelled("demo-ext"), containers: 1 },
      { name: "openmapx_openmapx-extensions", labels: {}, containers: 2 },
    ];
    await expect(removeNetworks("demo-ext")).resolves.toEqual({
      removed: ["openmapx_openmapx-peers-demo-ext"],
      inUse: ["openmapx_openmapx-community-demo"],
    });
    expect(calls.find((call) => call.args[1] === "ls")?.args).toEqual([
      "network",
      "ls",
      "--format",
      "{{.Name}}",
      "--filter",
      "label=org.openmapx.extension=demo-ext",
      "--filter",
      `label=com.docker.compose.project=${STACK_PROJECT}`,
    ]);
    expect(
      calls
        .filter((call) => call.args[0] === "network" && call.args[1] === "rm")
        .map((call) => call.args[2]),
    ).toEqual(["openmapx_openmapx-peers-demo-ext"]);
  });

  it("is done when nothing is labelled", async () => {
    await expect(removeVolumes("demo-ext")).resolves.toEqual({
      removed: [],
      inUse: [],
      platformOwned: [],
    });
    await expect(removeNetworks("demo-ext")).resolves.toEqual({ removed: [], inUse: [] });
  });
});

describe("the host directory probe", () => {
  const image = `sha256:${"e".repeat(64)}`;
  function probe(existing: string[], control = "/opt/openmapx/infra/docker") {
    const seen: Array<readonly string[]> = [];
    const exists = dockerHostPathProbe(async (_file, args) => {
      seen.push(args);
      if (args[1] === "inspect") return { stdout: `${image}\n`, stderr: "" };
      if (args[1] === "rm" || args[1] === "ls") return { stdout: "", stderr: "" };
      const mount = args[args.indexOf("--mount") + 1] ?? "";
      const source = /source=([^,]+)/.exec(mount)?.[1] ?? "";
      if (!existing.includes(source)) throw new Error("Contained process failed");
      return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
    }, control);
    return { exists, seen };
  }
  const signal = () => new AbortController().signal;

  it("asks Docker to bind the directory without starting anything, and removes the probe", async () => {
    const { exists, seen } = probe(["/opt/openmapx/infra/docker", "/srv/present"]);
    await expect(exists("/srv/present", signal())).resolves.toBe(true);
    await expect(exists("/srv/missing", signal())).resolves.toBe(false);
    const creates = seen.filter((args) => args[1] === "create");
    expect(creates.every((args) => args[2] === "--pull=never")).toBe(true);
    expect(creates.every((args) => args.includes("none") && args.includes("true"))).toBe(true);
    expect(creates.map((args) => args[args.indexOf("--mount") + 1])).toContain(
      "type=bind,source=/srv/present,target=/openmapx-probe,readonly",
    );
    expect(seen.filter((args) => args[1] === "rm")).toHaveLength(3);
    expect(seen.some((args) => args[0] === "run" || args[1] === "start")).toBe(false);
  });

  it("decides nothing when Docker cannot bind a directory the host has", async () => {
    const { exists } = probe([]);
    await expect(exists("/srv/present", signal())).rejects.toThrow(
      "Docker cannot check host directories",
    );
  });

  it("labels each probe container, so a leftover is recognisable", async () => {
    const { exists, seen } = probe(["/opt/openmapx/infra/docker", "/srv/present"]);
    await exists("/srv/present", signal());
    const creates = seen.filter((args) => args[1] === "create");
    expect(
      creates.every((args) => args[args.indexOf("--label") + 1] === "org.openmapx.probe=host-path"),
    ).toBe(true);
  });

  it("removes the probe container by its label when the check is aborted", async () => {
    const controller = new AbortController();
    const calls: Array<{ args: readonly string[]; aborted: boolean }> = [];
    const leftover = "a".repeat(64);
    const exists = dockerHostPathProbe(async (_file, args, options) => {
      calls.push({ args, aborted: options.signal.aborted });
      if (args[1] === "inspect") return { stdout: `${image}\n`, stderr: "" };
      if (args[1] === "ls") return { stdout: `${leftover}\n`, stderr: "" };
      if (args[1] === "rm") return { stdout: "", stderr: "" };
      const mount = args[args.indexOf("--mount") + 1] ?? "";
      if (mount.includes("/srv/slow")) {
        // Docker created the container, but the caller gave up first.
        controller.abort();
        throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      }
      return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
    }, "/opt/openmapx/infra/docker");
    await expect(exists("/srv/slow", controller.signal)).rejects.toThrow();
    const cleanup = calls.filter(({ args }) => args[1] === "ls" || args[1] === "rm");
    expect(cleanup.map(({ args }) => args)).toContainEqual([
      "container",
      "ls",
      "--all",
      "--quiet",
      "--no-trunc",
      "--filter",
      "label=org.openmapx.probe=host-path",
    ]);
    expect(cleanup.map(({ args }) => args)).toContainEqual(["container", "rm", "-f", leftover]);
    expect(cleanup.every(({ aborted }) => !aborted)).toBe(true);
  });

  it("treats an answer that is not a container id as a failure and removes by label", async () => {
    const seen: Array<readonly string[]> = [];
    const exists = dockerHostPathProbe(async (_file, args) => {
      seen.push(args);
      if (args[1] === "inspect") return { stdout: `${image}\n`, stderr: "" };
      if (args[1] === "ls" || args[1] === "rm") return { stdout: "", stderr: "" };
      return { stdout: "WARNING: something unexpected\n", stderr: "" };
    }, "/opt/openmapx/infra/docker");
    await expect(exists("/srv/present", signal())).rejects.toThrow(
      "Docker cannot check host directories",
    );
    expect(seen.some((args) => args[1] === "ls")).toBe(true);
  });

  it("refuses a source outside the host path grammar without asking Docker", async () => {
    const { exists, seen } = probe(["/opt/openmapx/infra/docker"]);
    await expect(exists("/srv/a,b", signal())).resolves.toBe(false);
    expect(seen).toEqual([]);
  });
});
