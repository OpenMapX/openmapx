import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import type { MaintenanceRecord, ReleaseOutcome, ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { controlAuditPath } from "../src/lib/control-audit";
import { dockerDaemonReachable } from "../src/lib/docker";
import { DataManagerUnavailableError } from "../src/lib/hardlinks";
import {
  type ConvergeContainer,
  ConvergeServiceFailure,
  ConvergeStopped,
  HOST_CONVERGE_LEASE_KIND,
  type HostConvergeDeps,
  type OwedLinks,
  owedDataLinks,
  runHostConverge,
} from "../src/lib/host-converge";
import { currentHostLease, withHostTargets } from "../src/lib/host-effect";
import { helperDocker } from "../src/release-helper/render";
import { candidateOf, releaseWith } from "./helpers/release-helper-instance";

// No Docker, launcher or registry is reached: every external process fails,
// and the Docker calls of the default effects answer from a script.
vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn(async () => {
    throw Error("Unexpected external process");
  }),
}));
vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerDaemonReachable: vi.fn(async () => true),
}));
vi.mock("../src/release-helper/render", async (original) => {
  const helperDocker = vi.fn(async (_args: readonly string[]): Promise<string> => {
    throw Error("Unexpected Docker call");
  });
  return {
    ...(await original<typeof import("../src/release-helper/render")>()),
    helperDocker,
    inspectListedContainers: async (ids: readonly string[], format: string) =>
      (await helperDocker(["container", "inspect", "--format", format, ...ids]))
        .split("\n")
        .filter(Boolean),
  };
});

const REGISTERED = [
  "api",
  "data-manager",
  "ops-agent",
  "osrm",
  "pelias",
  "photon",
  "postgis",
  "traefik",
  "valhalla",
  "web",
];
const imageOf = (serviceId: string, version = "1") => `ghcr.io/example/${serviceId}:${version}`;
const idOf = (reference: string) =>
  `sha256:${services.manifestSha256(new TextEncoder().encode(reference))}`;

let root: string;
let infraDir: string;
let revisionId: string;
let printed: string[];
let errors: string[];
let containers: ConvergeContainer[];
/** The drift each read returns, the first one first; the last one repeats. */
let drifts: Array<Record<string, services.ServiceDrift>>;
/** The image id each reference names on the host; absent when the host lacks it. */
let present: Map<string, string>;
let recreated: Array<{ serviceId: string; lease: ReturnType<typeof currentHostLease> }>;
let links: OwedLinks;
let linked: string[];

async function commit(domain: string) {
  await services.commitConfigurationGeneration({
    infraDir,
    services: REGISTERED.map((id) => ({
      manifest: {
        id,
        name: id,
        version: "1.0.0",
        quality: "built-in" as const,
        container: { image: `ghcr.io/example/${id}`, tag: "1" },
      },
      directory: join(root, "services", id),
      isBuiltIn: true,
      enabled: true,
    })),
    input: {
      domain,
      selectedRoots: REGISTERED.filter((id) => id !== "traefik"),
      serviceConfigs: [],
      serviceSecrets: [],
    },
  });
  return services.currentConfigurationGeneration(infraDir) as string;
}

/** A stack container of `serviceId`, created by the applied generation, in `state`. */
function container(
  serviceId: string,
  state: string | null,
  image = imageOf(serviceId),
): ConvergeContainer {
  return {
    serviceId,
    containerId: services.manifestSha256(new TextEncoder().encode(serviceId)),
    imageId: idOf(image),
    configHash: "a".repeat(64),
    revisionId,
    state,
  };
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "openmapx-host-converge-")));
  infraDir = join(root, "infra", "docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  revisionId = await commit("maps.example.test");
  printed = [];
  errors = [];
  containers = [];
  drifts = [{}];
  present = new Map(REGISTERED.map((id) => [imageOf(id), idOf(imageOf(id))]));
  recreated = [];
  links = { owed: false };
  linked = [];
  vi.mocked(dockerDaemonReachable).mockResolvedValue(true);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const store = () =>
  control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" });
const audit = () =>
  existsSync(controlAuditPath(infraDir))
    ? readFileSync(controlAuditPath(infraDir), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

function deps(overrides: Partial<HostConvergeDeps> = {}): Partial<HostConvergeDeps> {
  let reads = 0;
  return {
    inAgent: () => false,
    serviceIds: async () => REGISTERED,
    inventory: async () => containers,
    drift: async (_infraDir, revision, read) => {
      expect(revision).toBe(revisionId);
      expect(read.map((value) => value.serviceId)).toEqual(
        containers.filter((value) => REGISTERED.includes(value.serviceId)).map((c) => c.serviceId),
      );
      const drift = drifts[Math.min(reads, drifts.length - 1)] ?? {};
      reads += 1;
      return drift;
    },
    imageIdOf: async (reference) => present.get(reference) ?? null,
    recreate: async ({ serviceId, revisionId: revision }) => {
      expect(revision).toBe(revisionId);
      recreated.push({ serviceId, lease: currentHostLease() });
    },
    linksOwed: () => links,
    applyLinks: async () => {
      linked.push(services.currentConfigurationGeneration(infraDir) as string);
      return { applied: true, linked: 2, skipped: 1, pruned: 0 };
    },
    print: (line) => printed.push(line),
    error: (line) => errors.push(line),
    ...overrides,
  };
}

const converge = (
  overrides: Partial<HostConvergeDeps> = {},
  input: { signal?: AbortSignal; budgetMs?: number } = {},
) =>
  runHostConverge(
    { infraDir, signal: input.signal ?? new AbortController().signal, budgetMs: input.budgetMs },
    deps(overrides),
  );

/** Every drifted, running service of a typical instance, and the ones a converge leaves as they are. */
function typicalInstance() {
  containers = [
    container("valhalla", "running", imageOf("valhalla", "0")),
    container("web", "running"),
    container("api", "running"),
    container("osrm", "stopped"),
    container("photon", "running"),
    container("traefik", "paused"),
    // A one-off or another project's container that this instance does not register.
    container("adminer", "running"),
  ];
  drifts = [
    {
      valhalla: "image",
      web: "definition",
      api: "current",
      osrm: "definition",
      pelias: "missing",
      traefik: "definition",
    },
    { valhalla: "current", web: "current", api: "current", osrm: "definition" },
  ];
}

describe("system converge on the host", () => {
  it("recreates the drifted running services from the applied generation under one lease on every service, without the API", async () => {
    const fetch = vi.fn(async () => {
      throw Error("The administrative API was called");
    });
    vi.stubGlobal("fetch", fetch);
    typicalInstance();
    expect(await converge()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    // Ordinary services first, protected ones after, as an update replaces them.
    expect(recreated.map((value) => value.serviceId)).toEqual(["valhalla", "web"]);
    const [first] = recreated;
    expect(first?.lease?.owner).toMatchObject({ executor: "host-cli", principal: "host-cli" });
    expect(store().list()).toEqual([]);
    // The links were applied before any recreate, as a maintenance applies them.
    expect(linked).toEqual([revisionId]);
    expect(printed).toEqual([
      "Applied data links for the current configuration: 2 linked, 1 already linked, 0 stale files pruned.",
      "Recreating valhalla",
      "Recreating web",
      "Recreated the drifted services: valhalla, web",
      "Left alone, osrm: not started, because its container is stopped",
      "Left alone, pelias: not started, because it has no container",
      "Left alone, photon: not recreated, because its drift could not be read",
      "Left alone, traefik: not recreated, because its container is paused",
    ]);
    expect(errors).toEqual([]);
    const [started, ended] = audit();
    expect(started).toMatchObject({
      action: "system.converge",
      revisionId,
      operationKey: first?.lease?.owner.operationKey,
      recreate: ["valhalla", "web"],
      deferred: [],
      leftAlone: [
        { id: "osrm", reason: "stopped" },
        { id: "pelias", reason: "no-container" },
        { id: "photon", reason: "unread" },
        { id: "traefik", reason: "paused" },
      ],
      links: "not-owed",
    });
    expect(ended).toMatchObject({
      action: "system.converge.ended",
      operationKey: first?.lease?.owner.operationKey,
      recreated: ["valhalla", "web"],
      outcome: "committed",
    });
  });

  it("holds a lease of its own kind on every registered service while it recreates", async () => {
    containers = [container("valhalla", "running")];
    drifts = [{ valhalla: "definition" }, { valhalla: "current" }];
    let held: unknown;
    expect(
      await converge({
        recreate: async () => {
          held = store().list();
        },
      }),
    ).toBe(0);
    expect(held).toMatchObject([
      { ownerKind: HOST_CONVERGE_LEASE_KIND, targets: REGISTERED, state: "held" },
    ]);
  });

  it("recreates a restarting or created ordinary service, never a stopped, missing or paused one", async () => {
    containers = [
      container("valhalla", "restarting"),
      container("osrm", "created"),
      container("photon", "stopped"),
      container("traefik", "restarting"),
    ];
    drifts = [
      {
        valhalla: "definition",
        osrm: "image",
        photon: "image",
        pelias: "missing",
        traefik: "definition",
      },
      { valhalla: "current", osrm: "current" },
    ];
    expect(await converge()).toBe(0);
    expect(recreated.map((value) => value.serviceId)).toEqual(["osrm", "valhalla"]);
    expect(printed).toContain(
      "Left alone, traefik: not recreated, because it is replaced only while its container runs",
    );
    expect(printed).toContain("Left alone, photon: not started, because its container is stopped");
  });

  it("says nothing drifted and changes nothing, links included, when nothing did and none are owed", async () => {
    containers = [container("api", "running"), container("valhalla", "stopped")];
    drifts = [{ api: "current", valhalla: "current" }];
    expect(await converge()).toBe(0);
    expect(recreated).toEqual([]);
    expect(linked).toEqual([]);
    expect(audit()).toEqual([]);
    expect(store().list()).toEqual([]);
    expect(printed).toEqual(["No service had drifted; nothing was recreated."]);
  });

  it("defers data-manager while other services drift, and recreates it alone in the next converge", async () => {
    containers = [container("data-manager", "running"), container("valhalla", "running")];
    drifts = [
      { "data-manager": "definition", valhalla: "image" },
      { "data-manager": "definition", valhalla: "current" },
    ];
    expect(await converge()).toBe(0);
    expect(recreated.map((value) => value.serviceId)).toEqual(["valhalla"]);
    expect(printed).toContain(
      "Deferred, data-manager: recreated by a later converge, once no other service drifts",
    );
    expect(printed).toContain("Run `openmapx system converge` again to recreate it.");

    recreated = [];
    drifts = [{ "data-manager": "definition", valhalla: "current" }, { "data-manager": "current" }];
    expect(await converge()).toBe(0);
    expect(recreated.map((value) => value.serviceId)).toEqual(["data-manager"]);
    expect(printed.at(-1)).toBe("Recreated the drifted services: data-manager");
  });

  it("leaves a protected service alone whose image would change, without deferring data-manager behind it", async () => {
    containers = [
      container("postgis", "running", imageOf("postgis", "16")),
      container("data-manager", "running"),
    ];
    drifts = [
      { postgis: "image", "data-manager": "definition" },
      { postgis: "image", "data-manager": "current" },
    ];
    expect(await converge()).toBe(0);
    expect(recreated.map((value) => value.serviceId)).toEqual(["data-manager"]);
    expect(printed).toContain(
      "Left alone, postgis: not recreated, because its image would change; a protected service changes its image only through openmapx update",
    );
  });

  it("refuses before any change when a service's image is not on the host", async () => {
    typicalInstance();
    present.delete(imageOf("web"));
    expect(await converge()).toBe(1);
    expect(recreated).toEqual([]);
    expect(linked).toEqual([]);
    expect(store().list()).toEqual([]);
    expect(errors).toEqual([
      `The image ${imageOf("web")} of web, which the applied configuration names, is not on this host, so nothing was recreated. Pull it with docker pull ${imageOf("web")}, then run openmapx system converge again.`,
    ]);
  });

  it("refuses inside the operations agent", async () => {
    typicalInstance();
    expect(await converge({ inAgent: () => true })).toBe(1);
    expect(recreated).toEqual([]);
    expect(errors).toEqual([
      "openmapx system converge runs on the host only, never in the operations agent.",
    ]);
  });

  it("refuses while an update is open, before its lease and again under it", async () => {
    typicalInstance();
    const refusal = "openmapx system converge is refused: update U to v2 is open.";
    expect(await converge({ openUpdate: () => refusal })).toBe(1);
    expect(errors).toEqual([refusal]);
    expect(store().list()).toEqual([]);

    // One opened between the first check and the lease.
    errors = [];
    let checks = 0;
    expect(await converge({ openUpdate: () => (checks++ === 0 ? null : refusal) })).toBe(1);
    expect(errors).toEqual([refusal]);
    expect(recreated).toEqual([]);
    expect(linked).toEqual([]);
    expect(store().list()).toEqual([]);
  });

  it("refuses the update records it cannot read, as an open update", async () => {
    typicalInstance();
    const directory = join(services.releaseUpdatesDirectory(infraDir), randomUUID());
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "update.json"), "{", { mode: 0o600 });
    expect(await converge()).toBe(1);
    expect(errors[0]).toMatch(
      /^openmapx system converge is refused: the release update records cannot be read/,
    );
    expect(recreated).toEqual([]);
  });

  it("refuses without an applied generation, and with one it cannot verify", async () => {
    typicalInstance();
    const generations = join(infraDir, services.CONFIGURATION_GENERATIONS);
    chmodSync(join(generations, revisionId), 0o755);
    expect(await converge()).toBe(1);
    expect(errors[0]).toMatch(
      /^The applied configuration cannot be verified, so nothing was recreated: /,
    );
    chmodSync(join(generations, revisionId), 0o700);

    errors = [];
    rmSync(join(infraDir, services.CONFIGURATION_DIRECTORY, "current"));
    rmSync(generations, { recursive: true });
    expect(await converge()).toBe(1);
    expect(errors).toEqual([
      "No configuration is applied on this host yet, so there is nothing to converge to. Start the instance with openmapx compose up first.",
    ]);
    expect(recreated).toEqual([]);
  });

  it("names the holder of a busy service and changes nothing", async () => {
    typicalInstance();
    await withHostTargets({ kind: "release.apply", targets: ["web"] }, async () => {
      expect(await converge()).toBe(1);
    });
    expect(recreated).toEqual([]);
    expect(errors[0]).toMatch(
      /^Nothing was recreated: Target web is busy: held by host-cli operation/,
    );
    expect(errors[0]).not.toContain("control resolve");
  });

  it("names the recovery of an interrupted converge that still holds the services", async () => {
    typicalInstance();
    let key = "";
    await withHostTargets({ kind: HOST_CONVERGE_LEASE_KIND, targets: ["api"] }, async () => {
      key = currentHostLease()?.owner.operationKey ?? "";
      expect(await converge()).toBe(1);
    });
    expect(errors[0]).toContain(
      `If no other openmapx system converge runs, that one was interrupted: release its services with openmapx control resolve --op ${key} --as failed, then run openmapx system converge again.`,
    );
  });

  it("stops at the first service that fails, releases its lease and names what is left", async () => {
    typicalInstance();
    expect(
      await converge({
        recreate: async ({ serviceId }) => {
          recreated.push({ serviceId, lease: currentHostLease() });
          if (serviceId === "valhalla")
            throw new ConvergeServiceFailure("it did not become healthy within 300 s");
        },
      }),
    ).toBe(1);
    expect(recreated.map((value) => value.serviceId)).toEqual(["valhalla"]);
    expect(store().list()).toEqual([]);
    expect(errors).toEqual([
      "valhalla could not be recreated: it did not become healthy within 300 s. Not recreated: web. Check it with openmapx services logs valhalla, fix the cause, then run openmapx system converge again.",
    ]);
    expect(audit().at(-1)).toMatchObject({
      action: "system.converge.ended",
      recreated: [],
      failed: { serviceId: "valhalla", message: "it did not become healthy within 300 s" },
      outcome: "contained",
    });
  });

  it("keeps its lease for the operator when Docker did not report what a recreate did", async () => {
    typicalInstance();
    const timedOut = Object.assign(new Error("Command timed out after 120000 milliseconds"), {
      timedOut: true,
    });
    expect(
      await converge({
        recreate: async ({ serviceId }) => {
          if (serviceId === "web") throw timedOut;
          recreated.push({ serviceId, lease: currentHostLease() });
        },
      }),
    ).toBe(1);
    const [lease] = store().list();
    expect(lease).toMatchObject({ ownerKind: HOST_CONVERGE_LEASE_KIND });
    expect(errors).toEqual([
      `Command timed out after 120000 milliseconds. What became of web is unknown; recreated before it: valhalla. The converge keeps its services held: check the containers with openmapx control status, then run openmapx control resolve --op ${lease?.owner.operationKey} --as failed and openmapx system converge again.`,
    ]);
    expect(audit().at(-1)).toMatchObject({
      action: "system.converge.ended",
      recreated: ["valhalla"],
      error: "Command timed out after 120000 milliseconds",
    });
  });

  it("keeps its lease when the Docker daemon is gone after a failed recreate", async () => {
    typicalInstance();
    vi.mocked(dockerDaemonReachable).mockResolvedValue(false);
    expect(
      await converge({
        recreate: async () => {
          throw new ConvergeServiceFailure("Cannot connect to the Docker daemon");
        },
      }),
    ).toBe(1);
    expect(store().list()).toMatchObject([{ ownerKind: HOST_CONVERGE_LEASE_KIND }]);
  });

  it("stops before the next service when asked to stop, and says what it left unverified", async () => {
    typicalInstance();
    const stop = new AbortController();
    expect(
      await converge(
        {
          recreate: async ({ serviceId }) => {
            recreated.push({ serviceId, lease: currentHostLease() });
            stop.abort();
            throw new ConvergeStopped();
          },
        },
        { signal: stop.signal },
      ),
    ).toBe(1);
    expect(recreated.map((value) => value.serviceId)).toEqual(["valhalla"]);
    expect(store().list()).toEqual([]);
    expect(errors).toEqual([
      "Stopped: valhalla was recreated, but its health was not verified; check it with openmapx services logs valhalla. Not recreated: web. Run openmapx system converge again to continue.",
    ]);
  });

  it("stops when the applied configuration changes while it runs", async () => {
    typicalInstance();
    expect(
      await converge({
        recreate: async ({ serviceId }) => {
          recreated.push({ serviceId, lease: currentHostLease() });
          await commit("other.example.test");
        },
      }),
    ).toBe(1);
    expect(recreated.map((value) => value.serviceId)).toEqual(["valhalla"]);
    expect(store().list()).toEqual([]);
    expect(errors).toEqual([
      "The applied configuration changed while the converge ran, so web was not recreated. Recreated before: valhalla. Run openmapx system converge again.",
    ]);
  });

  it.each(["stopped", "removed", "replaced", "retagged", "duplicate"])(
    "does not recreate a later target that was %s during an earlier recreate",
    async (change) => {
      typicalInstance();
      expect(
        await converge({
          recreate: async ({ serviceId }) => {
            recreated.push({ serviceId, lease: currentHostLease() });
            const web = containers.find((value) => value.serviceId === "web");
            if (!web) throw new Error("Missing web container in the fixture");
            switch (change) {
              case "stopped":
                web.state = "stopped";
                break;
              case "removed":
                containers = containers.filter((value) => value !== web);
                break;
              case "replaced":
                web.containerId = "9".repeat(64);
                break;
              case "duplicate":
                containers.push({ ...web, containerId: "9".repeat(64) });
                break;
              case "retagged":
                present.set(imageOf("web"), idOf("another"));
                break;
            }
          },
        }),
      ).toBe(1);
      expect(recreated.map(({ serviceId }) => serviceId)).toEqual(["valhalla"]);
      expect(errors[0]).toContain("web");
      expect(store().list()).toEqual([]);
    },
  );

  it("does not claim success if the configuration changed during final verification", async () => {
    containers = [container("web", "running")];
    let reads = 0;
    expect(
      await converge({
        drift: async () => {
          if (++reads === 1) return { web: "definition" };
          await commit("new.example.test");
          return { web: "current" };
        },
      }),
    ).toBe(1);
    expect(errors[0]).toContain("configuration changed");
  });

  it("checks the planned generation even when only data links are owed", async () => {
    containers = [container("api", "running")];
    drifts = [{ api: "current" }];
    links = { owed: true, updateId: "u-1" };
    let expected: string | undefined;
    expect(
      await converge({
        applyLinks: async (_root, planned) => {
          expected = planned;
          await commit("new.example.test");
          return { applied: true, linked: 1, skipped: 0, pruned: 0 };
        },
      }),
    ).toBe(1);
    expect(expected).toBe(revisionId);
    expect(errors[0]).toContain("configuration changed");
  });

  it("starts no recreate its lease cannot see to its end", async () => {
    typicalInstance();
    expect(await converge({}, { budgetMs: 60_000 })).toBe(1);
    expect(recreated).toEqual([]);
    expect(linked).toEqual([]);
    expect(errors[0]).toContain("lease ends before the data links");
  });

  it("fails when a recreated service still differs from the applied configuration", async () => {
    typicalInstance();
    drifts = [drifts[0] ?? {}, { valhalla: "image", web: "current" }];
    expect(await converge()).toBe(1);
    expect(errors).toEqual([
      "valhalla was recreated, but its container still differs from the applied configuration (image). Check it with openmapx services logs valhalla.",
    ]);
  });

  it("keeps the lease if Data Manager might still be applying links", async () => {
    typicalInstance();
    const unknown = new control.GenerationLinkUnknown("link-1");
    expect(
      await converge({
        applyLinks: async () => {
          throw unknown;
        },
      }),
    ).toBe(1);
    expect(recreated).toEqual([]);
    const [lease] = store().list();
    expect(lease).toMatchObject({ ownerKind: HOST_CONVERGE_LEASE_KIND });
    expect(errors[0]).toContain("Whether the data links were applied is unknown");
    expect(errors[0]).toContain(`openmapx control resolve --op ${lease?.owner.operationKey}`);
  });

  it("does not apply or prune data links after a stop during planning", async () => {
    containers = [container("api", "running")];
    drifts = [{ api: "current" }];
    const stop = new AbortController();
    expect(
      await converge(
        {
          linksOwed: () => {
            stop.abort();
            return { owed: true, updateId: "u-1" };
          },
        },
        { signal: stop.signal },
      ),
    ).toBe(1);
    expect(linked).toEqual([]);
    expect(recreated).toEqual([]);
    expect(store().list()).toEqual([]);
    expect(errors[0]).toMatch(/stopped/i);
  });

  it("applies owed data links even when nothing drifted", async () => {
    containers = [container("api", "running")];
    drifts = [{ api: "current" }];
    links = { owed: true, updateId: "u-1" };
    expect(await converge()).toBe(0);
    expect(linked).toEqual([revisionId]);
    expect(printed).toEqual([
      "Applied data links for the current configuration: 2 linked, 1 already linked, 0 stale files pruned.",
      "No service had drifted; nothing was recreated.",
    ]);
    expect(audit()[0]).toMatchObject({ action: "system.converge", recreate: [], links: "owed" });
  });

  it("applies the data links when it cannot read whether the newest update owes them", async () => {
    containers = [container("api", "running")];
    drifts = [{ api: "current" }];
    links = { owed: "unread", updateId: "u-1", reason: "its maintenance record is missing" };
    expect(await converge()).toBe(0);
    expect(linked).toEqual([revisionId]);
    expect(printed).toContain(
      "Whether update u-1 still owed its data links could not be read (its maintenance record is missing); the applied configuration's data links were applied regardless.",
    );
  });

  it("recreates nothing when the data links cannot be applied", async () => {
    typicalInstance();
    const unavailable = new DataManagerUnavailableError("http://openmapx-data-manager:8080", 3);
    expect(
      await converge({
        applyLinks: async () => {
          throw unavailable;
        },
      }),
    ).toBe(1);
    expect(recreated).toEqual([]);
    expect(store().list()).toEqual([]);
    expect(errors).toEqual([
      `The applied configuration's data links could not be applied, so nothing was recreated: ${unavailable.message} Then run openmapx system converge again.`,
    ]);
  });

  it("refuses with nothing changed when the drift cannot be read", async () => {
    typicalInstance();
    expect(
      await converge({
        drift: async () => {
          throw new Error("Two containers for service web");
        },
      }),
    ).toBe(1);
    expect(recreated).toEqual([]);
    expect(store().list()).toEqual([]);
    expect(errors).toEqual([
      "The containers' drift from the applied configuration could not be read, so nothing was recreated: Two containers for service web",
    ]);
  });

  it("changes nothing when its audit entry cannot be written", async () => {
    typicalInstance();
    expect(
      await converge({
        audit: () => {
          throw new Error("EROFS: read-only file system");
        },
      }),
    ).toBe(1);
    expect(recreated).toEqual([]);
    expect(linked).toEqual([]);
    expect(store().list()).toEqual([]);
    expect(errors).toEqual([
      "The host audit file could not be written, so nothing was recreated: EROFS: read-only file system",
    ]);
  });
});

describe("the data links a converge owes", () => {
  const U = randomUUID();
  const M = randomUUID();
  const A1 = randomUUID();
  const A2 = randomUUID();

  function write(name: string, value: unknown) {
    services.writeReleaseRecordAtomically(
      join(services.releaseUpdateDirectory(infraDir, U), name),
      value,
    );
  }

  /** An update the agent started as maintenance `M`, whose newest attempt `mode` by `launchedBy` ended `outcome`. */
  function update(
    outcome: ReleaseOutcome,
    newest: { mode: "apply" | "finish"; launchedBy: "ops-agent" | "host-cli" } = {
      mode: "apply",
      launchedBy: "ops-agent",
    },
    maintenanceId: string | null = M,
  ) {
    const record: ReleaseUpdateRecord = {
      version: 1,
      updateId: U,
      apiJobId: maintenanceId ? randomUUID() : null,
      maintenanceId,
      from: {
        releaseId: "v1.0.1",
        manifestDigest: `sha256:${"2".repeat(64)}`,
        ociDigest: null,
        revisionId,
        agentImageId: `sha256:${"3".repeat(64)}`,
      },
      to: candidateOf(releaseWith({}, "v1.0.2")),
      backupId: null,
      createdAt: new Date().toISOString(),
    };
    write("update.json", record);
    const attempt = (attemptId: string, mode: string, launchedBy: string) => ({
      version: 1,
      updateId: U,
      attemptId,
      mode,
      leaseId: randomUUID(),
      leaseChild: launchedBy === "ops-agent" ? attemptId : null,
      deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
      launchedBy,
      launcherContainerId: null,
    });
    write("attempt-1.json", attempt(A1, "apply", "ops-agent"));
    if (newest.mode === "finish") write("attempt-2.json", attempt(A2, "finish", newest.launchedBy));
    write("progress.json", {
      version: 1,
      updateId: U,
      attemptId: newest.mode === "finish" ? A2 : A1,
      outcome,
      phase: outcome,
      fingerprintBefore: null,
      committedRevisionId: revisionId,
      failedService: null,
      message: null,
      services: [],
      updatedAt: new Date().toISOString(),
    });
  }

  const record = (
    release: Partial<NonNullable<MaintenanceRecord["release"]>>,
    state: MaintenanceRecord["state"] = "settled",
  ) =>
    ({
      state,
      release: {
        updateId: U,
        attemptId: A1,
        attemptNumber: 1,
        containerId: null,
        resolveAttempts: 0,
        outcome: "committed",
        committedRevisionId: revisionId,
        failedService: null,
        message: null,
        hardlinks: null,
        ...release,
      },
    }) as Pick<MaintenanceRecord, "state" | "release">;

  it("owes nothing without an update, or for an update the host applied", () => {
    expect(owedDataLinks(infraDir, () => record({ hardlinks: "failed" }))).toEqual({
      owed: false,
    });
    update("committed", { mode: "apply", launchedBy: "ops-agent" }, null);
    const read = vi.fn(() => record({ hardlinks: "failed" }));
    expect(owedDataLinks(infraDir, read)).toEqual({ owed: false });
    expect(read).not.toHaveBeenCalled();
  });

  it("owes the links the maintenance recorded as failed", () => {
    update("committed");
    expect(owedDataLinks(infraDir, () => record({ hardlinks: "failed" }))).toEqual({
      owed: true,
      updateId: U,
    });
    expect(owedDataLinks(infraDir, () => record({ hardlinks: "applied" }))).toEqual({
      owed: false,
    });
  });

  it("owes the links of a partial update a host finish committed, as the agent's converge records them", () => {
    update("committed", { mode: "finish", launchedBy: "host-cli" });
    expect(owedDataLinks(infraDir, () => record({ outcome: "partial", hardlinks: null }))).toEqual({
      owed: true,
      updateId: U,
    });
    // Finished by the agent, the finish owns them.
    update("committed", { mode: "finish", launchedBy: "ops-agent" });
    expect(owedDataLinks(infraDir, () => record({ outcome: "partial", hardlinks: null }))).toEqual({
      owed: false,
    });
    // A maintenance the agent still drives owes nothing yet.
    update("committed", { mode: "finish", launchedBy: "host-cli" });
    expect(
      owedDataLinks(infraDir, () => record({ outcome: "partial", hardlinks: null }, "applying")),
    ).toEqual({ owed: false });
  });

  it("cannot tell when the maintenance record is missing or unreadable after a committed update", () => {
    update("committed");
    expect(owedDataLinks(infraDir, () => undefined)).toEqual({
      owed: "unread",
      updateId: U,
      reason: `the operations agent has no record of its maintenance ${M}`,
    });
    expect(
      owedDataLinks(infraDir, () => {
        throw new Error("EACCES: permission denied");
      }),
    ).toEqual({ owed: "unread", updateId: U, reason: "EACCES: permission denied" });
    update("rolled_back");
    expect(owedDataLinks(infraDir, () => undefined)).toEqual({ owed: false });
  });
});

describe("the default Docker effects of a converge", () => {
  const VERSION = "2.40.3";
  const NEW_WEB = "f".repeat(64);
  const idOfService = (serviceId: string) =>
    services.manifestSha256(new TextEncoder().encode(serviceId));
  let calls: string[][];
  /** The health `docker container inspect` reports for the recreated web container. */
  let health: string | null;
  /** How `docker compose up` ends: undefined succeeds. */
  let up: Error | undefined;
  let otherInstance: boolean;

  /** The stack as Docker reports it: web running, valhalla exited, and a one-off container. */
  function script(args: readonly string[]): string {
    calls.push([...args]);
    const text = args.join(" ");
    const config = `${infraDir}/${services.CONFIGURATION_GENERATIONS}/${revisionId}/${services.GENERATED_COMPOSE_FILE}`;
    const labels = (serviceId: string, oneoff = "False") => ({
      "com.docker.compose.project": services.STACK_PROJECT,
      "com.docker.compose.project.working_dir": services.configurationGenerationBasePath(
        otherInstance ? join(infraDir, "other") : infraDir,
        revisionId,
      ),
      "com.docker.compose.service": serviceId,
      "com.docker.compose.oneoff": oneoff,
      "com.docker.compose.project.config_files": config,
      "com.docker.compose.config-hash": "a".repeat(64),
      "com.docker.compose.version": VERSION,
    });
    if (text === "compose version --short") return `${VERSION}\n`;
    if (
      text.startsWith(
        "container ls --all --no-trunc --quiet --filter label=com.docker.compose.project=",
      ) &&
      args.length === 7
    )
      return [idOfService("web"), idOfService("valhalla"), idOfService("web-run")].join("\n");
    if (text.startsWith("container ls") && text.includes("com.docker.compose.service=web"))
      return `${NEW_WEB}\n`;
    if (
      args[0] === "container" &&
      args[1] === "inspect" &&
      String(args[3]).includes(".Config.Labels")
    )
      return args
        .slice(4)
        .map((id) =>
          JSON.stringify({
            id,
            image: idOf(imageOf(id === idOfService("valhalla") ? "valhalla" : "web")),
            labels:
              id === idOfService("web-run")
                ? labels("web", "True")
                : labels(id === idOfService("valhalla") ? "valhalla" : "web"),
          }),
        )
        .join("\n");
    if (args[0] === "container" && args[1] === "inspect" && String(args[3]).includes('"health"'))
      return JSON.stringify({ id: args[4], status: "running", health });
    if (args[0] === "container" && args[1] === "inspect")
      return args
        .slice(4)
        .map((id) =>
          JSON.stringify({ id, status: id === idOfService("valhalla") ? "exited" : "running" }),
        )
        .join("\n");
    // Compose can include a dependency's image when a service is selected.
    if (text.includes(" config --images ")) return `${imageOf("api")}\n${imageOf("web")}\n`;
    if (text.startsWith("image inspect --format {{.Id}} ")) return `${idOf(String(args.at(-1)))}\n`;
    if (text.includes(" up -d ")) {
      if (up) throw up;
      return "";
    }
    throw Error(`Unexpected Docker call: ${text}`);
  }

  beforeEach(() => {
    calls = [];
    otherInstance = false;
    health = "healthy";
    up = undefined;
    vi.mocked(helperDocker).mockImplementation(async (args) => script(args));
  });

  /** The converge with Docker's own effects, the drift and the links faked. */
  const withDocker = (seen: Array<readonly ConvergeContainer[]> = []) => {
    const value = deps({
      drift: async (_infraDir, _revision, read) => {
        seen.push(read);
        return seen.length === 1
          ? { web: "definition", valhalla: "definition" }
          : { web: "current", valhalla: "definition" };
      },
    });
    delete value.inventory;
    delete value.imageIdOf;
    delete value.recreate;
    return runHostConverge({ infraDir, signal: new AbortController().signal }, value);
  };

  it("refuses another installation's containers before applying links or replacing any service", async () => {
    otherInstance = true;
    expect(await withDocker()).toBe(1);
    expect(errors.join(" ")).toContain("not created from this installation");
    expect(linked).toEqual([]);
    expect(calls.some((args) => args.includes("up"))).toBe(false);
  });

  it("reads states, recreates with Compose without dependencies or pulls, and waits for health", async () => {
    const seen: Array<readonly ConvergeContainer[]> = [];
    expect(await withDocker(seen)).toBe(0);
    // A one-off container is not the service's; an exited one counts as stopped.
    expect(seen[0]).toEqual([
      expect.objectContaining({ serviceId: "web", state: "running", revisionId }),
      expect.objectContaining({ serviceId: "valhalla", state: "stopped", revisionId }),
    ]);
    const ups = calls.filter((args) => args.includes("up"));
    expect(ups).toHaveLength(1);
    // The applied generation's own compose file, and no other.
    const file = realpathSync(services.configurationGenerationComposeFile(infraDir, revisionId));
    expect(ups[0]?.filter((_arg, index) => ups[0]?.[index - 1] === "-f")).toEqual([file]);
    expect(ups[0]?.slice(ups[0].indexOf("up"))).toEqual([
      "up",
      "-d",
      "--force-recreate",
      "--no-deps",
      "--pull",
      "never",
      "web",
    ]);
    expect(printed).toContain(
      "Left alone, valhalla: not started, because its container is stopped",
    );
    expect(store().list()).toEqual([]);
  });

  it("fails the service Docker reports unhealthy, and releases the lease", async () => {
    health = "unhealthy";
    expect(await withDocker()).toBe(1);
    expect(errors).toEqual([
      "web could not be recreated: it is unhealthy. Check it with openmapx services logs web, fix the cause, then run openmapx system converge again.",
    ]);
    expect(store().list()).toEqual([]);
  });

  it("names Compose's own reason when the recreate fails", async () => {
    up = Object.assign(new Error("Command failed with exit code 1"), {
      stderr: "Error response from daemon: Conflict. The container name is already in use",
    });
    expect(await withDocker()).toBe(1);
    expect(errors).toEqual([
      "web could not be recreated: docker compose could not recreate it: Error response from daemon: Conflict. The container name is already in use. Check it with openmapx services logs web, fix the cause, then run openmapx system converge again.",
    ]);
  });

  it("keeps the lease when Compose did not report what it did", async () => {
    up = Object.assign(new Error("Command was killed with SIGKILL"), { signal: "SIGKILL" });
    expect(await withDocker()).toBe(1);
    expect(store().list()).toMatchObject([{ ownerKind: HOST_CONVERGE_LEASE_KIND }]);
    expect(errors[0]).toMatch(/^Command was killed with SIGKILL\. What became of web is unknown;/);
  });

  it("reads a missing record of the newest update's maintenance as unknown", () => {
    const U = randomUUID();
    const A = randomUUID();
    const write = (name: string, value: unknown) =>
      services.writeReleaseRecordAtomically(
        join(services.releaseUpdateDirectory(infraDir, U), name),
        value,
      );
    const M = randomUUID();
    write("update.json", {
      version: 1,
      updateId: U,
      apiJobId: randomUUID(),
      maintenanceId: M,
      from: {
        releaseId: "v1.0.1",
        manifestDigest: `sha256:${"2".repeat(64)}`,
        ociDigest: null,
        revisionId,
        agentImageId: `sha256:${"3".repeat(64)}`,
      },
      to: candidateOf(releaseWith({}, "v1.0.2")),
      backupId: null,
      createdAt: new Date().toISOString(),
    } satisfies ReleaseUpdateRecord);
    write("attempt-1.json", {
      version: 1,
      updateId: U,
      attemptId: A,
      mode: "apply",
      leaseId: randomUUID(),
      leaseChild: A,
      deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
      launchedBy: "ops-agent",
      launcherContainerId: null,
    });
    write("progress.json", {
      version: 1,
      updateId: U,
      attemptId: A,
      outcome: "committed",
      phase: "committed",
      fingerprintBefore: null,
      committedRevisionId: revisionId,
      failedService: null,
      message: null,
      services: [],
      updatedAt: new Date().toISOString(),
    });
    expect(owedDataLinks(infraDir)).toEqual({
      owed: "unread",
      updateId: U,
      reason: `the operations agent has no record of its maintenance ${M}`,
    });
  });
});
