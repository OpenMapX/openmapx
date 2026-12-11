import type { OpsOperation } from "@openmapx/core/ops";
import { describe, expect, it, vi } from "vitest";
import { testExecution } from "./__fixtures__/execution";
import type { OwnedServiceResolver, OwnedServiceSnapshot } from "./owned-services";
import {
  createUnavailableRuntime,
  dispatchOpsOperation,
  type OpsExecutionContext,
} from "./runtime";
import {
  installServicesStatsRuntime,
  parseDockerInfo,
  parseDockerStatsLines,
  SERVICES_STATS_DOCKER_INFO_TEMPLATE,
} from "./services-stats";

const full = (c: string) => c.repeat(64);
const HOST_MEMORY = 8_160_437_862;

describe("docker stats lines", () => {
  it("parses stats lines with missing values and unlimited containers, matched by name or short id", () => {
    const stdout = [
      '{"ID":"aaaaaaaaaaaa","Name":"openmapx-api","CPUPerc":"12.50%","MemUsage":"512MiB / 2GiB"}',
      '{"ID":"bbbbbbbbbbbb","Name":"openmapx-web","CPUPerc":"--","MemUsage":"-- / --"}',
      '{"ID":"cccccccccccc","Name":"renamed-by-hand","CPUPerc":"0.10%","MemUsage":"10MiB / 7.6GiB"}',
    ].join("\n");
    expect(
      parseDockerStatsLines(
        stdout,
        [
          { serviceId: "api" },
          { serviceId: "web", containerId: full("b") },
          { serviceId: "valhalla", containerId: full("c") },
        ],
        HOST_MEMORY,
      ),
    ).toEqual([
      {
        serviceId: "api",
        cpuPercent: 12.5,
        memoryBytes: 536_870_912,
        memoryLimitBytes: 2_147_483_648,
      },
      { serviceId: "valhalla", cpuPercent: 0.1, memoryBytes: 10_485_760, memoryLimitBytes: null },
    ]);
  });

  it("reads Docker's full line and its size units, and an unread cgroup and other containers as nothing", () => {
    const line = (fields: Record<string, string>) =>
      JSON.stringify({
        BlockIO: "0B / 0B",
        CPUPerc: "0.00%",
        Container: fields.ID,
        MemPerc: "0.05%",
        NetIO: "1.2kB / 0B",
        PIDs: "3",
        ...fields,
      });
    const stdout = [
      line({ ID: "aaaaaaaaaaaa", Name: "openmapx-api", MemUsage: "3.98MiB / 1.5GiB" }),
      line({ ID: "dddddddddddd", Name: "openmapx-photon", MemUsage: "0B / 0B" }),
      line({
        ID: "eeeeeeeeeeee",
        Name: "someone-elses-db",
        CPUPerc: "250.00%",
        MemUsage: "1GiB / 2GiB",
      }),
      "not json",
      line({
        ID: "ffffffffffff",
        Name: "openmapx-motis",
        CPUPerc: "1.00%",
        MemUsage: "12 parsecs / 2GiB",
      }),
      "",
    ].join("\n");
    expect(
      parseDockerStatsLines(
        stdout,
        [
          { serviceId: "api", containerId: full("a") },
          { serviceId: "photon", containerId: full("d") },
          { serviceId: "motis", containerId: full("f") },
          { serviceId: "pelias-pip" },
        ],
        HOST_MEMORY,
      ),
    ).toEqual([
      { serviceId: "api", cpuPercent: 0, memoryBytes: 4_173_332, memoryLimitBytes: 1_610_612_736 },
    ]);
  });

  it("never takes a line by name for a service whose own container is not in the sample", () => {
    const stdout = [
      '{"ID":"aaaaaaaaaaaa","Name":"openmapx-api","CPUPerc":"5.00%","MemUsage":"1GiB / 2GiB"}',
      '{"ID":"bbbbbbbbbbbb","Name":"openmapx-web","CPUPerc":"1.00%","MemUsage":"1MiB / 2GiB"}',
    ].join("\n");
    expect(
      parseDockerStatsLines(
        stdout,
        [
          { serviceId: "api", containerId: full("9") },
          { serviceId: "photon", containerId: full("b") },
          { serviceId: "web" },
        ],
        HOST_MEMORY,
      ),
    ).toEqual([
      {
        serviceId: "photon",
        cpuPercent: 1,
        memoryBytes: 1_048_576,
        memoryLimitBytes: 2_147_483_648,
      },
    ]);
  });

  it("prefers a container's own id over another container holding the service's name", () => {
    const stdout = [
      '{"ID":"aaaaaaaaaaaa","Name":"openmapx-api","CPUPerc":"5.00%","MemUsage":"1GiB / 2GiB"}',
      '{"ID":"999999999999","Name":"openmapx-api-old","CPUPerc":"1.00%","MemUsage":"1MiB / 2GiB"}',
    ].join("\n");
    expect(
      parseDockerStatsLines(stdout, [{ serviceId: "api", containerId: full("9") }], HOST_MEMORY),
    ).toEqual([
      { serviceId: "api", cpuPercent: 1, memoryBytes: 1_048_576, memoryLimitBytes: 2_147_483_648 },
    ]);
  });
});

describe("docker info", () => {
  it("reads the host's processors, memory and Docker version", () => {
    expect(
      parseDockerInfo('{"cpus":8,"memoryBytes":8160437862,"dockerVersion":"27.3.1"}\n'),
    ).toEqual({ cpus: 8, memoryBytes: 8_160_437_862, dockerVersion: "27.3.1" });
  });

  it.each([
    "",
    "8 8160437862 27.3.1",
    '{"cpus":0,"memoryBytes":1,"dockerVersion":"27"}',
    '{"cpus":2,"memoryBytes":-1,"dockerVersion":"27"}',
    '{"cpus":2,"memoryBytes":1,"dockerVersion":null}',
  ])("refuses %j", (stdout) => expect(() => parseDockerInfo(stdout)).toThrow());

  it("shortens a long version", () => {
    expect(
      parseDockerInfo(`{"cpus":2,"memoryBytes":1,"dockerVersion":"${"9".repeat(100)}"}`)
        .dockerVersion,
    ).toHaveLength(64);
  });
});

const operation: OpsOperation = { kind: "services.stats" };
const context = (signal = new AbortController().signal): OpsExecutionContext => ({
  execution: testExecution(),
  signal,
  emitLog: () => undefined,
  claim: {
    fingerprint: "f".repeat(64),
    operation,
    source: "registry",
    capability: { revisionId: "registry-v1", values: {} },
  },
});

const snapshot = (serviceId: string, containerId: string): OwnedServiceSnapshot => ({
  serviceId,
  containerId,
  state: "running",
  configHash: null,
  provenance: {
    project: "openmapx",
    composeWorkingDirectory: "/srv/openmapx/infra/docker",
    composeConfigFiles: ["/srv/openmapx/infra/docker/docker-compose.generated.yml"],
    imageId: `sha256:${"0".repeat(64)}`,
  },
});

/** Answers like Docker: `stats` lists every running container of the host, unasked. */
function fakeDocker(options: { info?: string | Error; stats?: string | Error } = {}) {
  return vi.fn(async (_file: string, args: readonly string[], _options: object) => {
    const answer =
      args[0] === "info"
        ? (options.info ?? '{"cpus":4,"memoryBytes":8160437862,"dockerVersion":"27.3.1"}')
        : args[0] === "stats"
          ? (options.stats ??
            [
              '{"BlockIO":"0B / 0B","CPUPerc":"3.25%","Container":"aaaaaaaaaaaa","ID":"aaaaaaaaaaaa","MemPerc":"25.00%","MemUsage":"512MiB / 2GiB","Name":"openmapx-api","NetIO":"0B / 0B","PIDs":"11"}',
              '{"BlockIO":"0B / 0B","CPUPerc":"0.40%","Container":"bbbbbbbbbbbb","ID":"bbbbbbbbbbbb","MemPerc":"0.10%","MemUsage":"8MiB / 7.6GiB","Name":"openmapx-web","NetIO":"0B / 0B","PIDs":"3"}',
              '{"BlockIO":"0B / 0B","CPUPerc":"9.00%","Container":"eeeeeeeeeeee","ID":"eeeeeeeeeeee","MemPerc":"1.00%","MemUsage":"1GiB / 7.6GiB","Name":"unrelated","NetIO":"0B / 0B","PIDs":"3"}',
            ].join("\n"))
          : new Error(`unexpected docker ${args.join(" ")}`);
    if (answer instanceof Error) throw answer;
    return { stdout: `${answer}\n`, stderr: "" };
  });
}

function setup(
  docker = fakeDocker(),
  containers = [snapshot("api", full("a")), snapshot("web", full("b"))],
) {
  const runtime = createUnavailableRuntime();
  const ownedServices: OwnedServiceResolver = {
    inspectOwnedServices: vi.fn(async () => containers),
  };
  installServicesStatsRuntime(runtime, { execFile: docker, ownedServices });
  return {
    docker,
    ownedServices,
    stats: (signal?: AbortSignal) => dispatchOpsOperation(runtime, operation, context(signal)),
  };
}

describe("services.stats", () => {
  it("samples every running container once, without naming any, and keeps the owned services", async () => {
    const { docker, stats } = setup();
    await expect(stats()).resolves.toEqual({
      host: { cpus: 4, memoryBytes: 8_160_437_862, dockerVersion: "27.3.1" },
      services: [
        {
          serviceId: "api",
          cpuPercent: 3.25,
          memoryBytes: 536_870_912,
          memoryLimitBytes: 2_147_483_648,
        },
        { serviceId: "web", cpuPercent: 0.4, memoryBytes: 8_388_608, memoryLimitBytes: null },
      ],
    });
    expect(docker.mock.calls.map(([, args]) => args)).toEqual(
      expect.arrayContaining([
        ["info", "--format", SERVICES_STATS_DOCKER_INFO_TEMPLATE],
        ["stats", "--no-stream", "--format", "{{json .}}"],
      ]),
    );
    expect(docker).toHaveBeenCalledTimes(2);
    for (const [file, , options] of docker.mock.calls) {
      expect(file).toBe("docker");
      expect(options).toEqual(
        expect.objectContaining({ signal: expect.any(AbortSignal), timeout: expect.any(Number) }),
      );
    }
  });

  it("reads info through fixed fields only", () => {
    expect(SERVICES_STATS_DOCKER_INFO_TEMPLATE).toBe(
      '{"cpus":{{json .NCPU}},"memoryBytes":{{json .MemTotal}},"dockerVersion":{{json .ServerVersion}}}',
    );
  });

  it("skips an owned container that is not running, even when a running one holds its name", async () => {
    const stopped = { ...snapshot("web", full("9")), state: "stopped" as const };
    const { stats } = setup(fakeDocker(), [snapshot("api", full("a")), stopped]);
    await expect(stats()).resolves.toMatchObject({
      services: [{ serviceId: "api" }],
    });
  });

  it("answers with no entries when no owned container runs", async () => {
    const { stats } = setup(fakeDocker({ stats: "" }), []);
    await expect(stats()).resolves.toMatchObject({ services: [] });
  });

  it.each([
    ["info", { info: new Error("Cannot connect to the Docker daemon") }],
    ["stats", { stats: new Error("Cannot connect to the Docker daemon") }],
    ["unreadable info", { info: "<no value>" }],
  ] as const)("fails when %s fails", async (_name, answers) => {
    const { stats } = setup(fakeDocker(answers));
    await expect(stats()).rejects.toThrow();
  });

  it("fails without reading when the operation is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { docker, stats } = setup();
    await expect(stats(controller.signal)).rejects.toThrow();
    expect(docker).not.toHaveBeenCalled();
  });
});
