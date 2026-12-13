import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ReleaseProgress } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commitRevisionId } from "../src/release-helper/attempt";
import { runFinishMode } from "../src/release-helper/finish";
import { containerIdOf, docker, testClock } from "./helpers/release-helper-docker";
import {
  atCandidateHead,
  before,
  createdBy,
  current,
  leaveProgress,
  next,
  nextAttempt,
  type OpenUpdate,
  openUpdate,
  U,
} from "./helpers/release-helper-update";

vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn((await import("./helpers/release-helper-docker")).fakeExeca),
}));

const REPLACED = ["data-manager", "transitous-runner", "web"];
let open: OpenUpdate;

beforeEach(async () => {
  open = await openUpdate();
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(open.rootDir, { recursive: true, force: true });
});

/**
 * The update as an apply left it: `partial` after the migration, the API's
 * replacement failed, the services before it replaced from the committed
 * generation. `pointer: "G0"` is an update whose original generation became
 * current again afterwards.
 */
async function state(input: {
  outcome: "partial" | "unknown";
  pointer: "G0" | "G1";
  committed?: boolean;
}): Promise<void> {
  createdBy(open, open.G1, REPLACED);
  leaveProgress(open, open.apply, {
    outcome: input.outcome,
    phase: "replacing",
    failedService: "api",
    message: "api is unhealthy",
    ...(input.committed === false ? { committedRevisionId: null } : {}),
    services: [
      ...REPLACED.map((id) => ({ id, phase: "verified" })),
      { id: "api", phase: "recreate_attempted" },
    ],
  });
  if (input.pointer === "G0")
    await coreServices.makeGenerationCurrent(open.infraDir, open.G0, {
      expectedCurrentRevisionId: open.G1,
    });
}

const finish = () =>
  runFinishMode({
    rootDir: open.rootDir,
    attempt: nextAttempt(open, "finish"),
    update: open.update,
    signal: new AbortController().signal,
    clock: testClock,
  });
const apiContainer = () =>
  docker.containers.find(
    (container) =>
      container.serviceId === "api" && container.labels["com.docker.compose.oneoff"] !== "True",
  );
const unhealthy = (serviceId: string) => docker.unhealthyAfterRecreate(serviceId);
const readProgress = (): ReleaseProgress =>
  JSON.parse(
    readFileSync(
      join(coreServices.releaseUpdateDirectory(open.infraDir, U), "progress.json"),
      "utf8",
    ),
  );

it("republishes the selection when finish already points to the candidate", async () => {
  await state({ outcome: "partial", pointer: "G1" });
  coreServices.writeServiceSelectionFile(open.infraDir, ["obsolete"]);
  await expect(finish()).resolves.toBe("committed");
  expect(coreServices.readServiceSelectionFile(open.infraDir)).toContain("api");
});

it("finishes a partial update when the failure was transient", async () => {
  await state({ outcome: "partial", pointer: "G1" });
  await expect(finish()).resolves.toBe("committed");
  // The services the apply already replaced are not replaced again.
  expect(docker.recreatedFrom(open.G1)).toEqual(["api", "ops-agent"]);
  expect(docker.composeRuns()).toEqual([]);
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
  expect(readProgress()).toMatchObject({
    outcome: "committed",
    committedRevisionId: open.G1,
    failedService: null,
    fingerprintBefore: before,
  });
  expect(
    JSON.parse(readFileSync(coreServices.updateStatusPath(open.infraDir), "utf8")),
  ).toMatchObject({
    state: "none",
    outcome: "committed",
  });
});

it("ends partial again when the API stays unhealthy", async () => {
  await state({ outcome: "partial", pointer: "G1" });
  unhealthy("api");
  await expect(finish()).resolves.toBe("partial");
  expect(readProgress()).toMatchObject({ outcome: "partial", failedService: "api" });
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
});

/** Once the API's recreate begins, another installation's healthy container takes over web. */
function foreignWebDuringApi(): void {
  docker.onCall = (args) => {
    if (args[0] !== "compose" || !args.includes("--force-recreate") || args.at(-1) !== "api")
      return;
    docker.onCall = undefined;
    const web = docker.containers.find(
      (container) =>
        container.serviceId === "web" && container.labels["com.docker.compose.oneoff"] === "False",
    );
    if (!web) throw Error("no web container");
    const other = "/srv/other/infra/docker";
    web.id = containerIdOf("web@other");
    web.labels["com.docker.compose.project.config_files"] = join(
      other,
      coreServices.CONFIGURATION_GENERATIONS,
      open.G1,
      coreServices.GENERATED_COMPOSE_FILE,
    );
    web.labels["com.docker.compose.project.working_dir"] =
      coreServices.configurationGenerationBasePath(other, open.G1);
  };
}

it("never ends committed when another installation's container replaced a verified service before the soak", async () => {
  await state({ outcome: "partial", pointer: "G1" });
  foreignWebDuringApi();
  await expect(finish()).resolves.toBe("partial");
  expect(readProgress().message).toMatch(
    /the service web but was not created from this installation's configuration/,
  );
  expect(docker.recreated()).toEqual(["api", "ops-agent"]);
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
});

it("never ends committed when the original generation replaced a verified service before the soak", async () => {
  await state({ outcome: "partial", pointer: "G1" });
  docker.onCall = (args) => {
    if (args[0] !== "compose" || !args.includes("--force-recreate") || args.at(-1) !== "api")
      return;
    docker.onCall = undefined;
    createdBy(open, open.G0, ["web"]);
  };
  await expect(finish()).resolves.toBe("partial");
  expect(readProgress()).toMatchObject({ outcome: "partial", failedService: "web" });
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
});

it("makes the committed generation current again when it is not", async () => {
  await state({ outcome: "unknown", pointer: "G0" });
  await expect(finish()).resolves.toBe("committed");
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
});

it("migrates when the database is behind the candidate's head", async () => {
  await state({ outcome: "unknown", pointer: "G1" });
  docker.database = before;
  docker.migration = { exit: 0, after: atCandidateHead };
  await expect(finish()).resolves.toBe("committed");
  expect(docker.composeRuns()).toHaveLength(1);
  expect(docker.composeFileOf(0)).toContain(`/generations/${open.G1}/`);
});

it("keeps the committed generation and starts the API it stopped again when the migration fails and leaves the database unchanged", async () => {
  await state({ outcome: "unknown", pointer: "G1" });
  docker.database = before;
  docker.migration = { exit: 1 };
  const api = apiContainer();
  await expect(finish()).resolves.toBe("partial");
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
  expect(docker.recreates).toEqual([]);
  expect(docker.stopped()).toContain(api?.id);
  expect(docker.started()).toEqual([api?.id]);
  expect(apiContainer()?.running).toBe(true);
});

it("ends unknown when the API the failed migration stopped cannot be started again", async () => {
  await state({ outcome: "unknown", pointer: "G1" });
  docker.database = before;
  docker.migration = { exit: 1 };
  const api = apiContainer();
  if (api) docker.failStart.add(api.id);
  await expect(finish()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/API could not be started again/);
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
});

it("ends partial and keeps the committed generation when a service fails after the migration", async () => {
  await state({ outcome: "unknown", pointer: "G1" });
  docker.database = before;
  docker.migration = { exit: 0, after: atCandidateHead };
  docker.failRecreateFrom(open.G1, "api");
  await expect(finish()).resolves.toBe("partial");
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
  expect(docker.recreatedFrom(open.G0)).toEqual([]);
});

it("closes a backup-free apply stopped during verification on the original generation", async () => {
  open.update = { ...open.update, backupId: null };
  await coreServices.makeGenerationCurrent(open.infraDir, open.G0, {
    expectedCurrentRevisionId: open.G1,
  });
  rmSync(join(open.infraDir, coreServices.CONFIGURATION_GENERATIONS, open.G1), { recursive: true });
  leaveProgress(open, open.apply, {
    phase: "verifying",
    outcome: "unknown",
    committedRevisionId: null,
    fingerprintBefore: null,
  });
  await expect(finish()).resolves.toBe("contained");
  expect(coreServices.openReleaseUpdate(open.infraDir)).toBeNull();
  expect(docker.recreates).toEqual([]);
});

it.each([true, false])(
  "checks the database after a staged render and failed resolve launch (unchanged %s)",
  async (unchanged) => {
    open.update = { ...open.update, backupId: null };
    await coreServices.makeGenerationCurrent(open.infraDir, open.G0, {
      expectedCurrentRevisionId: open.G1,
    });
    leaveProgress(open, open.apply, { phase: "rendering", committedRevisionId: null });
    const failed = nextAttempt(open, "resolve");
    coreServices.writeLauncherOutcome(open.infraDir, {
      updateId: U,
      attemptId: failed.attemptId,
      outcome: "unknown",
      message: "launch failed",
    });
    docker.database = unchanged ? before : atCandidateHead;
    await expect(finish()).resolves.toBe(unchanged ? "contained" : "unknown");
    expect(docker.recreates).toEqual([]);
  },
);

it.each([true, false])(
  "checks a saved generation after an interrupted resolve (matching manifest %s)",
  async (matches) => {
    open.update = { ...open.update, backupId: null };
    await coreServices.makeGenerationCurrent(open.infraDir, open.G0, {
      expectedCurrentRevisionId: open.G1,
    });
    // The apply left a saved render. Its resolve also stops before switching the pointer.
    const interrupted = nextAttempt(open, "resolve");
    leaveProgress(open, interrupted, { phase: "rendering", committedRevisionId: null });
    const revisionId = commitRevisionId(U, interrupted.attemptId);
    const { services } = await coreServices.captureReleaseServiceAuthority(open.rootDir);
    await expect(
      coreServices.commitConfigurationGeneration({
        infraDir: open.infraDir,
        services,
        revisionId,
        expectedCurrentRevisionId: open.G0,
        input: {
          domain: "maps.example.org",
          selectedRoots: [...coreServices.DEFAULT_SELECTED_SERVICE_IDS],
          serviceConfigs: [],
          serviceSecrets: [],
        },
        release: matches ? next : current,
        afterGenerationRename: async () => {
          throw Error("interrupted");
        },
      }),
    ).rejects.toMatchObject({ result: { outcome: "not_committed" } });
    expect(coreServices.retainedRevisionIds(open.infraDir)).toContain(revisionId);
    coreServices.writeLauncherOutcome(open.infraDir, {
      updateId: U,
      attemptId: interrupted.attemptId,
      outcome: "unknown",
      message: "helper stopped",
    });
    docker.database = before;
    await expect(finish()).resolves.toBe(matches ? "contained" : "unknown");
    expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G0);
    expect(docker.recreates).toEqual([]);
  },
);

it("keeps a precommit checkpoint through a failed revert launch", async () => {
  leaveProgress(open, open.apply, { phase: "rendering", committedRevisionId: null });
  const failed = nextAttempt(open, "revert");
  coreServices.writeLauncherOutcome(open.infraDir, {
    updateId: U,
    attemptId: failed.attemptId,
    outcome: "unknown",
    message: "launch failed",
  });
  await expect(finish()).resolves.toBe("committed");
});

it("keeps the candidate through a failed resolve launch and interrupted finish publication", async () => {
  open.update = { ...open.update, backupId: null };
  leaveProgress(open, open.apply, { phase: "rendering", committedRevisionId: null });
  const resolve = nextAttempt(open, "resolve");
  coreServices.writeLauncherOutcome(open.infraDir, {
    updateId: U,
    attemptId: resolve.attemptId,
    outcome: "unknown",
    message: "launch failed",
  });
  const path = coreServices.serviceSelectionPath(open.infraDir);
  rmSync(path, { force: true });
  mkdirSync(path);
  await expect(finish()).resolves.toBe("unknown");
  expect(readProgress().committedRevisionId).toBe(open.G1);
  rmSync(path, { recursive: true });
  await expect(finish()).resolves.toBe("committed");
});

it("retains the probe checkpoint through unavailable fingerprint and final observation", async () => {
  open.update = { ...open.update, backupId: null };
  await coreServices.makeGenerationCurrent(open.infraDir, open.G0, {
    expectedCurrentRevisionId: open.G1,
  });
  rmSync(join(open.infraDir, coreServices.CONFIGURATION_GENERATIONS, open.G1), { recursive: true });
  leaveProgress(open, open.apply, {
    phase: "rendering",
    outcome: "unknown",
    committedRevisionId: null,
  });
  docker.database = atCandidateHead;
  await expect(finish()).resolves.toBe("unknown");
  docker.database = before;
  docker.onCall = (args) => {
    if (args[0] === "container") throw Error("offline");
  };
  await expect(finish()).resolves.toBe("contained");
});

it("finishes a candidate committed between rendering and recording the revision", async () => {
  leaveProgress(open, open.apply, {
    phase: "rendering",
    outcome: "unknown",
    committedRevisionId: null,
  });
  await expect(finish()).resolves.toBe("committed");
  expect(readProgress().committedRevisionId).toBe(open.G1);
});

it("ends unknown without an effect when the update committed no generation", async () => {
  await state({ outcome: "unknown", pointer: "G1", committed: false });
  await expect(finish()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/nothing to finish/);
  expect(docker.recreates).toEqual([]);
});
